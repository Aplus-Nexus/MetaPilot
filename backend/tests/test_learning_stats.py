"""课程学习统计（stats/sessions + summary）健壮性测试。

覆盖：
- 非法 startAt 在 API 入口被 422 拒绝（SessionIn 校验，源头拦截）；
- 存量坏记录（绕过校验直接写入，模拟早期数据/手改）不会导致 summary 500。
"""
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app
from app.plugins.base import manager
from app.storage.progress import ProgressStore
from app.storage.stats import StatsStore
from app.storage.store import LibraryStore

client = TestClient(app)


def _reset():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_ls_"))
    manager.configure(tmp)
    app.state.store = LibraryStore(tmp)
    app.state.progress = ProgressStore(tmp)
    app.state.stats = StatsStore(tmp)


def setup_function():
    _reset()


def _make_collection() -> dict:
    lib = client.post("/api/libraries", json={"name": "测试库"}).json()
    return client.post(
        f"/api/libraries/{lib['id']}/folders",
        json={"name": "统计课程", "kind": "course"},
    ).json()


def test_add_session_rejects_bad_start_at():
    """startAt 非法时 POST /sessions 应 422（防止坏值写入后 summary 持续 500）。"""
    col = _make_collection()
    ok = client.post("/api/plugins/course/stats/sessions", json={
        "collectionId": col["id"], "startAt": "2025-99-99T00:00:00",
    })
    assert ok.status_code == 422, f"非法 startAt 应 422 而非 {ok.status_code}: {ok.text}"
    bad2 = client.post("/api/plugins/course/stats/sessions", json={
        "collectionId": col["id"], "startAt": "garbage",
    })
    assert bad2.status_code == 422
    # 合法值应正常写入
    good = client.post("/api/plugins/course/stats/sessions", json={
        "collectionId": col["id"], "durationSec": 60,
    })
    assert good.status_code == 200


def test_summary_tolerates_pre_existing_bad_records():
    """存量坏 startAt 记录（绕过 API 校验）不应导致 summary 500。"""
    col = _make_collection()
    # 先写一条合法记录
    client.post("/api/plugins/course/stats/sessions", json={
        "collectionId": col["id"], "durationSec": 30,
    })
    # 直接向 StatsStore 注入坏记录（模拟早期/手改污染）
    with app.state.stats.lock:
        data = app.state.stats._load()
        data["sessions"].append({
            "collectionId": col["id"], "durationSec": 999,
            "startAt": "not-a-date", "endAt": "",
        })
        app.state.stats._save(data)
    r = client.get("/api/plugins/course/stats/summary")
    assert r.status_code == 200, f"summary 不应 500: {r.status_code} {r.text}"
    body = r.json()
    assert body["sessionCount"] >= 1
    # 坏记录不计入统计时长
    assert body["totalSeconds"] == 30, f"坏记录不应污染统计: {body}"
