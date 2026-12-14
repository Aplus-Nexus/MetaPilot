"""学习数据存储跨进程并发测试。"""
import multiprocessing
from pathlib import Path

from app.storage.ai_usage import AIUsageStore
from app.storage.progress import ProgressStore


def _progress_worker(data_dir: str, prefix: str, count: int) -> None:
    store = ProgressStore(data_dir)
    for index in range(count):
        store.set_completed("collection", f"{prefix}-{index}", True)


def test_progress_updates_from_multiple_processes_are_not_lost(tmp_path):
    workers = 4
    per_worker = 10
    ctx = multiprocessing.get_context("spawn")
    processes = [
        ctx.Process(
            target=_progress_worker,
            args=(str(tmp_path), f"w{i}", per_worker),
        )
        for i in range(workers)
    ]
    for process in processes:
        process.start()
    for process in processes:
        process.join(timeout=30)
        assert process.exitcode == 0, f"worker failed: exitcode={process.exitcode}"

    completed = ProgressStore(tmp_path).get("collection")["completedSections"]
    assert len(completed) == workers * per_worker


def _ai_usage_worker(data_dir: str, prefix: str, count: int) -> None:
    store = AIUsageStore(Path(data_dir))
    for index in range(count):
        store.add({
            "ts": "2026-12-14T00:00:00",
            "plugin": prefix,
            "model": "test-model",
            "inputTokens": index,
            "outputTokens": 1,
        })


def test_ai_usage_updates_from_multiple_processes_are_not_lost(tmp_path):
    workers = 4
    per_worker = 10
    ctx = multiprocessing.get_context("spawn")
    processes = [
        ctx.Process(
            target=_ai_usage_worker,
            args=(str(tmp_path), f"w{i}", per_worker),
        )
        for i in range(workers)
    ]
    for process in processes:
        process.start()
    for process in processes:
        process.join(timeout=30)
        assert process.exitcode == 0, f"worker failed: exitcode={process.exitcode}"

    assert len(AIUsageStore(tmp_path)._load()) == workers * per_worker
