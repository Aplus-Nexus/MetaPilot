"""多集合课程包资产分发测试（真实回归）。

背景：读取端是 GET /api/plugins/course/assets/{cid}/{file}，cid 为**集合
自己的 id**，故资产必须写进它所属集合的目录。而导入器此前无论包里有几个
集合，资产一律写入 created[0] 的目录。

规范（04-插件开发指南 §11）明确 collections 是数组，多集合课程包合法，
因此多集合包中第二个及之后集合的交互块在页面上全部 404（白屏）——
现有课程包恰好都是单集合，长期掩盖了该缺陷。

另修：路径穿越防护原用 str.startswith 前缀匹配，会把 <base>_evil/x
误判为在 <base> 之内（Python startswith 是纯字符串前缀），改为
is_relative_to。
"""
import io
import json
import tempfile
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app
from app.plugins.base import manager
from app.storage.progress import ProgressStore
from app.storage.stats import StatsStore
from app.storage.store import LibraryStore
from app.services.importer import CourseImporter

client = TestClient(app)


def _reset():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_multi_"))
    manager.configure(tmp)
    app.state.store = LibraryStore(tmp)
    app.state.progress = ProgressStore(tmp)
    app.state.stats = StatsStore(tmp)
    app.state.importer = CourseImporter(app.state.store, tmp / "assets" / "courses")


def setup_function():
    _reset()


def make_zip(manifest: dict, assets: dict) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        for name, content in (assets or {}).items():
            zf.writestr(name, content)
    return buf.getvalue()


def _import(manifest, assets):
    z = make_zip(manifest, assets)
    return client.post(
        "/api/plugins/course/import", files={"file": ("course.zip", z, "application/zip")}
    )


def _col(name, asset_file, **extra):
    """构造一个含单个 interactive 块、引用 asset_file 的集合"""
    return {
        "name": name,
        "kind": "course",
        **extra,
        "documents": [
            {
                "name": "文档",
                "docType": "study",
                "sections": [
                    {
                        "name": "小节",
                        "blocks": [
                            {"type": "interactive", "title": "交互", "file": asset_file, "height": 400}
                        ],
                    }
                ],
            }
        ],
    }


def test_multi_collection_assets_go_to_owning_collection():
    """核心回归：每个集合的交互资产必须落在自己的 assets/<cid>/ 下。"""
    manifest = {
        "name": "多集合课程",
        "folders": [
            _col("课程A", "interactives/a.html"),
            _col("课程B", "interactives/b.html"),
            _col("课程C", "interactives/c.html"),
        ],
    }
    r = _import(manifest, {"interactives/a.html": b"A", "interactives/b.html": b"B", "interactives/c.html": b"C"})
    assert r.status_code == 200, r.text
    imported = r.json()["imported"]
    assert len(imported) == 3
    assets_dir = app.state.importer.assets_dir

    for item, expect in zip(imported, [b"A", b"B", b"C"]):
        cid = item["collectionId"]
        p = assets_dir / cid / "interactives" / f"{expect.decode().lower()}.html"
        assert p.is_file(), f"集合 {item['name']} 的资产缺失: {p}"
        assert p.read_bytes() == expect


def test_multi_collection_import_is_batched_and_preserves_manifest_fields(monkeypatch):
    """多集合导入只加载整库一次、最多落盘两次，并保留完整内容与资产归属。"""
    manifest = {
        "id": "multi-batch-metadata",
        "name": "多集合批量导入",
        "author": "manifest-author",
        "version": "2.0.0",
        "formatVersion": 3,
        "folders": [
            {
                "name": "集合A",
                "kind": "course",
                "description": "集合A描述",
                "author": "collection-author",
                "version": "1.2.3",
                "documents": [
                    {
                        "name": "集合A文档",
                        "docType": "reference",
                        "folderId": "subfolder-a",
                        "sections": [
                            {
                                "name": "集合A小节",
                                "refDocId": "ref-a",
                                "blocks": [
                                    {
                                        "type": "interactive",
                                        "title": "集合A交互",
                                        "file": "interactives/a.html",
                                        "height": 480,
                                        "mode": "dynamic",
                                        "scenario": "场景A",
                                    }
                                ],
                            }
                        ],
                    }
                ],
            },
            _col("集合B", "interactives/b.html"),
        ],
    }

    store = app.state.store
    calls = {"load": 0, "save": 0}
    original_load = store._load_lib
    original_save = store._save_lib

    def counted_load(lid):
        calls["load"] += 1
        return original_load(lid)

    def counted_save(lib):
        calls["save"] += 1
        return original_save(lib)

    monkeypatch.setattr(store, "_load_lib", counted_load)
    monkeypatch.setattr(store, "_save_lib", counted_save)
    r = _import(
        manifest,
        {"interactives/a.html": b"A", "interactives/b.html": b"B"},
    )
    assert r.status_code == 200, r.text
    assert calls["load"] == 1, f"expected one library load, got {calls['load']}"
    assert calls["save"] <= 2, f"expected <=2 library writes, got {calls['save']}"

    lib = client.get(f"/api/libraries/{r.json()['libraryId']}").json()
    folders = [f for f in lib["folders"] if f.get("packageId") == "multi-batch-metadata"]
    assert [f["name"] for f in folders] == ["集合A", "集合B"]
    folder_a, folder_b = folders

    assert folder_a["author"] == "collection-author"
    assert folder_a["version"] == "1.2.3"
    assert folder_a["formatVersion"] == 3
    assert folder_a["description"] == "集合A描述"
    assert folder_b["author"] == "manifest-author"
    assert folder_b["version"] == "2.0.0"
    assert folder_b["formatVersion"] == 3

    doc_a = folder_a["documents"][0]
    assert doc_a["name"] == "集合A文档"
    assert doc_a["docType"] == "reference"
    assert doc_a["folderId"] == "subfolder-a"
    sec_a = doc_a["sections"][0]
    assert sec_a["name"] == "集合A小节"
    assert sec_a["refDocId"] == "ref-a"
    block_a = sec_a["blocks"][0]
    assert block_a["type"] == "interactive"
    assert block_a["title"] == "集合A交互"
    assert block_a["file"] == "interactives/a.html"
    assert block_a["height"] == 480
    assert block_a["mode"] == "dynamic"
    assert block_a["scenario"] == "场景A"

    assets_dir = app.state.importer.assets_dir
    for folder, name, payload in ((folder_a, "a.html", b"A"), (folder_b, "b.html", b"B")):
        asset = assets_dir / folder["id"] / "interactives" / name
        assert asset.is_file(), f"集合 {folder['name']} 的资产缺失: {asset}"
        assert asset.read_bytes() == payload


def test_multi_collection_assets_served_over_http():
    """端到端：每个集合的资产都能通过 assets 端点正常读取（不 404）。"""
    manifest = {
        "name": "多集合课程2",
        "folders": [_col("甲", "interactives/x.html"), _col("乙", "interactives/y.html")],
    }
    r = _import(manifest, {"interactives/x.html": b"X", "interactives/y.html": b"Y"})
    assert r.status_code == 200, r.text
    for item, expect in zip(r.json()["imported"], [b"X", b"Y"]):
        cid = item["collectionId"]
        resp = client.get(f"/api/plugins/course/assets/{cid}/interactives/{expect.decode().lower()}.html")
        assert resp.status_code == 200, f"集合 {item['name']} 资产 404: {resp.status_code}"
        assert resp.content == expect


def test_multi_collection_reimport_replaces_all_previous_collections():
    manifest = {
        "id": "multi-reimport",
        "name": "多集合重导入",
        "folders": [_col("甲", "interactives/x.html"), _col("乙", "interactives/y.html")],
    }
    first = _import(manifest, {"interactives/x.html": b"X", "interactives/y.html": b"Y"})
    assert first.status_code == 200, first.text
    lib_id = first.json()["libraryId"]
    second = client.post(
        "/api/plugins/course/import",
        data={"libraryId": lib_id},
        files={"file": ("course.zip", make_zip(manifest, {"interactives/x.html": b"X2", "interactives/y.html": b"Y2"}), "application/zip")},
    )
    assert second.status_code == 200, second.text
    lib = client.get(f"/api/libraries/{lib_id}").json()
    matching = [f for f in lib["folders"] if f.get("packageId") == "multi-reimport"]
    assert len(matching) == 2


def test_single_collection_legacy_behavior_preserved():
    """单集合包行为不变：资产落在该集合目录。"""
    r = _import({"name": "单集合", "folders": [_col("唯一", "interactives/only.html")]},
                {"interactives/only.html": b"ONLY"})
    assert r.status_code == 200, r.text
    cid = r.json()["imported"][0]["collectionId"]
    p = app.state.importer.assets_dir / cid / "interactives" / "only.html"
    assert p.is_file() and p.read_bytes() == b"ONLY"


def test_explicit_asset_prefix_distribution():
    """manifest 显式声明 assetPrefix 时按前缀分发（多集合各自带目录的包）。"""
    manifest = {
        "name": "带前缀",
        "folders": [
            _col("P1", "p1/i.html", assetPrefix="p1"),
            _col("P2", "p2/i.html", assetPrefix="p2"),
        ],
    }
    r = _import(manifest, {"p1/i.html": b"P1DATA", "p2/i.html": b"P2DATA"})
    assert r.status_code == 200, r.text
    items = r.json()["imported"]
    assets_dir = app.state.importer.assets_dir
    assert (assets_dir / items[0]["collectionId"] / "p1" / "i.html").is_file()
    assert (assets_dir / items[1]["collectionId"] / "p2" / "i.html").is_file()


def test_path_traversal_asset_is_skipped_not_written_outside():
    """恶意相对路径不得写到集合目录之外。"""
    r = _import({"name": "穿越", "folders": [_col("T", "interactives/t.html")]},
                {"../../../../evil.html": b"EVIL", "interactives/t.html": b"OK"})
    assert r.status_code == 200, r.text
    cid = r.json()["imported"][0]["collectionId"]
    assets_dir = app.state.importer.assets_dir.resolve()
    evil = (assets_dir / cid / "../../../../evil.html").resolve()
    assert not evil.is_file(), "穿越资产被写到了集合目录之外"
    assert (assets_dir / cid / "interactives" / "t.html").is_file()


def test_asset_endpoint_blocks_traversal():
    """assets 端点不得读出集合目录之外的文件。"""
    r = _import({"name": "穿越读", "folders": [_col("R", "interactives/r.html")]},
                {"interactives/r.html": b"R"})
    cid = r.json()["imported"][0]["collectionId"]
    for evil in ("../../secret.txt", "/../../secret.txt"):
        resp = client.get(f"/api/plugins/course/assets/{cid}/{evil}")
        assert resp.status_code in (404, 400), f"{evil} 竟返回 {resp.status_code}"
