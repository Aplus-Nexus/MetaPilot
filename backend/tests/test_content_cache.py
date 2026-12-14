"""内容缓存测试：强 ETag / 304 空体 / 7 天静态资源 / 写后 Clear-Site-Data / contentVersion。

核心主张（回归重点）：
1. 同一 URL 第二次带 If-None-Match 必须 304 且**响应体为空** —— 这才是「不重新扒取一遍」；
2. 内容一变 ETag 必变 —— 否则新加入的课程/页面会被缓存挡住，7 天内不可见；
3. 列表接口与详情接口各自独立计算 ETag —— 不能给所有响应塞同一个常量；
4. 写操作成功即下发 Clear-Site-Data，让已打开的设备立刻丢弃本地缓存。
"""
import tempfile
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.testclient import TestClient

from app.http_middleware import ContentCacheMiddleware
from app.main import app
from app.storage.store import LibraryStore

client = TestClient(app)


def _reset():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_cache_"))
    app.state.store = LibraryStore(tmp)
    return tmp


def setup_function():
    _reset()


# ---------------- ETag / 条件请求 ----------------

def test_content_get_has_strong_etag_and_no_cache():
    r = client.get("/api/libraries")
    assert r.status_code == 200
    etag = r.headers["etag"]
    assert etag.startswith('"') and etag.endswith('"'), "必须是带引号的强 ETag"
    assert "W/" not in etag
    assert r.headers["cache-control"] == "no-cache"


def test_if_none_match_returns_304_with_empty_body():
    first = client.get("/api/libraries")
    etag = first.headers["etag"]

    second = client.get("/api/libraries", headers={"If-None-Match": etag})
    assert second.status_code == 304
    assert second.content == b"", "304 必须无响应体"
    assert second.headers["etag"] == etag
    assert second.headers["cache-control"] == "no-cache"
    # 304 不应再带长度/类型，避免网关按旧长度报错
    assert "content-length" not in {k.lower() for k in second.headers}
    assert "content-type" not in {k.lower() for k in second.headers}


def test_etag_changes_when_content_changes():
    """新加入的课程/页面必须立刻穿透缓存（否则要等 7 天才可见）。"""
    before = client.get("/api/libraries").headers["etag"]

    lib = client.post("/api/libraries", json={"name": "新课程库"}).json()
    after = client.get("/api/libraries").headers["etag"]
    assert after != before, "内容变化后 ETag 必须变化"

    # 旧 ETag 再次条件请求 → 不再命中，返回完整新正文
    stale = client.get("/api/libraries", headers={"If-None-Match": before})
    assert stale.status_code == 200
    assert len(stale.json()) == 1
    assert stale.json()[0]["id"] == lib["id"]

    # 内容再变（新建文件夹），ETag 继续变化
    client.post(f"/api/libraries/{lib['id']}/folders", json={"name": "第1讲", "kind": "course"})
    assert client.get("/api/libraries").headers["etag"] != after


def test_list_and_detail_etags_are_independent():
    """列表与详情是不同响应，不能共用常量 ETag。"""
    lib = client.post("/api/libraries", json={"name": "库"}).json()
    list_etag = client.get("/api/libraries").headers["etag"]
    detail_etag = client.get(f"/api/libraries/{lib['id']}").headers["etag"]
    assert list_etag != detail_etag
    # 两个 ETag 各自条件请求都命中
    assert client.get("/api/libraries", headers={"If-None-Match": list_etag}).status_code == 304
    assert client.get(f"/api/libraries/{lib['id']}",
                      headers={"If-None-Match": detail_etag}).status_code == 304
    # 交叉使用不命中
    assert client.get(f"/api/libraries/{lib['id']}",
                      headers={"If-None-Match": list_etag}).status_code == 200


def test_etag_is_stable_across_identical_requests():
    a = client.get("/api/libraries").headers["etag"]
    b = client.get("/api/libraries").headers["etag"]
    assert a == b


def test_if_none_match_supports_weak_and_list_forms():
    etag = client.get("/api/libraries").headers["etag"]
    assert client.get("/api/libraries", headers={"If-None-Match": f'W/{etag}'}).status_code == 304
    assert client.get("/api/libraries", headers={"If-None-Match": f'"other", {etag}'}).status_code == 304
    assert client.get("/api/libraries", headers={"If-None-Match": '"other"'}).status_code == 200


def test_detail_document_flow_uses_etag():
    """文档/小节级内容读取同样带 ETag（客户端打开一页不再重复下载正文）。"""
    lib = client.post("/api/libraries", json={"name": "库"}).json()
    folder = client.post(f"/api/libraries/{lib['id']}/folders",
                         json={"name": "课程", "kind": "course"}).json()
    doc = client.post(f"/api/folders/{folder['id']}/documents",
                      json={"name": "第1章", "docType": "study"}).json()
    r = client.get(f"/api/folders/{folder['id']}")
    assert r.status_code == 200
    assert r.headers.get("etag")
    assert client.get(f"/api/folders/{folder['id']}",
                      headers={"If-None-Match": r.headers["etag"]}).status_code == 304
    # 改文档后详情 ETag 必变
    before = client.get(f"/api/folders/{folder['id']}").headers["etag"]
    client.put(f"/api/documents/{doc['id']}", json={"name": "第1章 修订"})
    assert client.get(f"/api/folders/{folder['id']}").headers["etag"] != before


# ---------------- 写操作清缓存 ----------------

def test_successful_write_sends_clear_site_data():
    r = client.post("/api/libraries", json={"name": "新库"})
    assert r.status_code == 200
    assert r.headers.get("clear-site-data") == '"cache"'


def test_put_and_delete_also_clear_cache():
    lib = client.post("/api/libraries", json={"name": "库"}).json()
    assert client.put(f"/api/libraries/{lib['id']}", json={"name": "改名"}).headers.get("clear-site-data")
    assert client.delete(f"/api/libraries/{lib['id']}").headers.get("clear-site-data")


def test_failed_write_does_not_clear_cache():
    # 请求体不合法 → 422，未发生任何写入，不应让全网设备清缓存
    assert client.post("/api/libraries", json={}).status_code == 422
    # 目标不存在 → 404（delete_library 对不存在的库是幂等的，故用 PUT 触发失败路径）
    r = client.put("/api/libraries/does-not-exist", json={"name": "x"})
    assert r.status_code == 404
    assert "clear-site-data" not in {k.lower() for k in r.headers}


# ---------------- 静态资源与 HTML 入口 ----------------

def _asset_app(dist: Path) -> FastAPI:
    """最小复刻：静态内容资源 + HTML 入口 + JSON 内容接口。"""
    a = FastAPI()
    a.add_middleware(ContentCacheMiddleware)

    @a.get("/api/pkg/assets/{name}")
    def asset(name: str):
        return FileResponse(dist / name)

    @a.get("/api/thing")
    def thing():
        return {"v": 1}

    @a.post("/api/thing")
    def write_thing():
        return {"ok": True}

    @a.get("/index.html")
    def index():
        from fastapi.responses import HTMLResponse

        return HTMLResponse("<html>ok</html>")

    return a


def test_static_assets_get_seven_days_immutable():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_assets_"))
    (tmp / "interactive.html").write_text("<div>互动</div>", encoding="utf-8")
    c = TestClient(_asset_app(tmp))

    r = c.get("/api/pkg/assets/interactive.html")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "public, max-age=604800, immutable"
    # 小体积静态资源同样可以条件请求
    assert c.get("/api/pkg/assets/interactive.html",
                 headers={"If-None-Match": r.headers["etag"]}).status_code == 304


def test_html_entry_is_no_cache():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_assets_"))
    c = TestClient(_asset_app(tmp))
    r = c.get("/index.html")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-cache"


def test_oversized_response_is_not_buffered():
    """超大响应不为了算摘要而整文件进内存（直接流式透传，仍带 immutable）。

    FileResponse 自带基于文件 stat 的 ETag，与后端按响应体计算的 ETag 无关。
    """
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_big_"))
    big = tmp / "big.bin"
    big.write_bytes(b"x" * (5 * 1024 * 1024))
    c = TestClient(_asset_app(tmp))
    r = c.get("/api/pkg/assets/big.bin")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "public, max-age=604800, immutable"
    assert r.headers["content-length"] == str(5 * 1024 * 1024)


# ---------------- contentVersion ----------------

def test_health_reports_content_version():
    tmp = _reset()
    r = client.get("/api/health")
    assert r.status_code == 200
    v1 = r.json()["contentVersion"]
    assert isinstance(v1, str) and len(v1) >= 8

    # 内容未变 → 版本稳定（探针不会每次都变，部署侧才能判断「真的变了」）
    assert client.get("/api/health").json()["contentVersion"] == v1

    # 新增课程 → 版本必变
    client.post("/api/libraries", json={"name": "新课程"})
    v2 = client.get("/api/health").json()["contentVersion"]
    assert v2 != v1

    # 新增课程包资产 → 版本必变
    assets = tmp / "assets" / "courses" / "c1"
    assets.mkdir(parents=True, exist_ok=True)
    (assets / "interactive.html").write_text("<div>新互动</div>", encoding="utf-8")
    app.state.store.invalidate_content_version_cache()
    assert client.get("/api/health").json()["contentVersion"] != v2


def test_content_version_scan_is_cached_and_invalidated(monkeypatch):
    """健康探针高频调用时不得每次都全量扫描 assets；内容写入后必须失效。"""
    _reset()
    store = app.state.store
    scans = {"count": 0}

    def counted_compute():
        scans["count"] += 1
        return "version-" + str(scans["count"])

    monkeypatch.setattr(store, "_compute_content_version", counted_compute)
    versions = [store.content_version() for _ in range(25)]
    assert scans["count"] == 1
    assert len(set(versions)) == 1

    store.invalidate_content_version_cache()
    assert store.content_version() == "version-2"
    assert scans["count"] == 2


def test_ready_checks_real_storage_without_full_content_scan(monkeypatch):
    _reset()
    store = app.state.store
    monkeypatch.setattr(store, "content_version", lambda: (_ for _ in ()).throw(AssertionError("ready 不应扫描内容")))
    response = client.get("/api/ready")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["checks"]["dataDirWritable"] is True
    assert body["checks"]["librariesDirReadable"] is True


def test_auth_endpoints_are_not_cached():
    """/api/auth/* 与 /api/health 不参与 ETag 缓存（会话状态每次都可能变）。"""
    for path in ("/api/auth/state", "/api/health"):
        assert "etag" not in client.get(path).headers


# ---------------- 存储层缓存（ETag 不能把后端变慢） ----------------

def test_lib_file_cache_returns_isolated_copies():
    """缓存解析结果，但每次返回深拷贝：调用方的就地修改不得污染缓存。"""
    tmp = _reset()
    store = app.state.store
    lib = store.create_library("缓存测试库")
    store.create_folder(lib["id"], {"name": "课程A", "kind": "course"})

    first = store.get_library(lib["id"])
    assert len(first["folders"]) == 1
    first["folders"].append({"id": "ghost", "name": "未落盘的文件夹"})
    second = store.get_library(lib["id"])
    assert len(second["folders"]) == 1, "未落盘的改动泄漏进了缓存"


def test_lib_cache_invalidated_by_store_writes():
    tmp = _reset()
    store = app.state.store
    lib = store.create_library("库")
    assert store.get_library(lib["id"])["folders"] == []
    store.create_folder(lib["id"], {"name": "课程B", "kind": "course"})
    assert len(store.get_library(lib["id"])["folders"]) == 1
    folder_id = store.get_library(lib["id"])["folders"][0]["id"]
    store.delete_folder(folder_id)
    assert store.get_library(lib["id"])["folders"] == []


def test_lib_cache_detects_external_file_change():
    """绕过 store 直接改 .mpf（部署时换课程包）也必须立刻生效。"""
    tmp = _reset()
    store = app.state.store
    lib = store.create_library("库")
    before = store.get_library(lib["id"])["updatedAt"]

    path = tmp / "libraries" / f"{lib['id']}.mpf"
    text = path.read_text(encoding="utf-8")
    path.write_text(text.replace('"库"', '"改名后的库"'), encoding="utf-8")

    after = store.get_library(lib["id"])
    assert after["name"] == "改名后的库"
    assert after["updatedAt"] == before


def test_deleted_lib_file_is_removed_from_cache():
    tmp = _reset()
    store = app.state.store
    lib = store.create_library("库")
    store.get_library(lib["id"])          # 先让缓存里有它
    store.delete_library(lib["id"])
    try:
        store.get_library(lib["id"])
        raise AssertionError("库已删除，应抛 KeyError")
    except KeyError:
        pass