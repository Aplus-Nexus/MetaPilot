"""存储原子写并发安全测试。"""
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from app.storage.store import _write_json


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
