"""整卷考试的单题即时判分。

考试块把一组题目内嵌在 `questions` 中。判分始终由后端读取课程中的题块，
客户端只提交 questionId 与作答，不提交分值、正确答案或评分规则。
客观题确定性判分；简答/分析题复用统一 AI 判题网关。
"""
from __future__ import annotations

import math
import re
import unicodedata
from typing import Any, Optional

from .ai_grader import AIGrader

OBJECTIVE_TYPES = {"single_choice", "multiple_choice", "judgment", "calculation"}
SUBJECTIVE_TYPES = {"short_answer", "analysis"}


def _normalize_answer(value: Any) -> str:
    """计算题答案的保守规范化：忽略空白、大小写、全角符号与常见分隔符。"""
    text = unicodedata.normalize("NFKC", str(value or "")).strip().lower()
    text = text.replace("，", ",").replace("。", ".")
    text = re.sub(r"[\s,，。;；:：]+", "", text)
    text = text.replace("截断为", "").replace("取整为", "")
    return text


def _answer_matches(given: Any, expected: Any) -> bool:
    accepted = expected if isinstance(expected, list) else [expected]
    return any(_normalize_answer(given) == _normalize_answer(item) for item in accepted)


def _points(question: dict) -> float:
    try:
        value = float(question.get("points", 0))
    except (TypeError, ValueError):
        return 0.0
    return max(0.0, value)


def _base_result(question: dict, *, score: Optional[float], correct: Optional[bool],
                 graded_by: str, feedback: str = "", **extra: Any) -> dict:
    max_points = _points(question)
    reference = str(question.get("reference") or "")
    return {
        "questionId": question.get("id", ""),
        "type": question.get("type", ""),
        "correct": correct,
        "score": None if score is None else round(float(score), 2),
        "maxPoints": max_points,
        "correctAnswer": extra.pop("correct_answer", question.get("answer")),
        "reference": reference,
        "explanation": str(question.get("explanation") or ""),
        "keywords": list(question.get("keywords") or []),
        "rubric": list(question.get("rubric") or []),
        "gradedBy": graded_by,
        "feedback": feedback,
        **extra,
    }


class ExamGrader:
    def __init__(self, ai_grader: Optional[AIGrader] = None):
        self.ai_grader = ai_grader

    async def grade(self, question: dict, answer: Any) -> dict:
        qtype = str(question.get("type") or "")
        if qtype == "single_choice":
            return self._grade_single(question, answer)
        if qtype == "multiple_choice":
            return self._grade_multiple(question, answer)
        if qtype == "judgment":
            return self._grade_judgment(question, answer)
        if qtype == "calculation":
            return await self._grade_calculation(question, answer)
        if qtype in SUBJECTIVE_TYPES:
            return await self._grade_subjective(question, answer)
        raise ValueError(f"不支持的考试题型: {qtype}")

    def _grade_single(self, question: dict, answer: Any) -> dict:
        expected = question.get("answer")
        if isinstance(answer, list) and len(answer) == 1:
            answer = answer[0]
        try:
            answer_idx = int(answer)
        except (TypeError, ValueError):
            answer_idx = -1
        correct = answer_idx == expected
        max_points = _points(question)
        return _base_result(
            question,
            score=max_points if correct else 0,
            correct=correct,
            graded_by="exact",
            feedback="答案正确。" if correct else "答案错误，请对照正确选项与解析。",
            correct_answer=expected,
        )

    def _grade_multiple(self, question: dict, answer: Any) -> dict:
        expected = list(question.get("answers") or [])
        given = answer if isinstance(answer, list) else []
        try:
            given_set = {int(x) for x in given}
        except (TypeError, ValueError):
            given_set = set()
        correct = given_set == set(expected)
        max_points = _points(question)
        return _base_result(
            question,
            score=max_points if correct else 0,
            correct=correct,
            graded_by="exact",
            feedback="答案正确。" if correct else "答案错误，请对照正确选项与解析。",
            correct_answer=expected,
        )

    def _grade_judgment(self, question: dict, answer: Any) -> dict:
        expected = bool(question.get("answer"))
        if isinstance(answer, str):
            normalized = answer.strip().lower()
            given = normalized in {"true", "对", "正确", "√", "是", "1"}
        else:
            given = bool(answer)
        correct = given == expected
        max_points = _points(question)
        return _base_result(
            question,
            score=max_points if correct else 0,
            correct=correct,
            graded_by="exact",
            feedback="判断正确。" if correct else "判断错误，请对照答案与解析。",
            correct_answer=expected,
        )

    async def _grade_calculation(self, question: dict, answer: Any) -> dict:
        items = question.get("items")
        # 结构化计算题可以确定性判分，并按小题给部分分。
        if isinstance(items, list) and items:
            answers = answer if isinstance(answer, list) else [answer]
            per_item = _points(question) / len(items)
            results = []
            matched = 0.0
            for idx, item in enumerate(items):
                given = answers[idx] if idx < len(answers) else ""
                ok = _answer_matches(given, item.get("answer", ""))
                if ok:
                    matched += 1
                    matched_points = per_item
                else:
                    matched_points = 0.0
                results.append({
                    "label": str(item.get("label") or f"第 {idx + 1} 项"),
                    "given": given,
                    "answer": item.get("answer", ""),
                    "correct": ok,
                    "score": round(matched_points, 2),
                })
            correct = matched == len(items)
            return _base_result(
                question,
                score=round(matched * per_item, 2),
                correct=correct,
                graded_by="exact",
                feedback="各小题结果正确。" if correct else f"共 {len(items)} 项，正确 {int(matched)} 项，请对照逐项结果。",
                correct_answer=[item.get("answer", "") for item in items],
                itemResults=results,
            )

        # 无结构化答案时按主观计算题处理，由 AI 评价推导过程。
        return await self._grade_subjective(question, answer, subjective_type="calculation")

    async def _grade_subjective(self, question: dict, answer: Any, subjective_type: str | None = None) -> dict:
        user_answer = str(answer or "").strip()
        rubric = question.get("rubric") or question.get("reference") or "请对照参考答案自行核验关键步骤。"
        if not user_answer:
            return _base_result(
                question,
                score=0,
                correct=False,
                graded_by="rubric",
                feedback="未作答。请先写出关键步骤；下方已显示参考答案与评分细则。",
                rubric=rubric,
            )

        if self.ai_grader is None:
            return _base_result(
                question,
                score=None,
                correct=None,
                graded_by="rubric",
                feedback="AI 判题未配置；请按评分细则自评。",
                rubric=rubric,
            )

        payload = {
            "blockType": "short_answer",
            "question": str(question.get("question") or ""),
            "reference": str(question.get("reference") or ""),
            "keywords": list(question.get("keywords") or []),
            "userAnswer": user_answer,
        }
        try:
            graded = await self.ai_grader.grade(payload, plugin_id="course")
        except Exception:
            # AI 不可用不应阻断“提交本题立即看答案”。返回评分细则供自评，
            # 参考答案、解析和关键词仍完整展示。
            return _base_result(
                question,
                score=None,
                correct=None,
                graded_by="rubric",
                feedback="AI 判题暂不可用；参考答案与评分细则已展开，请逐项自评。",
                rubric=rubric,
                requiresSelfAssessment=True,
            )
        percent = max(0.0, min(100.0, float(graded.get("score", 0))))
        scaled = _points(question) * percent / 100.0
        return _base_result(
            question,
            score=round(scaled, 2),
            correct=bool(graded.get("isCorrect", percent >= 60)),
            graded_by="ai",
            feedback=str(graded.get("feedback") or ""),
            rubric=rubric,
            scorePercent=percent,
        )
