"""存储原子写并发安全测试。"""
import json
import multiprocessing
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from app.main import app  # noqa: F401 - 注册内置 MPF 类型
from app.storage.store import LibraryStore, _write_json


def test_json_atomic_write_is_safe_under_contention(tmp_path):
    """并发写同一 JSON 不得争用固定 .tmp，也不得产生损坏文件。"""
    target = tmp_path / "index.json"
    workers = 16
    rounds = 20
    barrier = Barrier(workers)

    def writer(index: int) -> None:
        barrier.wait()
        for round_no in range(rounds):
            _write_json(target, {
                "writer": index,
                "round": round_no,
                "payload": [index] * 2000,
            })

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(writer, i) for i in range(workers)]
        for future in futures:
            future.result()

    parsed = json.loads(target.read_text(encoding="utf-8"))
    assert parsed["writer"] in range(workers)
    assert parsed["round"] in range(rounds)
    assert parsed["payload"] == [parsed["writer"]] * 2000
    assert not list(tmp_path.glob("*.tmp")), "原子写完成后不应残留临时文件"


def _add_folders_worker(data_dir: str, library_id: str, prefix: str, count: int) -> None:
    store = LibraryStore(data_dir)
    for index in range(count):
        store.create_folder(library_id, {"name": f"{prefix}-{index}"})


def test_separate_store_instances_do_not_lose_concurrent_updates(tmp_path):
    """多个进程/Store 实例指向同一数据目录时，写入必须串行化而不是互相覆盖。"""
    store = LibraryStore(tmp_path)
    library = store.create_library("并发库")
    workers = 4
    per_worker = 10
    ctx = multiprocessing.get_context("spawn")
    processes = [
        ctx.Process(
            target=_add_folders_worker,
            args=(str(tmp_path), library["id"], f"w{i}", per_worker),
        )
        for i in range(workers)
    ]
    for process in processes:
        process.start()
    for process in processes:
        process.join(timeout=30)
        assert process.exitcode == 0, f"worker failed: exitcode={process.exitcode}"

    saved = store.get_library(library["id"])
    assert len(saved["folders"]) == workers * per_worker
