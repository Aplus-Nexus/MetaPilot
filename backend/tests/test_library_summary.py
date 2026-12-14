"""库摘要 firstSectionId 测试（前端「阅读」直达 /learn 依赖该字段）。

背景：/learn/:cid/:sid 需要 sectionId，此前库列表摘要只下发
{id, name, kind}，导致 note/kb 文档类集合在库首页没有任何阅读入口，
用户只能先进 /edit 再手工点，或直接手敲 URL。
"""
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app
from app.plugins.base import manager
from app.storage.progress import ProgressStore
from app.storage.stats import StatsStore
from app.storage.store import LibraryStore, _first_section_id

client = TestClient(app)


def _reset():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_firstsec_"))
    manager.configure(tmp)
    app.state.store = LibraryStore(tmp)
    app.state.progress = ProgressStore(tmp)
    app.state.stats = StatsStore(tmp)


def setup_function():
    _reset()


def test_empty_collection_has_no_first_section():
    """空集合没有小节 → firstSectionId 为 null（前端不展示「阅读」入口）。"""
    lib = client.post("/api/libraries", json={"name": "库"}).json()
    col = client.post(f"/api/libraries/{lib['id']}/folders",
                      json={"name": "文档集", "kind": "note"}).json()
    assert _summary_of(lib["id"], col["id"])["firstSectionId"] is None


def _summary_of(lib_id, col_id):
    libs = client.get("/api/libraries").json()
    lib = next(x for x in libs if x["id"] == lib_id)
    return next(f for f in lib["folders"] if f["id"] == col_id)


def test_first_section_id_appears_after_adding_section():
    """新建文档→小节后，库摘要应下发首个小节 id，供前端拼 /learn 链接。"""
    lib = client.post("/api/libraries", json={"name": "库"}).json()
    col = client.post(f"/api/libraries/{lib['id']}/folders",
                      json={"name": "文档集", "kind": "note"}).json()
    doc = client.post(f"/api/folders/{col['id']}/documents",
                      json={"name": "文档1", "docType": "study"}).json()
    sec = client.post(f"/api/documents/{doc['id']}/sections",
                      json={"name": "小节1"}).json()

    assert _summary_of(lib["id"], col["id"])["firstSectionId"] == sec["id"]


def test_first_section_id_skips_documents_without_sections():
    """多个文档时取第一个有内容的小节（跳过没有小节的文档）。"""
    lib = client.post("/api/libraries", json={"name": "库"}).json()
    col = client.post(f"/api/libraries/{lib['id']}/folders",
                      json={"name": "文档集", "kind": "note"}).json()
    empty_doc = client.post(f"/api/folders/{col['id']}/documents",
                            json={"name": "空文档", "docType": "study"}).json()
    filled_doc = client.post(f"/api/folders/{col['id']}/documents",
                             json={"name": "有内容", "docType": "study"}).json()
    sec = client.post(f"/api/documents/{filled_doc['id']}/sections",
                      json={"name": "小节1"}).json()

    assert empty_doc["id"] != filled_doc["id"]
    assert _summary_of(lib["id"], col["id"])["firstSectionId"] == sec["id"]


def test_malformed_documents_do_not_break_library_list():
    """documents/sections 为非数组或元素非对象时按无小节处理，不得让库列表 500。

    与项目既有结构守卫风格一致（畸形 .mpf 不应拖垮整个库列表接口）。
    """
    assert _first_section_id({"documents": "not-a-list"}) is None
    assert _first_section_id({"documents": [{"sections": "bad"}]}) is None
    assert _first_section_id({"documents": ["bad-doc", {"sections": [{"no_id": 1}]}]}) is None
    assert _first_section_id({}) is None


def test_library_summary_reports_section_count_for_home_without_folder_n_plus_one():
    lib = client.post("/api/libraries", json={"name": "首页摘要"}).json()
    col = client.post(f"/api/libraries/{lib['id']}/folders", json={"name": "课程", "kind": "course"}).json()
    for doc_index in range(2):
        doc = client.post(f"/api/folders/{col['id']}/documents", json={"name": f"文档{doc_index}"}).json()
        for sec_index in range(doc_index + 1):
            client.post(f"/api/documents/{doc['id']}/sections", json={"name": f"小节{sec_index}"})
    assert _summary_of(lib["id"], col["id"])["sectionCount"] == 3
