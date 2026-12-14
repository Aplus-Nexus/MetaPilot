"""HTTP 中间件：站点鉴权 + 内容缓存（ETag / Cache-Control / Clear-Site-Data）。

两者都写成**纯 ASGI 中间件**而非 BaseHTTPMiddleware，原因有二：
1. 鉴权要在路由解析之前拦截（插件通过 ``app.include_router`` 自行注册路由，
   路由级依赖覆盖不到它们，插件注册后又无处补依赖）；
2. 缓存要在拿到**完整响应体**之后才能算出真实内容摘要，BaseHTTPMiddleware 的
   响应包装会吞掉 background task，且对流式响应不友好；直接接管 ASGI send 更可控。

缓存策略（部署侧 Nginx 只是补充，后端自己也要成立）：
- 内容读取型 GET：强 ETag + ``Cache-Control: no-cache``。浏览器每次都来校验，
  但命中就是 304 空响应，不重复下载正文 —— 这正是「不重新扒取一遍」。
- 课程包等静态内容（路径含 /assets/）：``public, max-age=604800, immutable``（7 天）。
- 写操作成功：``Clear-Site-Data: "cache"``。任何写都让已打开的设备立刻丢弃本地缓存，
  新加入的课程/页面立即可见，不必等 7 天。
"""
from __future__ import annotations

import hashlib
import json
from typing import Any, Callable, Optional

# 免鉴权路径：鉴权四件套自身 + 健康检查（网关与负载均衡探针需要匿名访问）
AUTH_EXEMPT_PREFIXES = ("/api/auth",)
AUTH_EXEMPT_PATHS = ("/api/health", "/api/ready")
# 免 ETag 路径：会话/状态类响应每次都可能不同（登录失败即失效），缓存它们没有意义
CACHE_EXEMPT_PREFIXES = ("/api/auth",)
CACHE_EXEMPT_PATHS = ("/api/health", "/api/ready")

# 非 JSON 响应（如插件 frontend.js / 课程包文件）只有体积小于该值才做 ETag，
# 超过则直接流式透传，避免为了算摘要把几十 MB 的课程包整个读进内存
MAX_ETAG_BODY = 4 * 1024 * 1024
SEVEN_DAYS = "public, max-age=604800, immutable"
NO_CACHE = "no-cache"


def _is_exempt(path: str, prefixes: tuple, exact: tuple) -> bool:
    if path in exact:
        return True
    for p in prefixes:
        if path == p or path.startswith(p + "/"):
            return True
    return False


def _header(headers: list, name: bytes) -> Optional[str]:
    for key, value in headers:
        if key.lower() == name:
            return value.decode("latin-1")
    return None


def _etag_matches(if_none_match: str, etag: str) -> bool:
    """RFC 7232 的 If-None-Match 匹配：支持逗号列表、`*` 与 `W/` 弱前缀。"""
    candidate = if_none_match.strip()
    if candidate == "*":
        return True
    for item in candidate.split(","):
        item = item.strip()
        if item.startswith("W/"):
            item = item[2:].strip()
        if item == etag:
            return True
    return False


def compute_etag(body: bytes) -> str:
    """强 ETag：响应体真实 sha256 的短前缀。内容变一个字节 → 摘要变 → 缓存立刻穿透。"""
    return '"' + hashlib.sha256(body).hexdigest()[:32] + '"'


class SiteAuthMiddleware:
    """站点访问鉴权：除 /api/auth/* 与 /api/health 外的全部 /api/** 一律要求有效会话。

    未设置 METAPILOT_SITE_PASSWORD（authRequired=false）时**完全放行**，
    这是本地开发与 Electron 桌面打包 100% 免鉴权的保证。
    静态前端资源（/、SPA 回退的 HTML/JS/CSS）不在此拦截范围 —— 由 Nginx 网关在到达后端前处理，
    后端只对 /api/** 做第二道校验，形成双保险。
    """

    def __init__(self, app: Any):
        self.app = app

    async def __call__(self, scope: dict, receive: Callable, send: Callable) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        method = scope.get("method", "GET")
        if (
            method == "OPTIONS"                      # CORS 预检不带 Cookie，拦了只会让浏览器报 CORS 错
            or not path.startswith("/api/")          # 非 API（静态资源/桌面 SPA）不在后端拦截范围
            or _is_exempt(path, AUTH_EXEMPT_PREFIXES, AUTH_EXEMPT_PATHS)
        ):
            await self.app(scope, receive, send)
            return

        auth = scope["app"].state.auth
        if not auth.auth_required:
            await self.app(scope, receive, send)
            return
        token = _cookie_value(scope.get("headers") or [], b"mp_session")
        if not token or not auth.verify_token(token):
            await _send_unauthorized(send)
            return
        await self.app(scope, receive, send)


def _cookie_value(headers: list, name: bytes) -> str:
    """从原始 Cookie 头里取值（ASGI 层面拿不到 Request 对象，只能自己解析）。"""
    raw = _header(headers, b"cookie")
    if not raw:
        return ""
    for part in raw.split(";"):
        key, _, value = part.strip().partition("=")
        if key.strip().lower() == name.decode("latin-1"):
            return value.strip().strip('"')
    return ""


async def _send_unauthorized(send: Callable) -> None:
    """未授权统一响应：401 + JSON ``detail``，前端 fetch 可读，不重定向、不返回 HTML。"""
    body = json.dumps({"detail": "需要登录"}, ensure_ascii=False).encode("utf-8")
    headers = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(body)).encode("latin-1")),
    ]
    await send({"type": "http.response.start", "status": 401, "headers": headers})
    await send({"type": "http.response.body", "body": body, "more_body": False})


class ContentCacheMiddleware:
    """内容缓存：强 ETag + 条件请求（304 空体）、静态资源 7 天 immutable、写后清缓存。"""

    def __init__(self, app: Any):
        self.app = app

    async def __call__(self, scope: dict, receive: Callable, send: Callable) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = scope.get("method", "GET")
        is_api_get = method == "GET" and path.startswith("/api/")
        # 需要算摘要并缓冲响应体的场景：内容读取型 GET，且不在豁免名单
        want_etag = is_api_get and not _is_exempt(path, CACHE_EXEMPT_PREFIXES, CACHE_EXEMPT_PATHS)
        is_write = method in ("POST", "PUT", "PATCH", "DELETE")
        # 课程包等静态内容：路径含 /assets/ 段（实际路由形如 /api/plugins/course/assets/{cid}/{file}）
        is_asset = "/assets/" in path or path.endswith("/assets")

        state = {"mode": "pending", "start": None, "chunks": [], "length": 0}
        if_none_match = _header(scope.get("headers") or [], b"if-none-match")

        async def send_wrapper(message: dict) -> None:
            mtype = message["type"]
            mode = state["mode"]

            if mode in ("passthrough", "done"):
                await send(message)
                if mtype == "http.response.body" and not message.get("more_body", False):
                    state["mode"] = "done"
                return

            if mtype == "http.response.start":
                headers = list(message.get("headers") or [])
                status = message["status"]
                if is_write and 200 <= status < 300:
                    # 写成功后清掉设备本地缓存：新内容（新课程/新页面）立即可见，无需等 7 天
                    headers.append((b"clear-site-data", b'"cache"'))
                if not is_api_get:
                    # HTML 入口不得被缓存，否则前端发版后用户长期停留在旧壳
                    content_type = _header(headers, b"content-type") or ""
                    if "text/html" in content_type and _header(headers, b"cache-control") is None:
                        headers.append((b"cache-control", NO_CACHE.encode()))
                    await send({"type": "http.response.start", "status": status, "headers": headers})
                    state["mode"] = "passthrough"
                    return
                if is_asset and _header(headers, b"cache-control") is None:
                    headers.append((b"cache-control", SEVEN_DAYS.encode()))
                if not want_etag:
                    # 鉴权/健康检查等豁免路径：不加 ETag，直接透传
                    await send({"type": "http.response.start", "status": status, "headers": headers})
                    state["mode"] = "passthrough"
                    return
                content_type = _header(headers, b"content-type") or ""
                raw_len = _header(headers, b"content-length")
                size = int(raw_len) if raw_len and raw_len.isdigit() else None
                # 错误响应不缓存；超大/未知长度的非 JSON 响应直接流式透传，避免整文件进内存
                too_big = size is not None and size > MAX_ETAG_BODY
                if status >= 300 or too_big or (size is None and "json" not in content_type):
                    await send({"type": "http.response.start", "status": status, "headers": headers})
                    state["mode"] = "passthrough"
                    return
                state["start"] = {"type": "http.response.start", "status": status, "headers": headers}
                state["mode"] = "buffering"
                return

            if mtype == "http.response.body":
                chunk = message.get("body", b"") or b""
                state["chunks"].append(chunk)
                state["length"] += len(chunk)
                if message.get("more_body", False):
                    return
                await self._finish(send, state, if_none_match)
                state["mode"] = "done"
                return

            await send(message)

        await self.app(scope, receive, send_wrapper)

        # 应用抛异常未产生任何响应时（如 500 前置中断），补一个最小响应避免连接悬挂
        if state["mode"] == "pending":
            await send({"type": "http.response.start", "status": 500, "headers": []})
            await send({"type": "http.response.body", "body": b"", "more_body": False})

    async def _finish(self, send: Callable, state: dict, if_none_match: Optional[str]) -> None:
        body = b"".join(state["chunks"])
        start = state["start"] or {"status": 200, "headers": []}
        headers = list(start.get("headers") or [])
        # no-cache = 每次都回来校验；配合 ETag 命中即 304 空体，正文不重复下载。
        # 已有 Cache-Control（如静态资源的 immutable 7 天）时不覆盖。
        if _header(headers, b"cache-control") is None:
            headers.append((b"cache-control", NO_CACHE.encode()))
        etag = compute_etag(body)
        headers.append((b"etag", etag.encode("latin-1")))
        if if_none_match and _etag_matches(if_none_match, etag):
            # 304：不得带响应体。content-length 也一并去掉，避免网关按旧长度报错
            headers = [
                (k, v) for k, v in headers
                if k.lower() not in (b"content-length", b"content-type", b"content-encoding")
            ]
            await send({"type": "http.response.start", "status": 304, "headers": headers})
            await send({"type": "http.response.body", "body": b"", "more_body": False})
            return
        await send({"type": "http.response.start", "status": start["status"], "headers": headers})
        await send({"type": "http.response.body", "body": body, "more_body": False})