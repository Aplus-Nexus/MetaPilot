"""集合类型（kind）白名单校验测试。

背景：create_folder 与 update_folder 此前对 kind 零校验，任意字符串
（如 "bogus"）都会被持久化。未注册的 kind 拿不到 openRoute，前端会
退化成「点击无反应 + 徽标回退成笔记」，用户得到一个彻底失联的集合。
更严重的是把含文档的集合改成 kind=folder（纯目录）后，其 documents
在界面上再无任何入口，成为不可达数据。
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
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_kindguard_"))
    manager.configure(tmp)
    app.state.store = LibraryStore(tmp)
    app.state.progress = ProgressStore(tmp)
    app.state.stats = StatsStore(tmp)


def setup_function():
    _reset()


def _new_col(kind="note", name="文档集"):
    lib = client.post("/api/libraries", json={"name": "库"}).json()
    col = client.post(f"/api/libraries/{lib['id']}/folders", json={"name": name, "kind": kind}).json()
    return lib, col


def test_create_rejects_unknown_kind():
    """创建时拒绝未注册的 kind，返回 400 且不落库。"""
    lib, _ = _new_col()
    r = client.post(f"/api/libraries/{lib['id']}/folders", json={"name": "坏类型", "kind": "bogus"})
    assert r.status_code == 400, f"未拒绝未知 kind（得到 {r.status_code}）"
    body = r.json()["detail"]
    assert "bogus" in body
    # 错误信息应帮助自纠：列出可用类型
    for k in ("note", "kb", "canvas", "folder"):
        assert k in body, f"错误信息未列出可用类型 {k}"
    # 未落库
    names = [f["name"] for f in client.get("/api/libraries").json()[0]["folders"]]
    assert "坏类型" not in names


def test_create_accepts_all_registered_kinds():
    """所有已注册 kind（含插件声明的）均应放行。"""
    lib, _ = _new_col()
    kinds = client.get("/api/folder-kinds").json()
    ids = [k["id"] if isinstance(k, dict) and "id" in k else k for k in kinds]
    assert "course" in ids, "插件声明的 kind 应在注册表内"
    for k in ids:
        r = client.post(f"/api/libraries/{lib['id']}/folders", json={"name": f"集合-{k}", "kind": k})
        assert r.status_code == 200, f"已注册 kind {k} 被误拒: {r.status_code} {r.text}"
        assert r.json()["kind"] == k


def test_create_rejects_empty_kind():
    lib, _ = _new_col()
    r = client.post(f"/api/libraries/{lib['id']}/folders", json={"name": "空类型", "kind": "  "})
    assert r.status_code == 400


def test_update_rejects_unknown_kind():
    lib, col = _new_col()
    r = client.put(f"/api/folders/{col['id']}", json={"kind": "bogus"})
    assert r.status_code == 400
    assert client.get(f"/api/folders/{col['id']}").json()["kind"] == "note"


def test_update_allows_switch_between_registered_kinds():
    lib, col = _new_col()
    for k in ("kb", "course", "note"):
        r = client.put(f"/api/folders/{col['id']}", json={"kind": k})
        assert r.status_code == 200, f"切换到 {k} 被拒: {r.text}"
        assert client.get(f"/api/folders/{col['id']}").json()["kind"] == k


def test_update_to_folder_rejected_when_has_documents():
    """核心保护：含文档的集合不得降级为纯目录（否则文档变失联数据）。"""
    lib, col = _new_col()
    doc = client.post(f"/api/folders/{col['id']}/documents",
                      json={"name": "文档1", "docType": "study"}).json()
    r = client.put(f"/api/folders/{col['id']}", json={"kind": "folder"})
    assert r.status_code == 400, f"含文档时降级为 folder 应被拒（得到 {r.status_code}）"
    assert "文档" in r.json()["detail"]
    # 类型未变，文档仍在
    after = client.get(f"/api/folders/{col['id']}").json()
    assert after["kind"] == "note"
    assert [d["id"] for d in after["documents"]] == [doc["id"]]


def test_update_to_folder_allowed_when_empty():
    """空集合可以改为纯目录（这是合法的组织结构变更）。"""
    lib, col = _new_col()
    r = client.put(f"/api/folders/{col['id']}", json={"kind": "folder"})
    assert r.status_code == 200
    assert client.get(f"/api/folders/{col['id']}").json()["kind"] == "folder"


def test_update_without_kind_field_unaffected():
    """只改名称等字段时不应触发 kind 校验。"""
    lib, col = _new_col()
    r = client.put(f"/api/folders/{col['id']}", json={"name": "新名字", "description": "d"})
    assert r.status_code == 200
    assert client.get(f"/api/folders/{col['id']}").json()["name"] == "新名字"
