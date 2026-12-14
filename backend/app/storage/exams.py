"""模拟考试草稿与历史成绩存储。

布局：data_dir/exam_attempts.json
{
  "drafts": {cid: {examId: {answers, remainingSec, updatedAt}}},
  "attempts": {cid: {examId: [attempt, ...]}}
}
"""
from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path
from typing import Any

from .store import StorageLock, _read_json, _write_json, now_iso

MAX_DRAFT_ANSWERS = 200
MAX_DRAFT_JSON_CHARS = 50_000
MAX_ATTEMPTS_PER_EXAM = 100


def _empty() -> dict:
    return {"drafts": {}, "attempts": {}}


class ExamStore:
    def __init__(self, data_dir: str | Path):
        self.path = Path(data_dir) / "exam_attempts.json"
        self.lock = StorageLock(self.path.with_name(f".{self.path.name}.lock"))

    def _load(self) -> dict:
        data = _read_json(self.path, None)
        if not isinstance(data, dict):
            return _empty()
        drafts = data.get("drafts")
        attempts = data.get("attempts")
        if not isinstance(drafts, dict) or not isinstance(attempts, dict):
            return _empty()
        return {"drafts": drafts, "attempts": attempts}

    def _save(self, data: dict) -> None:
        _write_json(self.path, data)

    @staticmethod
    def _validate_draft(answers: Any, remaining_sec: int) -> dict:
        if not isinstance(answers, dict):
            raise ValueError("answers 必须是对象")
        if len(answers) > MAX_DRAFT_ANSWERS:
            raise ValueError(f"草稿题目数超过上限 {MAX_DRAFT_ANSWERS}")
        normalized: dict[str, Any] = {}
        for key, value in answers.items():
            if not isinstance(key, str) or not key.strip() or len(key) > 128:
                raise ValueError("草稿包含非法题号")
            if isinstance(value, list):
                if len(value) > 16:
                    raise ValueError(f"题号 {key} 的答案数组过长")
                normalized[key] = deepcopy(value)
            elif type(value) is int or isinstance(value, str) or value is None:
                if isinstance(value, str) and len(value) > 128:
                    raise ValueError(f"题号 {key} 的答案过长")
                normalized[key] = value
            else:
                raise ValueError(f"题号 {key} 的答案类型非法")
        encoded = json.dumps(normalized, ensure_ascii=False, separators=(",", ":"))
        if len(encoded) > MAX_DRAFT_JSON_CHARS:
            raise ValueError("草稿答案体积过大")
        if type(remaining_sec) is not int or remaining_sec < 0 or remaining_sec > 86_400:
            raise ValueError("remainingSec 必须在 0–86400 之间")
        return normalized

    def get_draft(self, collection_id: str, exam_id: str) -> dict | None:
        data = self._load()
        item = data["drafts"].get(collection_id, {}).get(exam_id)
        return deepcopy(item) if isinstance(item, dict) else None

    def save_draft(self, collection_id: str, exam_id: str, answers: dict, remaining_sec: int) -> dict:
        normalized = self._validate_draft(answers, remaining_sec)
        with self.lock:
            data = self._load()
            item = {
                "answers": normalized,
                "remainingSec": remaining_sec,
                "updatedAt": now_iso(),
            }
            data["drafts"].setdefault(collection_id, {})[exam_id] = item
            self._save(data)
            return deepcopy(item)

    def clear_draft(self, collection_id: str, exam_id: str) -> bool:
        with self.lock:
            data = self._load()
            exams = data["drafts"].get(collection_id)
            removed = isinstance(exams, dict) and exam_id in exams
            if isinstance(exams, dict):
                exams.pop(exam_id, None)
                if not exams:
                    data["drafts"].pop(collection_id, None)
            self._save(data)
            return removed

    def add_attempt(self, collection_id: str, exam_id: str, attempt: dict) -> dict:
        if not isinstance(attempt, dict):
            raise ValueError("attempt 必须是对象")
        with self.lock:
            data = self._load()
            history = data["attempts"].setdefault(collection_id, {}).setdefault(exam_id, [])
            history.append(deepcopy(attempt))
            if len(history) > MAX_ATTEMPTS_PER_EXAM:
                del history[: len(history) - MAX_ATTEMPTS_PER_EXAM]
            # 交卷成功后不再保留同卷草稿，避免下一轮误恢复旧答案。
            exams = data["drafts"].get(collection_id)
            if isinstance(exams, dict):
                exams.pop(exam_id, None)
                if not exams:
                    data["drafts"].pop(collection_id, None)
            self._save(data)
            return deepcopy(attempt)

    def list_attempts(self, collection_id: str, exam_id: str) -> list[dict]:
        data = self._load()
        history = data["attempts"].get(collection_id, {}).get(exam_id, [])
        if not isinstance(history, list):
            return []
        return deepcopy(history)