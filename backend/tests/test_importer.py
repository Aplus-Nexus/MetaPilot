"""课程包导入/导出测试。"""
import io
import json
import tempfile
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app
from app.plugins.base import manager
from app.services.importer import CourseImporter
from app.storage.progress import ProgressStore
from app.storage.stats import StatsStore
from app.storage.store import LibraryStore

client = TestClient(app)


def _reset():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_imp_"))
    manager.configure(tmp)
    assets = tmp / "assets" / "courses"
    app.state.store = LibraryStore(tmp)
    app.state.progress = ProgressStore(tmp)
    app.state.stats = StatsStore(tmp)
    app.state.importer = CourseImporter(app.state.store, assets)


def setup_function():
    _reset()


def make_zip(manifest: dict, assets: dict | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        for name, content in (assets or {}).items():
            zf.writestr(name, content)
    return buf.getvalue()


def sample_manifest() -> dict:
    return {
        "formatVersion": 1,
        "id": "demo-course",
        "name": "示例课程",
        "author": "MetaPilot",
        "version": "1.0.0",
        "description": "导入测试课程",
        "library": {"name": "专业库", "description": "导入自动建库"},
        "collections": [
            {
                "name": "示例课程",
                "kind": "course",
                "description": "",
                "documents": [
                    {
                        "name": "第1章",
                        "docType": "study",
                        "sections": [
                            {
                                "name": "知识点1",
                                "blocks": [
                                    {"type": "markdown", "content": "# 你好"},
                                    {"type": "single_choice", "question": "Q",
                                     "options": ["A", "B"], "answer": 0},
                                    {"type": "interactive", "title": "演示",
                                     "file": "interactives/demo.html", "height": 400},
                                ],
                            }
                        ],
                    }
                ],
            }
        ],
    }


def test_import_course_zip():
    z = make_zip(sample_manifest(), {"interactives/demo.html": b"<h1>demo</h1>"})
    r = client.post(
        "/api/plugins/course/import",
        files={"file": ("course.zip", z, "application/zip")},
    )
    assert r.status_code == 200, r.text
    result = r.json()
    assert result["packageId"] == "demo-course"
    cid = result["imported"][0]["collectionId"]

    # 库树
    lib = client.get(f"/api/libraries/{result['libraryId']}").json()
    col = lib["folders"][0]
    assert col["name"] == "示例课程"
    assert col["packageId"] == "demo-course"
    blocks = col["documents"][0]["sections"][0]["blocks"]
    assert [b["type"] for b in blocks] == ["markdown", "single_choice", "interactive"]

    # 资产落盘检查（静态挂载指向真实 data 目录，测试直接检查 importer 目录）
    asset_path = app.state.importer.assets_dir / cid / "interactives" / "demo.html"
    assert asset_path.exists()
    assert asset_path.read_bytes() == b"<h1>demo</h1>"


def test_import_replaces_same_package():
    z = make_zip(sample_manifest(), {"interactives/demo.html": b"v1"})
    r1 = client.post("/api/plugins/course/import", files={"file": ("c.zip", z, "application/zip")})
    lib_id = r1.json()["libraryId"]
    old_cid = r1.json()["imported"][0]["collectionId"]

    # 同一 packageId 再次导入（v2 内容）
    m2 = sample_manifest()
    m2["collections"][0]["documents"][0]["sections"][0]["blocks"] = [
        {"type": "markdown", "content": "# v2"}
    ]
    r2 = client.post(
        "/api/plugins/course/import",
        data={"libraryId": lib_id},
        files={"file": ("c.zip", make_zip(m2, {"interactives/demo.html": b"v2"}), "application/zip")},
    )
    new_cid = r2.json()["imported"][0]["collectionId"]
    assert new_cid != old_cid

    lib = client.get(f"/api/libraries/{lib_id}").json()
    assert len(lib["folders"]) == 1  # 旧课程被替换
    assert lib["folders"][0]["id"] == new_cid


def test_failed_reimport_keeps_previous_course(monkeypatch):
    """替换导入在新内容创建失败时应保留旧版本，方便用户重试。"""
    z = make_zip(sample_manifest(), {"interactives/demo.html": b"v1"})
    first = client.post("/api/plugins/course/import", files={"file": ("c.zip", z, "application/zip")})
    assert first.status_code == 200
    lib_id = first.json()["libraryId"]
    old_cid = first.json()["imported"][0]["collectionId"]

    def fail_create_folders_tree(*args, **kwargs):
        raise OSError("simulated disk failure")

    monkeypatch.setattr(app.state.store, "create_folders_tree", fail_create_folders_tree)
    failed = client.post(
        "/api/plugins/course/import",
        data={"libraryId": lib_id},
        files={"file": ("c.zip", z, "application/zip")},
    )
    assert failed.status_code == 500
    lib = client.get(f"/api/libraries/{lib_id}").json()
    matching = [f for f in lib["folders"] if f.get("packageId") == "demo-course"]
    assert [f["id"] for f in matching] == [old_cid]


def test_failed_asset_write_rolls_back_new_course(monkeypatch):
    """资产落盘失败时不应留下半成品，旧版本仍可用。"""
    z = make_zip(sample_manifest(), {"interactives/demo.html": b"v1"})
    first = client.post("/api/plugins/course/import", files={"file": ("c.zip", z, "application/zip")})
    assert first.status_code == 200
    lib_id = first.json()["libraryId"]
    old_cid = first.json()["imported"][0]["collectionId"]

    original = Path.write_bytes

    def fail_asset_write(path: Path, content: bytes):
        if "assets" in path.parts:
            raise OSError("simulated asset disk failure")
        return original(path, content)

    monkeypatch.setattr(Path, "write_bytes", fail_asset_write)
    failed = client.post(
        "/api/plugins/course/import",
        data={"libraryId": lib_id},
        files={"file": ("c.zip", z, "application/zip")},
    )
    assert failed.status_code == 500

    lib = client.get(f"/api/libraries/{lib_id}").json()
    matching = [f for f in lib["folders"] if f.get("packageId") == "demo-course"]
    assert [f["id"] for f in matching] == [old_cid]


def test_import_invalid_zip():
    r = client.post("/api/plugins/course/import",
                    files={"file": ("bad.zip", b"not a zip", "application/zip")})
    assert r.status_code == 400


def test_markdown_import():
    md = """# 我的第一份笔记
这是开头正文。

## 知识点一
这里是知识点一的**内容**。

## 知识点二
- 列表项1
- 列表项2

### 子标题也算小节
子内容。
"""
    r = client.post(
        "/api/plugins/notes/import",
        files={"file": ("note.md", md.encode("utf-8"), "text/markdown")},
    )
    assert r.status_code == 200, r.text
    result = r.json()
    assert result["sectionCount"] == 4

    lib = client.get(f"/api/libraries/{result['libraryId']}").json()
    assert lib["name"] == "笔记库"
    col = lib["folders"][0]
    assert col["kind"] == "note"
    doc = col["documents"][0]
    assert doc["name"] == "我的第一份笔记"
    assert doc["docType"] == "note"
    names = [s["name"] for s in doc["sections"]]
    assert names == ["概述", "知识点一", "知识点二", "子标题也算小节"]
    # 概述小节保留开头正文
    first_block = doc["sections"][0]["blocks"][0]
    assert first_block["type"] == "markdown"
    assert "这是开头正文" in first_block["content"]
    # 知识点一小节块内容
    sec_block = doc["sections"][1]["blocks"][0]
    assert "知识点一的" in sec_block["content"]


def test_export_course_zip():
    z = make_zip(sample_manifest(), {"interactives/demo.html": b"<h1>demo</h1>"})
    r = client.post("/api/plugins/course/import", files={"file": ("c.zip", z, "application/zip")})
    cid = r.json()["imported"][0]["collectionId"]

    r2 = client.get(f"/api/plugins/course/{cid}/export")
    assert r2.status_code == 200
    assert r2.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(r2.content)) as zf:
        names = zf.namelist()
        assert "manifest.json" in names
        assert "interactives/demo.html" in names
        manifest = json.loads(zf.read("manifest.json"))
        assert manifest["id"] == "demo-course"
        assert manifest["folders"][0]["documents"][0]["sections"][0]["blocks"][0]["type"] == "markdown"


def test_import_rollback_on_malformed_block():
    """manifest 中某块缺 type（非法块）导致导入中途失败时，
    本次已创建的库/课程不应残留（半导入回滚）。
    validate 前置拦截应返回 400，且不产生任何残留。"""
    bad = sample_manifest()
    bad["collections"].append({
        "name": "半成品课程",
        "kind": "course",
        "documents": [{
            "name": "第X章",
            "docType": "study",
            "sections": [{
                "name": "知识点",
                "blocks": [{"content": "缺 type 的块"}],  # 无 type -> validate 拦截
            }],
        }],
    })
    z = make_zip(bad)
    before = len(client.get("/api/libraries").json())
    r = client.post(
        "/api/plugins/course/import",
        files={"file": ("bad.zip", z, "application/zip")},
    )
    assert r.status_code == 400, f"畸形包应返回 400 而非 {r.status_code}: {r.text}"
    libs = client.get("/api/libraries").json()
    assert len(libs) == before, "导入失败后不应残留新建库/课程"
    names = [l["name"] for l in libs]
    assert "专业库" not in names, "导入失败后不应残留半导入库"


def test_import_preserves_reference_source_metadata():
    manifest = sample_manifest()
    block = manifest["collections"][0]["documents"][0]["sections"][0]["blocks"][1]
    block["sourceKind"] = "reference-bank"
    block["sourceId"] = "C0L1Q1"
    package = make_zip(manifest, {"interactives/demo.html": b"<h1>demo</h1>"})
    response = client.post(
        "/api/plugins/course/import",
        files={"file": ("course.zip", package, "application/zip")},
    )
    assert response.status_code == 200, response.text
    library = client.get(f"/api/libraries/{response.json()['libraryId']}").json()
    imported = library["folders"][0]["documents"][0]["sections"][0]["blocks"][1]
    assert imported["sourceKind"] == "reference-bank"
    assert imported["sourceId"] == "C0L1Q1"


def test_large_import_uses_single_library_write(monkeypatch):
    """批量导入应在内存构建整棵课程树，只落盘一次，避免逐块 O(n²) 写放大。"""
    manifest = sample_manifest()
    docs = manifest["collections"][0]["documents"]
    docs[0]["sections"] = [
        {
            "name": f"知识点{i}",
            "blocks": [
                {"type": "markdown", "content": f"# 块{i}-{j}\n" + ("x" * 120)}
                for j in range(10)
            ],
        }
        for i in range(6)
    ]
    manifest["collections"][0]["documents"] = docs * 2
    for i, doc in enumerate(manifest["collections"][0]["documents"]):
        doc["name"] = f"第{i+1}章"
    package = make_zip(manifest, {"interactives/demo.html": b"<h1>demo</h1>"})

    store = app.state.store
    writes = {"count": 0}
    original_save = store._save_lib

    def counted_save(lib):
        writes["count"] += 1
        original_save(lib)

    monkeypatch.setattr(store, "_save_lib", counted_save)
    response = client.post(
        "/api/plugins/course/import",
        files={"file": ("large.zip", package, "application/zip")},
    )
    assert response.status_code == 200, response.text
    assert writes["count"] <= 2, f"expected one batch write, got {writes['count']}"

    library = client.get(f"/api/libraries/{response.json()['libraryId']}").json()
    imported_blocks = sum(
        len(section["blocks"])
        for doc in library["folders"][0]["documents"]
        for section in doc["sections"]
    )
    assert imported_blocks == 120


def test_reimport_removes_orphaned_old_asset_directory():
    first_zip = make_zip(sample_manifest(), {"interactives/demo.html": b"<h1>old</h1>"})
    first = client.post("/api/plugins/course/import", files={"file": ("c.zip", first_zip, "application/zip")})
    assert first.status_code == 200
    old_cid = first.json()["imported"][0]["collectionId"]
    old_dir = app.state.importer.assets_dir / old_cid
    assert (old_dir / "interactives" / "demo.html").read_bytes() == b"<h1>old</h1>"

    second_zip = make_zip(sample_manifest(), {"interactives/demo.html": b"<h1>new</h1>"})
    second = client.post(
        "/api/plugins/course/import",
        data={"libraryId": first.json()["libraryId"]},
        files={"file": ("c.zip", second_zip, "application/zip")},
    )
    assert second.status_code == 200
    new_cid = second.json()["imported"][0]["collectionId"]
    assert new_cid != old_cid
    assert not old_dir.exists(), "成功替换后旧集合资产目录应被回收"
    assert (app.state.importer.assets_dir / new_cid / "interactives" / "demo.html").read_bytes() == b"<h1>new</h1>"


def test_zip_bomb_total_uncompressed_limit_is_enforced(monkeypatch):
    import app.services.importer as importer_module

    monkeypatch.setattr(importer_module, "MAX_UNCOMPRESSED_TOTAL_BYTES", 2048)
    manifest = sample_manifest()
    package = make_zip(manifest, {"interactives/bomb.bin": b"x" * 4096})
    with __import__("pytest").raises(ValueError, match="解压总大小超过上限"):
        app.state.importer.import_zip_bytes(package)
