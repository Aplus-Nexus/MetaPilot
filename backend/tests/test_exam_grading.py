"""整卷考试题型：导入校验、即时单题判分与主观题 AI 评分。"""
from __future__ import annotations

import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app
from app.plugins.base import manager
from app.services.importer import CourseImporter
from app.storage.answers import AnswerStore
from app.storage.store import LibraryStore

client = TestClient(app)


class FakeGateway:
    def __init__(self, score: int = 75):
        self.score = score
        self.captured: dict = {}

    async def chat(self, messages, temperature=0.3, max_tokens=1024, response_format=None, plugin="core"):
        self.captured["messages"] = messages
        self.captured["plugin"] = plugin
        return {
            "content": f'{{"score": {self.score}, "feedback": "要点基本完整，可补充适用条件。", "isCorrect": true}}',
            "inputTokens": 8,
            "cachedTokens": 0,
            "outputTokens": 12,
            "model": "fake",
            "provider": "fake",
        }


def _reset() -> Path:
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_exam_"))
    manager.configure(tmp)
    app.state.store = LibraryStore(tmp)
    app.state.answers = AnswerStore(tmp)
    app.state.importer = CourseImporter(app.state.store, tmp / "assets" / "courses")
    app.state.ai_gateway = FakeGateway()
    return tmp


def _manifest(questions: list[dict], total_points: int | None = None) -> dict:
    return {
        "formatVersion": 1,
        "id": "exam-test",
        "name": "考试测试",
        "collections": [{
            "name": "考试测试",
            "kind": "course",
            "documents": [{
                "name": "全真模拟一",
                "docType": "quiz",
                "sections": [{
                    "name": "限时 120 分钟",
                    "blocks": [{
                        "type": "exam",
                        "title": "全真模拟一",
                        "durationSec": 7200,
                        "totalPoints": total_points if total_points is not None else sum(q["points"] for q in questions),
                        "allowImmediateReveal": True,
                        "questions": questions,
                    }],
                }],
            }],
        }],
    }


def _import_exam(questions: list[dict], total_points: int | None = None) -> tuple[str, str, str]:
    manifest = _manifest(questions, total_points)
    result = app.state.importer.import_package(manifest)
    cid = result["imported"][0]["collectionId"]
    col = app.state.store.get_folder_any(cid)
    doc = col["documents"][0]
    sid = doc["sections"][0]["id"]
    block = doc["sections"][0]["blocks"][0]
    return cid, sid, block["id"]


def _post_grade(cid: str, sid: str, bid: str, question_id: str, answer):
    return client.post(
        f"/api/plugins/course/exams/{cid}/{sid}/{bid}/grade",
        json={"questionId": question_id, "answer": answer},
    )


_ORIGINAL_GATEWAY = None


def setup_function():
    global _ORIGINAL_GATEWAY
    _ORIGINAL_GATEWAY = getattr(app.state, "ai_gateway", None)
    _reset()


def teardown_function():
    # 本文件使用临时 FakeGateway；测试结束后恢复全局网关，避免污染后续测试。
    if _ORIGINAL_GATEWAY is not None:
        app.state.ai_gateway = _ORIGINAL_GATEWAY
    elif hasattr(app.state, "ai_gateway"):
        delattr(app.state, "ai_gateway")


def test_import_preserves_exam_questions_and_settings():
    questions = [
        {"id": "q1", "type": "single_choice", "points": 2, "question": "采样不足会造成？",
         "options": ["混叠", "灰度级增加"], "answer": 0, "explanation": "采样间隔过大导致高频混叠。"},
        {"id": "q2", "type": "judgment", "points": 2, "question": "直方图保留像素位置。",
         "answer": False, "explanation": "直方图只统计灰度频数。"},
    ]
    cid, _, bid = _import_exam(questions)
    col = app.state.store.get_folder_any(cid)
    block = col["documents"][0]["sections"][0]["blocks"][0]
    assert block["id"] == bid
    assert block["type"] == "exam"
    assert block["durationSec"] == 7200
    assert block["totalPoints"] == 4
    assert block["allowImmediateReveal"] is True
    assert block["questions"] == questions


def test_import_rejects_exam_whose_question_points_do_not_match_total():
    bad = _manifest([
        {"id": "q1", "type": "single_choice", "points": 2, "question": "Q", "options": ["A", "B"], "answer": 0},
    ], total_points=5)
    errors = app.state.importer.validate(bad)
    assert any("分值" in e and "totalPoints" in e for e in errors)


def test_import_rejects_exam_with_duplicate_question_ids():
    bad = _manifest([
        {"id": "same", "type": "single_choice", "points": 2, "question": "Q1", "options": ["A", "B"], "answer": 0},
        {"id": "same", "type": "judgment", "points": 2, "question": "Q2", "answer": True},
    ])
    errors = app.state.importer.validate(bad)
    assert any("重复" in e for e in errors)


def test_single_choice_is_graded_immediately_with_answer_and_explanation():
    cid, sid, bid = _import_exam([
        {"id": "q1", "type": "single_choice", "points": 2, "question": "图像采样间隔过大主要造成？",
         "options": ["混叠", "灰度级增加", "直方图均匀", "自动锐化"], "answer": 0,
         "explanation": "采样不足会让不同频率成分难以区分。"},
    ])
    r = _post_grade(cid, sid, bid, "q1", 0)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["correct"] is True
    assert body["score"] == 2
    assert body["maxPoints"] == 2
    assert body["correctAnswer"] == 0
    assert "频率" in body["explanation"]


def test_judgment_and_calculation_grading_returns_immediate_reference():
    cid, sid, bid = _import_exam([
        {"id": "q1", "type": "judgment", "points": 2, "question": "直方图保留像素位置。",
         "answer": False, "explanation": "直方图不包含位置信息。"},
        {"id": "q2", "type": "calculation", "points": 6, "question": "求线性变换后的两个值。",
         "items": [
             {"label": "f=15, g=3f+5", "answer": "50"},
             {"label": "f=60, g=3f+5", "answer": "185"},
             {"label": "f=95, g=3f+5", "answer": "255"},
         ],
         "reference": "50、185、255", "explanation": "超过 255 的灰度须截断。"},
    ])
    r1 = _post_grade(cid, sid, bid, "q1", False)
    assert r1.status_code == 200, r1.text
    assert r1.json()["correct"] is True
    assert r1.json()["correctAnswer"] is False

    r2 = _post_grade(cid, sid, bid, "q2", ["50", "180", "255"])
    assert r2.status_code == 200, r2.text
    body = r2.json()
    assert body["score"] == 4
    assert body["maxPoints"] == 6
    assert body["correct"] is False
    assert body["reference"] == "50、185、255"
    assert body["itemResults"][0]["correct"] is True
    assert body["itemResults"][1]["correct"] is False
    assert body["itemResults"][2]["correct"] is True


def test_short_answer_uses_ai_score_scaled_to_question_points_and_returns_reference():
    cid, sid, bid = _import_exam([
        {"id": "q1", "type": "short_answer", "points": 8, "question": "简述直方图均衡化。",
         "reference": "用累积分布函数映射灰度，拉伸动态范围。",
         "keywords": ["累积分布函数", "动态范围"], "explanation": "离散结果不一定完全均匀。"},
    ])
    r = _post_grade(cid, sid, bid, "q1", "用 CDF 将灰度拉伸到完整范围。")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["score"] == 6.0
    assert body["maxPoints"] == 8
    assert body["correct"] is True
    assert body["gradedBy"] == "ai"
    assert body["reference"].startswith("用累积分布函数")
    assert "累积分布函数" in body["keywords"]
    assert app.state.ai_gateway.captured["plugin"] == "course"


def test_grade_rejects_question_not_in_exam_block():
    cid, sid, bid = _import_exam([
        {"id": "q1", "type": "judgment", "points": 2, "question": "Q", "answer": True},
    ])
    r = _post_grade(cid, sid, bid, "missing", True)
    assert r.status_code == 404

class FailingGateway:
    async def chat(self, *args, **kwargs):
        raise RuntimeError("未配置 AI 服务")


def test_subjective_fallback_still_reveals_reference_when_ai_is_unavailable():
    _reset()
    app.state.ai_gateway = FailingGateway()
    cid, sid, bid = _import_exam([
        {"id": "q1", "type": "analysis", "points": 13, "question": "分析 CT/MR 融合流程。",
         "reference": "先配准建立空间对应，再选择融合规则并评价。",
         "keywords": ["配准", "融合", "评价"],
         "rubric": [{"criterion": "说明配准目的", "points": 5},
                    {"criterion": "说明融合与评价", "points": 8}]},
    ])
    r = _post_grade(cid, sid, bid, "q1", "先做配准，再融合并检查伪影。")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["gradedBy"] == "rubric"
    assert body["score"] is None
    assert body["requiresSelfAssessment"] is True
    assert body["reference"].startswith("先配准")
    assert len(body["rubric"]) == 2
