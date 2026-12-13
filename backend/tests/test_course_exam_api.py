"""课程全真模拟考试 API：真实资产、草稿、交卷、历史与汇总。"""
from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

from app.main import app
from app.storage.exams import ExamStore

client = TestClient(app)
CID = "cid-1"


def _single(qid: str, answer: int = 0) -> dict:
    return {
        "id": qid,
        "chapter": "导论",
        "stem": f"单选 {qid}",
        "options": ["正确", "错误一", "错误二", "错误三"],
        "answer": answer,
        "explanation": "教材 p.1 依据",
    }


def _multiple(qid: str) -> dict:
    return {
        "id": qid,
        "chapter": "第一章",
        "stem": f"多选 {qid}",
        "options": ["正确一", "错误", "正确二", "错误二"],
        "answers": [0, 2],
        "explanation": "教材 p.14 依据",
    }


def _judgment(qid: str, answer: int = 0) -> dict:
    return {
        "id": qid,
        "chapter": "第二章",
        "stem": f"判断 {qid}",
        "options": ["对", "错"],
        "answer": answer,
        "explanation": "教材 p.35 依据",
    }


def _formal_exam(exam_id: str = "mock-01") -> dict:
    return {
        "formatVersion": 1,
        "id": exam_id,
        "title": f"全真模拟 {exam_id}",
        "durationSec": 5400,
        "totalPoints": 70,
        "sections": [
            {
                "id": "single",
                "type": "single_choice",
                "title": "一、单项选择题",
                "pointsPerQuestion": 1,
                "questions": [_single(f"S{i}") for i in range(1, 31)],
            },
            {
                "id": "multiple",
                "type": "multiple_choice",
                "title": "二、多项选择题",
                "pointsPerQuestion": 2,
                "questions": [_multiple(f"M{i}") for i in range(1, 11)],
            },
            {
                "id": "judgment",
                "type": "judgment",
                "title": "三、判断题",
                "pointsPerQuestion": 1,
                "questions": [_judgment(f"J{i}") for i in range(1, 21)],
            },
        ],
    }


def _all_correct_answers(exam: dict) -> dict:
    out = {}
    for section in exam["sections"]:
        for q in section["questions"]:
            out[q["id"]] = q.get("answers", q.get("answer"))
    return out


def _seed(tmp_path: Path, exam_ids: tuple[str, ...] = ("mock-01",)) -> dict:
    assets = tmp_path / "assets"
    exam_dir = assets / CID / "exams"
    exam_dir.mkdir(parents=True, exist_ok=True)
    exams = {}
    for exam_id in exam_ids:
        exam = _formal_exam(exam_id)
        (exam_dir / f"{exam_id}.json").write_text(json.dumps(exam, ensure_ascii=False), encoding="utf-8")
        exams[exam_id] = exam
    app.state.importer = SimpleNamespace(assets_dir=assets)
    app.state.exams = ExamStore(tmp_path)
    return exams


def test_exam_get_returns_public_paper_and_does_not_leak_answers(tmp_path):
    _seed(tmp_path)
    r = client.get(f"/api/plugins/course/exams/{CID}/mock-01")
    assert r.status_code == 200
    body = r.json()
    raw = json.dumps(body, ensure_ascii=False)
    assert '"answer"' not in raw
    assert '"answers"' not in raw
    assert '"explanation"' not in raw
    assert body["exam"]["totalPoints"] == 70
    assert len(body["exam"]["sections"][0]["questions"]) == 30
    assert body["draft"] is None


def test_exam_draft_round_trip_and_delete(tmp_path):
    _seed(tmp_path)
    answers = {"S1": 0, "M1": [0, 2]}
    saved = client.put(
        f"/api/plugins/course/exams/{CID}/mock-01/draft",
        json={"answers": answers, "remainingSec": 5311},
    )
    assert saved.status_code == 200
    loaded = client.get(f"/api/plugins/course/exams/{CID}/mock-01").json()
    assert loaded["draft"]["answers"] == answers
    assert loaded["draft"]["remainingSec"] == 5311

    deleted = client.delete(f"/api/plugins/course/exams/{CID}/mock-01/draft")
    assert deleted.status_code == 200
    assert client.get(f"/api/plugins/course/exams/{CID}/mock-01").json()["draft"] is None


def test_exam_submit_scores_persists_and_returns_review(tmp_path):
    exams = _seed(tmp_path)
    answers = _all_correct_answers(exams["mock-01"])
    r = client.post(
        f"/api/plugins/course/exams/{CID}/mock-01/submit",
        json={"answers": answers, "durationSec": 4188},
    )
    assert r.status_code == 200
    attempt = r.json()["attempt"]
    assert attempt["score"] == 70
    assert attempt["maxScore"] == 70
    assert attempt["percent"] == 100.0
    assert attempt["durationSec"] == 4188
    assert attempt["wrongQuestionIds"] == []
    assert len(attempt["questionResults"]) == 60

    history = client.get(f"/api/plugins/course/exams/{CID}/mock-01/attempts").json()
    assert len(history["attempts"]) == 1
    assert history["attempts"][0]["score"] == 70
    assert client.get(f"/api/plugins/course/exams/{CID}/mock-01").json()["draft"] is None


def test_exam_submit_rejects_unknown_question_and_bad_value(tmp_path):
    _seed(tmp_path)
    unknown = client.post(
        f"/api/plugins/course/exams/{CID}/mock-01/submit",
        json={"answers": {"NOPE": 0}, "durationSec": 10},
    )
    assert unknown.status_code == 422
    bad = client.post(
        f"/api/plugins/course/exams/{CID}/mock-01/submit",
        json={"answers": {"S1": [0]}, "durationSec": 10},
    )
    assert bad.status_code == 422


def test_exam_rejects_path_traversal_like_ids(tmp_path):
    _seed(tmp_path)
    r = client.get(f"/api/plugins/course/exams/{CID}/bad.id")
    assert r.status_code == 400
    r2 = client.get("/api/plugins/course/exams/%2E%2E%2Fcid/exam-summary")
    assert r2.status_code in {400, 404}


def test_exam_summary_uses_real_history_and_requires_five_mocks(tmp_path):
    exams = _seed(tmp_path, ("mock-01", "mock-02"))
    answers = _all_correct_answers(exams["mock-01"])
    client.post(
        f"/api/plugins/course/exams/{CID}/mock-01/submit",
        json={"answers": answers, "durationSec": 100},
    )
    summary = client.get(f"/api/plugins/course/exams/{CID}/exam-summary").json()
    assert summary["availableMocks"] == 2
    assert summary["requiredMocks"] == 5
    assert summary["completedMocks"] == 1
    assert summary["score90Count"] == 1
    assert summary["ready"] is False
    assert summary["exams"][0]["examId"] == "mock-01"
    assert summary["exams"][0]["bestPercent"] == 100.0