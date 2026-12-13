"""课程插件全真模拟考试：判分、校验与存储。"""
from __future__ import annotations

import json
from copy import deepcopy

import pytest

from app.storage.exams import ExamStore
from plugins.course.exam_service import (
    grade_exam,
    load_exam,
    public_exam,
    validate_exam,
)


def _single(qid: str, answer: int = 0) -> dict:
    return {
        "id": qid,
        "chapter": "导论",
        "stem": f"单选 {qid}",
        "options": ["正确项", "干扰一", "干扰二", "干扰三"],
        "answer": answer,
        "explanation": "教材 p.1 依据",
    }


def _multiple(qid: str, answers: list[int] | None = None) -> dict:
    return {
        "id": qid,
        "chapter": "第一章",
        "stem": f"多选 {qid}",
        "options": ["正确一", "干扰", "正确二", "干扰二"],
        "answers": answers if answers is not None else [0, 2],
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


def _grading_exam() -> dict:
    """用于判分的三题小卷；不为 validate_exam 的正式题量服务。"""
    return {
        "formatVersion": 1,
        "id": "sample",
        "title": "判分样例",
        "durationSec": 5400,
        "totalPoints": 4,
        "sections": [
            {
                "id": "single",
                "type": "single_choice",
                "title": "单选",
                "pointsPerQuestion": 1,
                "questions": [_single("S1")],
            },
            {
                "id": "multiple",
                "type": "multiple_choice",
                "title": "多选",
                "pointsPerQuestion": 2,
                "questions": [_multiple("M1")],
            },
            {
                "id": "judgment",
                "type": "judgment",
                "title": "判断",
                "pointsPerQuestion": 1,
                "questions": [_judgment("J1", 0)],
            },
        ],
    }


def _formal_exam() -> dict:
    """30/10/20、按用户分值 70 分的正式结构样例。"""
    sections = [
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
    ]
    return {
        "formatVersion": 1,
        "id": "formal",
        "title": "正式样例",
        "durationSec": 5400,
        "totalPoints": 70,
        "sections": sections,
    }


def test_grade_exam_scores_single_multiple_and_judgment():
    result = grade_exam(
        _grading_exam(),
        {"S1": 0, "M1": [0, 2], "J1": 0},
    )
    assert result["score"] == 4
    assert result["maxScore"] == 4
    assert result["percent"] == 100.0
    assert result["sectionScores"][0]["score"] == 1
    assert result["sectionScores"][1]["score"] == 2
    assert result["sectionScores"][2]["score"] == 1
    assert result["wrongQuestionIds"] == []


def test_grade_exam_multiple_choice_requires_exact_set():
    result = grade_exam(_grading_exam(), {"M1": [0]})
    assert result["score"] == 0
    assert "M1" in result["wrongQuestionIds"]
    mr = next(q for q in result["questionResults"] if q["id"] == "M1")
    assert mr["correct"] is False
    assert mr["userAnswer"] == [0]


def test_grade_exam_empty_answer_scores_zero_without_error():
    result = grade_exam(_grading_exam(), {})
    assert result["score"] == 0
    assert result["percent"] == 0.0
    assert len(result["wrongQuestionIds"]) == 3


def test_public_exam_strips_answers_and_explanations():
    exam = _formal_exam()
    public = public_exam(exam)
    raw = json.dumps(public, ensure_ascii=False)
    assert '"answer"' not in raw
    assert '"answers"' not in raw
    assert '"explanation"' not in raw
    # 题量信息仍完整，客户端才可正常作答
    assert len(public["sections"][0]["questions"]) == 30


def test_validate_exam_requires_30_10_20_and_totals_points():
    assert validate_exam(_formal_exam()) == []
    broken = deepcopy(_formal_exam())
    broken["sections"][0]["questions"].pop()
    errors = validate_exam(broken)
    assert any("30" in e for e in errors)


def test_validate_exam_rejects_duplicate_question_ids():
    broken = _formal_exam()
    broken["sections"][1]["questions"][0]["id"] = broken["sections"][0]["questions"][0]["id"]
    assert any("重复" in e for e in validate_exam(broken))


def test_validate_exam_rejects_illegal_answers():
    broken = _formal_exam()
    broken["sections"][0]["questions"][0]["answer"] = 99
    broken["sections"][1]["questions"][0]["answers"] = [0, 0]
    errors = validate_exam(broken)
    assert any("单选" in e or "答案" in e for e in errors)
    assert any("多选" in e or "答案" in e for e in errors)


def test_load_exam_reads_only_inside_collection_assets(tmp_path):
    assets = tmp_path / "assets"
    cid = "cid-1"
    exam_dir = assets / cid / "exams"
    exam_dir.mkdir(parents=True)
    (exam_dir / "mock-01.json").write_text(
        json.dumps(_formal_exam(), ensure_ascii=False), encoding="utf-8"
    )
    loaded = load_exam(assets, cid, "mock-01")
    assert loaded["id"] == "formal"

    with pytest.raises((ValueError, FileNotFoundError)):
        load_exam(assets, cid, "../mock-01")
    with pytest.raises((ValueError, FileNotFoundError)):
        load_exam(assets, "../cid-1", "mock-01")


def test_exam_store_round_trips_draft_and_attempt(tmp_path):
    store = ExamStore(tmp_path)
    draft = store.save_draft("cid", "mock-01", {"S1": 0, "M1": [0, 2]}, 5300)
    assert draft["remainingSec"] == 5300
    assert store.get_draft("cid", "mock-01")["answers"] == {"S1": 0, "M1": [0, 2]}

    attempt = {"id": "a1", "score": 64, "submittedAt": "2026-12-13T00:00:00+00:00"}
    store.add_attempt("cid", "mock-01", attempt)
    assert store.list_attempts("cid", "mock-01") == [attempt]
    assert store.get_draft("cid", "mock-01") is None


def test_exam_store_recovers_from_corrupt_json(tmp_path):
    (tmp_path / "exam_attempts.json").write_text("{broken", encoding="utf-8")
    store = ExamStore(tmp_path)
    assert store.get_draft("cid", "mock-01") is None
    assert store.list_attempts("cid", "mock-01") == []
    store.save_draft("cid", "mock-01", {"S1": 0}, 10)
    assert store.get_draft("cid", "mock-01")["answers"] == {"S1": 0}


def test_exam_store_caps_attempt_history_and_draft_payload(tmp_path):
    store = ExamStore(tmp_path)
    for i in range(105):
        store.add_attempt("cid", "mock-01", {"id": str(i), "score": i})
    attempts = store.list_attempts("cid", "mock-01")
    assert len(attempts) == 100
    assert attempts[0]["id"] == "5"

    with pytest.raises(ValueError):
        store.save_draft("cid", "mock-01", {"S1": [0] * 1000}, 10)