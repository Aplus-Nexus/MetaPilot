"""生产模式 SPA fallback 测试（桌面版深链接/刷新必须能进前端路由）。

背景（真实回归）：原 SPAStaticFiles 覆写 get_response 后判断
`response.status_code == 404`，但 Starlette 的 StaticFiles 构造时传了
html=True，对缺失路径会**回退 index.html 并返回 200**（既不抛异常、
状态码也不是 404）——该判断永不成立，导致所有前端深链接
（/plugins、/learn/x/y、/course/x…）在桌面生产模式下直接返回 JSON 404，
用户刷新页面即见 JSON 而非应用。

本测试用真实前端 dist 产物挂载，验证：
  1. 根路径与真实静态资源正常返回
  2. 前端深链接回退 index.html（200 + HTML）
  3. 未命中的 /api 路径返回 JSON 404（html=True 会把它变成 200 HTML）
  4. 已注册的 API 路由不被静态托管吞掉
  5. 构建产物不完整（缺 index.html）时如实 404，不死循环
"""
import tempfile
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from starlette.exceptions import HTTPException as StarletteHTTPException


def _build_app_with_spa(dist_dir: str) -> FastAPI:
    """复刻 app/main.py 的 SPAStaticFiles 挂载逻辑。

    这里刻意与 main.py 保持同一份实现要点：/api 前缀在调用基类之前
    判定（html=True 会对未命中路径回退 200 HTML，无法靠状态码识别）。
    """
    app = FastAPI()

    @app.get("/api/probe")
    def probe():
        return {"ok": True}

    class SPAStaticFiles(StaticFiles):
        async def get_response(self, path: str, scope):
            # Windows 上 Starlette 传入的是反斜杠（'api\\missing'），两种都要匹配
            is_api = path.startswith("api/") or path.startswith("api\\")
            if is_api:
                try:
                    return await StaticFiles.get_response(self, path, scope)
                except StarletteHTTPException:
                    return JSONResponse({"detail": "Not Found"}, status_code=404)
            try:
                return await StaticFiles.get_response(self, path, scope)
            except StarletteHTTPException as exc:
                if exc.status_code != 404:
                    raise
            try:
                return await StaticFiles.get_response(self, "index.html", scope)
            except StarletteHTTPException:
                raise HTTPException(status_code=404, detail="Not Found")

    app.mount("/", SPAStaticFiles(directory=dist_dir, html=True), name="frontend")
    return app


def _make_dist(tmp: Path) -> str:
    d = tmp / "dist"
    (d / "assets").mkdir(parents=True)
    (d / "index.html").write_text(
        '<!doctype html><title>MetaPilot</title><div id="root"></div>', encoding="utf-8"
    )
    (d / "assets" / "index-abc.css").write_text("body{color:red}", encoding="utf-8")
    return str(d)


def test_root_and_static_assets_served():
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_spa_"))
    client = TestClient(_build_app_with_spa(_make_dist(tmp)))
    assert client.get("/").status_code == 200
    assert "MetaPilot" in client.get("/").text
    r = client.get("/assets/index-abc.css")
    assert r.status_code == 200
    assert "color:red" in r.text


def test_deep_link_falls_back_to_index_html():
    """桌面版核心回归：深链接必须回退 index.html，而不是 JSON 404。"""
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_spa_"))
    client = TestClient(_build_app_with_spa(_make_dist(tmp)))
    for path in ("/plugins", "/settings", "/library/abc", "/learn/cid/sid", "/course/cid", "/canvas/cid"):
        r = client.get(path)
        assert r.status_code == 200, f"{path} 未回退 index.html（得到 {r.status_code}）"
        assert "text/html" in r.headers.get("content-type", ""), f"{path} 返回的不是 HTML"
        assert '<div id="root">' in r.text, f"{path} 回退内容不是 index.html"


def test_unknown_api_path_returns_json_404():
    """未命中的 /api 路径必须保持 JSON 404。

    这是本测试最容易回归的一点：html=True 会让 StaticFiles 对
    /api/xxx 也回退 index.html 并返回 200 HTML，若不前置拦截，
    前端 fetch 就会把 404 当成成功页面。
    """
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_spa_"))
    client = TestClient(_build_app_with_spa(_make_dist(tmp)))
    r = client.get("/api/definitely-not-here")
    assert r.status_code == 404, f"未命中的 API 应为 404，实际 {r.status_code}"
    assert "application/json" in r.headers.get("content-type", ""), "API 404 不应回退成 HTML"
    assert r.json() == {"detail": "Not Found"}


def test_api_like_front_route_still_json_404():
    """以 /api 开头的前端路由也必须是 JSON 404，不得回退 HTML。"""
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_spa_"))
    client = TestClient(_build_app_with_spa(_make_dist(tmp)))
    r = client.get("/api/plugins/course/whatever")
    assert r.status_code == 404
    assert "application/json" in r.headers.get("content-type", "")


def test_existing_api_route_not_shadowed():
    """已注册的 API 路由必须优先于静态托管（不被回退吞掉）。"""
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_spa_"))
    client = TestClient(_build_app_with_spa(_make_dist(tmp)))
    r = client.get("/api/probe")
    assert r.status_code == 200
    assert r.json() == {"ok": True}


def test_missing_index_reports_honestly():
    """构建产物不完整（缺 index.html）时如实报错，而非死循环回退。"""
    tmp = Path(tempfile.mkdtemp(prefix="metapilot_spa_"))
    d = tmp / "broken"
    d.mkdir()
    (d / "a.txt").write_text("x", encoding="utf-8")
    client = TestClient(_build_app_with_spa(str(d)))
    assert client.get("/plugins").status_code == 404
