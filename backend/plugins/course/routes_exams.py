"""课程全真模拟考试 API：整卷考试、草稿、历史成绩与单题即时判分。"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from app.plugins.base import requires_plugin
from app.services.ai_grader import AIGrader
from app.services.exam_grader import ExamGrader
from app.storage.store import gen_id, now_iso

from .exam_service import (
    grade_exam,
    load_exam,
    public_exam,
    validate_answer_payload,
    validate_exam,
)

router = APIRouter(
    prefix="/api/plugins/course/exams",
    tags=["course-exams"],
    dependencies=[Depends(requires_plugin("course"))],
)

MAX_ANSWER_JSON_CHARS = 50_000


class DraftIn(BaseModel):
    answers: dict[str, Any] = Field(default_factory=dict)
    remainingSec: int = Field(ge=0, le=86_400)


class SubmitIn(BaseModel):
    answers: dict[str, Any] = Field(default_factory=dict)
    durationSec: int = Field(ge=0, le=86_400)


class GradeQuestionIn(BaseModel):
    questionId: str
    answer: object = None


def _store(request: Request):
    return request.app.state.exams


def _check_payload_size(answers: dict[str, Any]) -> None:
    if len(answers) > 200:
        raise HTTPException(status_code=413, detail="答案数量过多")
    try:
        encoded = json.dumps(answers, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=f"答案不是合法 JSON: {exc}") from exc
    if len(encoded) > MAX_ANSWER_JSON_CHARS:
        raise HTTPException(status_code=413, detail="答案提交体积过大")


def _load_valid_exam(request: Request, cid: str, exam_id: str) -> dict:
    importer = request.app.state.importer
    try:
        exam = load_exam(importer.assets_dir, cid, exam_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    errors = validate_exam(exam)
    if errors:
        raise HTTPException(status_code=500, detail="考试定义损坏: " + "; ".join(errors))
    return exam


def _last_attempt(attempts: list[dict]) -> dict | None:
    return attempts[-1] if attempts else None


@router.get("/{cid}/exam-summary")
def exam_summary(cid: str, request: Request):
    """整门课程的模拟卷完成度与 90+ 闸门。"""
    importer = request.app.state.importer
    base = (Path(importer.assets_dir) / cid / "exams").resolve()
    if not base.is_dir():
        raise HTTPException(status_code=404, detail="该课程没有模拟考试")
    items = []
    for path in sorted(base.glob("*.json")):
        exam_id = path.stem
        exam = _load_valid_exam(request, cid, exam_id)
        attempts = _store(request).list_attempts(cid, exam_id)
        best = max(attempts, key=lambda a: float(a.get("percent", 0)), default=None)
        last = _last_attempt(attempts)
        items.append({
            "examId": exam_id,
            "title": exam.get("title", exam_id),
            "attemptCount": len(attempts),
            "completed": bool(attempts),
            "lastScore": last.get("score") if last else None,
            "lastMaxScore": last.get("maxScore") if last else None,
            "lastPercent": last.get("percent") if last else None,
            "bestScore": best.get("score") if best else None,
            "bestPercent": best.get("percent") if best else None,
            "lastSubmittedAt": last.get("submittedAt") if last else None,
        })
    completed = sum(1 for item in items if item["completed"])
    score90 = sum(1 for item in items if float(item["bestPercent"] or 0) >= 90)
    latest = max(
        (a for exam_id in [item["examId"] for item in items]
         for a in _store(request).list_attempts(cid, exam_id)),
        key=lambda a: str(a.get("submittedAt", "")),
        default=None,
    )
    latest_percent = float(latest.get("percent", 0)) if latest else 0.0
    return {
        "availableMocks": len(items),
        "requiredMocks": 5,
        "completedMocks": completed,
        "score90Count": score90,
        "latestPercent": latest_percent,
        "ready": completed >= 5 and score90 >= 3 and latest_percent >= 90,
        "exams": items,
    }


@router.get("/{cid}/{exam_id}")
def get_exam(cid: str, exam_id: str, request: Request):
    exam = _load_valid_exam(request, cid, exam_id)
    attempts = _store(request).list_attempts(cid, exam_id)
    return {
        "exam": public_exam(exam),
        "draft": _store(request).get_draft(cid, exam_id),
        "lastAttempt": _last_attempt(attempts),
    }


@router.put("/{cid}/{exam_id}/draft")
def save_draft(cid: str, exam_id: str, body: DraftIn, request: Request):
    exam = _load_valid_exam(request, cid, exam_id)
    _check_payload_size(body.answers)
    try:
        validate_answer_payload(exam, body.answers)
        draft = _store(request).save_draft(cid, exam_id, body.answers, body.remainingSec)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"ok": True, "draft": draft}


@router.delete("/{cid}/{exam_id}/draft")
def delete_draft(cid: str, exam_id: str, request: Request):
    _load_valid_exam(request, cid, exam_id)
    cleared = _store(request).clear_draft(cid, exam_id)
    return {"ok": True, "cleared": cleared}


@router.post("/{cid}/{exam_id}/submit")
def submit_exam(cid: str, exam_id: str, body: SubmitIn, request: Request):
    exam = _load_valid_exam(request, cid, exam_id)
    _check_payload_size(body.answers)
    try:
        result = grade_exam(exam, body.answers)
        attempt = {
            "id": gen_id(),
            "examId": exam_id,
            **result,
            "durationSec": body.durationSec,
            "submittedAt": now_iso(),
        }
        _store(request).add_attempt(cid, exam_id, attempt)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"attempt": attempt}


@router.get("/{cid}/{exam_id}/attempts")
def list_attempts(cid: str, exam_id: str, request: Request):
    _load_valid_exam(request, cid, exam_id)
    attempts = _store(request).list_attempts(cid, exam_id)
    return {"examId": exam_id, "attempts": attempts}


@router.post("/{cid}/{sid}/{bid}/grade")
async def grade_exam_question(
    cid: str,
    sid: str,
    bid: str,
    body: GradeQuestionIn,
    request: Request,
):
    """对课程包内嵌 exam 块的单个题目即时判分并返回解析。"""
    store = request.app.state.store
    try:
        col = store.get_folder_any(cid)
    except KeyError:
        raise HTTPException(status_code=404, detail="课程不存在")
    section = None
    block = None
    for doc in col.get("documents", []):
        for sec in doc.get("sections", []):
            if sec.get("id") == sid:
                section = sec
                block = next((b for b in sec.get("blocks", []) if b.get("id") == bid), None)
                break
        if section is not None:
            break
    if section is None or block is None:
        raise HTTPException(status_code=404, detail="考试小节或题块不存在")
    if block.get("type") != "exam":
        raise HTTPException(status_code=400, detail="该题块不是整卷考试")
    question = next((q for q in block.get("questions", []) if q.get("id") == body.questionId), None)
    if question is None:
        raise HTTPException(status_code=404, detail="题目不存在")
    grader = ExamGrader(AIGrader(gateway=getattr(request.app.state, "ai_gateway", None)))
    try:
        return await grader.grade(question, body.answer)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"判题失败: {exc}") from exc
