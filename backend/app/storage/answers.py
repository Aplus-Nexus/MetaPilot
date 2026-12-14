"""答题记录存储：每个课程独立，记录每个小节内每道题的用户作答与判题结果。

与 ProgressStore 分离：进度是「学到哪了」，答案是「做过什么」，两者生命周期不同
（用户可主动清空答案重做，但进度通常保留）。单独成文件也避免刷题时频繁写坏进度表。

布局：data_dir/answers.json
    {"collections": {cid: {sid: {blockId: {value, submitted, correct, savedAt}}}}}

设计要点：
- 写入按 blockId 粒度覆盖，不做合并逻辑（天然幂等：同一题反复提交只留最后一次）
- 单条记录只存「用户作答 + 是否已提交 + 判题结果」，不存题干（题干随课程内容走）
- 文件损坏时按空表处理，避免单文件异常导致整个学习页 500（与 ProgressStore 一致）
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

from .store import StorageLock, _read_json, _write_json, now_iso

# 单次写入的答案体积上限（防止异常大文本把 answers.json 撑爆）
MAX_VALUE_CHARS = 20000
# 单个小节最多记录的题目数（防御异常数据）
MAX_BLOCKS_PER_SECTION = 500


class AnswerStore:
    def __init__(self, data_dir: str | Path):
        self.path = Path(data_dir) / "answers.json"
        self.lock = StorageLock(self.path.with_name(f".{self.path.name}.lock"))

    def _load(self) -> dict:
        data = _read_json(self.path, None)
        if not isinstance(data, dict) or not isinstance(data.get("collections"), dict):
            return {"collections": {}}
        return data

    def _save(self, data: dict) -> None:
        _write_json(self.path, data)

    @classmethod
    def _sanitize(cls, value: Any) -> Any:
        """裁剪超大内容，防止单条答案异常膨胀。

        数组必须逐元素处理而不能只保留 int：填空题的 value 就是「字符串数组」，
        若按「选择题下标列表」过滤会把答案清成空列表，直接导致答完刷新即丢。
        """
        if isinstance(value, str):
            return value[:MAX_VALUE_CHARS]
        if isinstance(value, list):
            if len(value) > MAX_VALUE_CHARS:
                value = value[:MAX_VALUE_CHARS]
            return [cls._sanitize(v) for v in value]
        return value

    def get_section(self, collection_id: str, section_id: str) -> dict:
        """返回该小节全部题的作答记录（形如 {blockId: {...}}）。"""
        data = self._load()
        sec = data["collections"].get(collection_id, {}).get(section_id, {})
        return sec if isinstance(sec, dict) else {}

    def get_collection(self, collection_id: str) -> dict:
        """返回该课程全部小节的作答记录。"""
        data = self._load()
        col = data["collections"].get(collection_id, {})
        return col if isinstance(col, dict) else {}

    def save_answer(
        self,
        collection_id: str,
        section_id: str,
        block_id: str,
        value: Any,
        submitted: bool = False,
        correct: Optional[bool] = None,
        score: Optional[float] = None,
    ) -> dict:
        """写入/覆盖单题作答，返回落库后的记录。"""
        with self.lock:
            data = self._load()
            col = data["collections"].setdefault(collection_id, {})
            sec = col.setdefault(section_id, {})
            if not isinstance(sec, dict):
                sec = {}
                col[section_id] = sec
            # 防御：题目数异常膨胀时丢弃最早的一半（简单有效的止损）
            if len(sec) >= MAX_BLOCKS_PER_SECTION and block_id not in sec:
                for k in list(sec.keys())[: MAX_BLOCKS_PER_SECTION // 2]:
                    sec.pop(k, None)
            rec = {
                "value": self._sanitize(value),
                "submitted": bool(submitted),
                "correct": correct,
                "score": score,
                "savedAt": now_iso(),
            }
            sec[block_id] = rec
            self._save(data)
            return rec

    def clear_section(self, collection_id: str, section_id: str) -> int:
        """清空某小节全部作答（重做本章节），返回清掉的题目数。"""
        with self.lock:
            data = self._load()
            col = data["collections"].get(collection_id, {})
            sec = col.get(section_id)
            n = len(sec) if isinstance(sec, dict) else 0
            if isinstance(sec, dict):
                sec.clear()
            # 小节空了就把小节键也去掉，避免留下空壳
            if isinstance(col, dict) and not col.get(section_id):
                col.pop(section_id, None)
            if isinstance(col, dict) and not col:
                data["collections"].pop(collection_id, None)
            self._save(data)
            return n

    def clear_collection(self, collection_id: str) -> int:
        """清空整门课程全部作答，返回清掉的题目数。"""
        with self.lock:
            data = self._load()
            col = data["collections"].pop(collection_id, {})
            self._save(data)
            if not isinstance(col, dict):
                return 0
            return sum(len(v) for v in col.values() if isinstance(v, dict))

    def remove_collection(self, collection_id: str) -> None:
        with self.lock:
            data = self._load()
            data["collections"].pop(collection_id, None)
            self._save(data)

    def all(self) -> dict:
        return self._load()["collections"]
