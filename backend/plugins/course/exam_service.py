"""课程全真模拟考试定义加载、校验与服务端判分。"""
from __future__ import annotations

import json
import re
from copy import deepcopy
from pathlib import Path
from typing import Any

_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_REQUIRED_COUNTS = {
    "single_choice": 30,
    "multiple_choice": 10,
    "judgment": 20,
}


def _require_safe_id(value: str, label: str) -> str:
    if not isinstance(value, str) or not _SAFE_ID.fullmatch(value):
        raise ValueError(f"{label} 非法")
    return value


def load_exam(assets_dir: str | Path, collection_id: str, exam_id: str) -> dict:
    cid = _require_safe_id(collection_id, "collectionId")
    eid = _require_safe_id(exam_id, "examId")
    base = (Path(assets_dir) / cid / "exams").resolve()
    target = (base / f"{eid}.json").resolve()
    if not target.is_relative_to(base):
        raise ValueError("考试路径非法")
    if not target.is_file():
        raise FileNotFoundError(f"考试不存在: {eid}")
    try:
        exam = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"考试定义读取失败: {exc}") from exc
    if not isinstance(exam, dict):
        raise ValueError("考试定义必须是 JSON 对象")
    return exam


def _options_ok(options: Any) -> bool:
    return (
        isinstance(options, list)
        and len(options) >= 2
        and all(isinstance(x, str) and x.strip() for x in options)
        and len(set(options)) == len(options)
    )


def validate_exam(exam: dict) -> list[str]:
    errors: list[str] = []
    if not isinstance(exam, dict):
        return ["考试定义必须是对象"]
    if not isinstance(exam.get("id"), str) or not exam["id"].strip():
        errors.append("缺少考试 id")
    if not isinstance(exam.get("title"), str) or not exam["title"].strip():
        errors.append("缺少考试标题")
    duration = exam.get("durationSec")
    if type(duration) is not int or duration <= 0:
        errors.append("durationSec 必须为正整数")
    sections = exam.get("sections")
    if not isinstance(sections, list) or len(sections) != 3:
        return errors + ["sections 必须恰好包含单选、多选、判断三类"]

    seen_types: set[str] = set()
    seen_qids: set[str] = set()
    computed_points = 0
    for section in sections:
        if not isinstance(section, dict):
            errors.append("题型段必须是对象")
            continue
        stype = section.get("type")
        if stype not in _REQUIRED_COUNTS:
            errors.append(f"未知题型: {stype!r}")
            continue
        if stype in seen_types:
            errors.append(f"题型重复: {stype}")
        seen_types.add(stype)
        points = section.get("pointsPerQuestion")
        if type(points) is not int or points <= 0:
            errors.append(f"{stype} pointsPerQuestion 必须为正整数")
            points = 0
        questions = section.get("questions")
        required = _REQUIRED_COUNTS[stype]
        if not isinstance(questions, list):
            errors.append(f"{stype} questions 必须是数组")
            continue
        if len(questions) != required:
            errors.append(f"{stype} 题目数量必须为 {required} 道，当前 {len(questions)} 道")
        computed_points += len(questions) * points
        for q in questions:
            if not isinstance(q, dict):
                errors.append(f"{stype} 包含非对象题目")
                continue
            qid = q.get("id")
            if not isinstance(qid, str) or not qid.strip():
                errors.append(f"{stype} 存在缺少 id 的题目")
            elif qid in seen_qids:
                errors.append(f"题目 id 重复: {qid}")
            else:
                seen_qids.add(qid)
            if not isinstance(q.get("stem"), str) or not q["stem"].strip():
                errors.append(f"{stype} 题目 {qid!r} 缺少题干")
            if not isinstance(q.get("chapter"), str) or not q["chapter"].strip():
                errors.append(f"{stype} 题目 {qid!r} 缺少章节")
            if not isinstance(q.get("explanation"), str) or not q["explanation"].strip():
                errors.append(f"{stype} 题目 {qid!r} 缺少解析")
            options = q.get("options")
            if not _options_ok(options):
                errors.append(f"{stype} 题目 {qid!r} 选项非法")
                continue
            if stype in {"single_choice", "judgment"}:
                answer = q.get("answer")
                if type(answer) is not int or not 0 <= answer < len(options):
                    errors.append(f"{stype} 题目 {qid!r} 答案下标越界或类型非法")
                if stype == "judgment" and options != ["对", "错"]:
                    errors.append(f"judgment 题目 {qid!r} 选项必须为 ['对', '错']")
            else:
                answers = q.get("answers")
                if (
                    not isinstance(answers, list)
                    or len(answers) < 2
                    or any(type(i) is not int or not 0 <= i < len(options) for i in answers)
                    or len(set(answers)) != len(answers)
                ):
                    errors.append(f"multiple_choice 题目 {qid!r} 答案数组非法")

    if seen_types != set(_REQUIRED_COUNTS):
        errors.append("必须包含 single_choice、multiple_choice、judgment")
    declared_total = exam.get("totalPoints")
    if type(declared_total) is not int or declared_total != computed_points:
        errors.append(f"totalPoints 必须等于各题型分值之和 {computed_points}")
    if computed_points <= 0:
        errors.append("考试总分必须为正数")
    return errors


def public_exam(exam: dict) -> dict:
    public = deepcopy(exam)
    for section in public.get("sections", []):
        for question in section.get("questions", []):
            question.pop("answer", None)
            question.pop("answers", None)
            question.pop("explanation", None)
    return public


def _normalize_value(question: dict, stype: str, value: Any) -> Any:
    qid = question.get("id")
    option_count = len(question.get("options") or [])
    if stype in {"single_choice", "judgment"}:
        if value is None:
            return None
        if type(value) is not int or not 0 <= value < option_count:
            raise ValueError(f"题号 {qid} 的答案必须是合法选项下标")
        return value
    if value is None:
        return None
    if not isinstance(value, list):
        raise ValueError(f"题号 {qid} 的多选答案必须是数组")
    if not value:
        return None
    if any(type(i) is not int or not 0 <= i < option_count for i in value):
        raise ValueError(f"题号 {qid} 的多选答案含非法选项下标")
    if len(set(value)) != len(value):
        raise ValueError(f"题号 {qid} 的多选答案存在重复选项")
    return sorted(value)


def validate_answer_payload(exam: dict, answers: Any) -> dict[str, Any]:
    if not isinstance(answers, dict):
        raise ValueError("answers 必须是对象")
    index: dict[str, tuple[str, dict]] = {}
    for section in exam.get("sections", []):
        for question in section.get("questions", []):
            index[question["id"]] = (section["type"], question)
    unknown = sorted(set(answers) - set(index))
    if unknown:
        raise ValueError("未知题号: " + ", ".join(unknown[:10]))
    normalized: dict[str, Any] = {}
    for qid, value in answers.items():
        stype, question = index[qid]
        normalized[qid] = _normalize_value(question, stype, value)
    return normalized


def _is_correct(stype: str, question: dict, value: Any) -> bool:
    if value is None:
        return False
    if stype == "multiple_choice":
        return set(value) == set(question["answers"])
    return value == question["answer"]


def grade_exam(exam: dict, answers: Any) -> dict:
    normalized = validate_answer_payload(exam, answers)
    section_rows: list[dict] = []
    chapter_acc: dict[str, dict] = {}
    question_results: list[dict] = []
    total_score = 0
    total_max = 0
    wrong_ids: list[str] = []

    for section in exam.get("sections", []):
        stype = section["type"]
        points = section["pointsPerQuestion"]
        sec_score = 0
        sec_max = 0
        sec_correct = 0
        for question in section.get("questions", []):
            qid = question["id"]
            chapter = question.get("chapter") or "未分章"
            user_answer = normalized.get(qid)
            correct = _is_correct(stype, question, user_answer)
            awarded = points if correct else 0
            sec_score += awarded
            sec_max += points
            total_score += awarded
            total_max += points
            sec_correct += int(correct)
            if not correct:
                wrong_ids.append(qid)
            acc = chapter_acc.setdefault(chapter, {"chapter": chapter, "score": 0, "maxScore": 0, "correct": 0, "total": 0})
            acc["score"] += awarded
            acc["maxScore"] += points
            acc["correct"] += int(correct)
            acc["total"] += 1
            correct_answer = question.get("answers") if stype == "multiple_choice" else question.get("answer")
            question_results.append({
                "id": qid,
                "sectionId": section.get("id"),
                "type": stype,
                "chapter": chapter,
                "stem": question.get("stem"),
                "options": deepcopy(question.get("options") or []),
                "userAnswer": deepcopy(user_answer),
                "correctAnswer": deepcopy(correct_answer),
                "correct": correct,
                "score": awarded,
                "maxScore": points,
                "explanation": question.get("explanation", ""),
            })
        section_rows.append({
            "id": section.get("id"),
            "type": stype,
            "title": section.get("title", ""),
            "score": sec_score,
            "maxScore": sec_max,
            "correct": sec_correct,
            "total": len(section.get("questions", [])),
        })

    percent = round((total_score / total_max) * 100, 1) if total_max else 0.0
    return {
        "score": total_score,
        "maxScore": total_max,
        "percent": percent,
        "correctCount": len(question_results) - len(wrong_ids),
        "totalQuestions": len(question_results),
        "sectionScores": section_rows,
        "chapterScores": list(chapter_acc.values()),
        "wrongQuestionIds": wrong_ids,
        "questionResults": question_results,
    }