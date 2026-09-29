"""folder kind 注册表测试（纯目录文件夹此前未注册导致前端两处操作失败）。

背景：kind="folder" 用于组织文档的纯目录，但此前不在
CORE_COLLECTION_KINDS 中，因此：
- /api/folder-kinds 不含 folder → 前端 kindMeta["folder"] 为 undefined，
  LibraryManagerView / LibraryDetail 的徽标回退成 kindNote，把文件夹
  标成「笔记」；
- 同理无 openRoute，纯目录内文档的 href 为空，点击后静默无反应。

修复后 folder 作为核心 kind 正式注册（无 openRoute，前端据此进入内部浏览）。
"""
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app
from app.plugins.base import CORE_COLLECTION_KINDS, manager
from app.storage.progress import ProgressStore
from app.storage.stats import StatsStore
from app.storage.store import LibraryStore

client = TestClient(app)


def _reset():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_folderkind_"))
    manager.configure(tmp)
    app.state.store = LibraryStore(tmp)
    app.state.progress = ProgressStore(tmp)
    app.state.stats = StatsStore(tmp)


def setup_function():
    _reset()


def test_folder_kind_registered_in_core_registry():
    """folder 必须在核心 kind 注册表内，且不声明 openRoute（前端据此进入内部浏览）。"""
    assert "folder" in CORE_COLLECTION_KINDS
    meta = CORE_COLLECTION_KINDS["folder"]
    assert meta.get("labelKey") == "core.library.kindFolder"
    assert meta.get("icon") == "FolderTree"
    # 无 openRoute：纯目录不是内容页，点击应进入内部浏览而非导航
    assert not meta.get("openRoute")


def test_folder_kinds_endpoint_includes_folder():
    """GET /api/folder-kinds 必须下发 folder（此前缺失导致徽标回退成「笔记」）。"""
    kinds = client.get("/api/folder-kinds").json()
    ids = [k["id"] if isinstance(k, dict) and "id" in k else k for k in kinds]
    assert "folder" in ids, f"folder 未在 /api/folder-kinds 中: {ids}"
    # 核心原有类型不受影响
    for k in ("note", "kb", "canvas"):
        assert k in ids, f"核心 kind {k} 丢失: {ids}"


def test_collection_kinds_alias_also_includes_folder():
    """旧路径别名 /api/collection-kinds 与新路径保持一致。"""
    new_ids = [k["id"] if isinstance(k, dict) and "id" in k else k for k in client.get("/api/folder-kinds").json()]
    old_ids = [k["id"] if isinstance(k, dict) and "id" in k else k for k in client.get("/api/collection-kinds").json()]
    assert old_ids == new_ids


def test_folder_creation_uses_registered_kind():
    """新建纯目录文件夹后，它应能被库列表与 kind 注册表一致地识别。"""
    lib = client.post("/api/libraries", json={"name": "库"}).json()
    col = client.post(f"/api/libraries/{lib['id']}/folders",
                      json={"name": "我的目录", "kind": "folder"}).json()
    assert col["kind"] == "folder"
    # 该集合的 kind 必须在注册表内，前端才拿得到正确的名称/图标
    assert col["kind"] in CORE_COLLECTION_KINDS
    # 无 openRoute → 前端不会构造出死链，点击应进入内部浏览
    assert not CORE_COLLECTION_KINDS[col["kind"]].get("openRoute")
