"""站点访问鉴权路由（session + 访问口令）。

供 Nginx ``auth_request`` 网关使用的标准四件套：
- ``GET  /api/auth/state``   前端启动时探测：是否需要登录、当前是否已登录（永远 200）
- ``POST /api/auth/login``   口令换会话 Cookie
- ``POST /api/auth/logout``  清除本地会话 Cookie
- ``GET  /api/auth/verify``  **网关专用**：200 + ``X-Auth-Device``，未授权 401 且响应体为空

未设置 ``METAPILOT_SITE_PASSWORD`` 时全部放行（authRequired=false），
本地开发与桌面打包无需任何改动。
"""
from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from ..services.site_auth import SESSION_TTL, AuthManager

router = APIRouter(prefix="/api/auth", tags=["auth"])

COOKIE_NAME = "mp_session"
# 与前端同源部署，SameSite=Lax 足以防 CSRF 读取；同时不阻断课程包内的跨站链接跳转
COOKIE_SAMESITE = "lax"
# 会话未鉴权时统一响应（不区分「没 Cookie / Cookie 过期 / 签名错」，避免探测）
UNAUTHORIZED_DETAIL = "需要登录"


class LoginIn(BaseModel):
    password: str = Field(default="", max_length=1024)


def get_auth(request: Request) -> AuthManager:
    return request.app.state.auth


def _client_ip(request: Request) -> str:
    """取真实客户端 IP：优先 X-Forwarded-For 首段（Nginx 反代后唯一可用的来源标识）。"""
    xff = request.headers.get("x-forwarded-for", "")
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def _set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        COOKIE_NAME,
        token,
        max_age=SESSION_TTL,
        path="/",
        httponly=True,      # JS 读不到会话，XSS 也偷不走
        secure=True,        # 仅 HTTPS 下发（Nginx 终止 TLS）
        samesite=COOKIE_SAMESITE,
    )


def _clear_session_cookie(response: Response) -> None:
    response.delete_cookie(
        COOKIE_NAME,
        path="/",
        httponly=True,
        secure=True,
        samesite=COOKIE_SAMESITE,
    )


def current_session(request: Request) -> dict:
    """解析当前请求的会话 payload；未启用鉴权或会话无效时返回空 dict。"""
    manager: AuthManager = request.app.state.auth
    if not manager.auth_required:
        return {}
    payload = manager.verify_token(request.cookies.get(COOKIE_NAME, ""))
    return payload or {}


def require_auth(request: Request) -> dict:
    """内容接口的鉴权依赖：未授权一律 401（不 403、不重定向、不返回 HTML，前端统一 fetch 处理）。"""
    manager: AuthManager = request.app.state.auth
    if not manager.auth_required:
        return {}
    payload = current_session(request)
    if not payload:
        raise HTTPException(status_code=401, detail=UNAUTHORIZED_DETAIL)
    return payload


@router.get("/state")
def auth_state(request: Request, auth: AuthManager = Depends(get_auth)):
    """鉴权状态探测：永远 200，且只暴露布尔态与设备 id，不泄露任何敏感信息。"""
    if not auth.auth_required:
        return {"authRequired": False, "authenticated": True, "deviceId": None}
    payload = current_session(request)
    return {
        "authRequired": True,
        "authenticated": bool(payload),
        "deviceId": payload.get("did") if payload else None,
    }


@router.post("/login")
def login(body: LoginIn, request: Request, response: Response, auth: AuthManager = Depends(get_auth)):
    """口令换会话。

    口令明文不写日志、不进异常、不进响应体；失败只记录来源 IP 与累计失败次数。
    """
    if not auth.auth_required:
        # 未启用鉴权时前端按 state.authRequired=false 根本不会走到这里；
        # 如实告知，避免悄悄签发一个毫无意义的会话。
        raise HTTPException(status_code=400, detail="未启用访问密码（METAPILOT_SITE_PASSWORD 未设置）")

    ip = _client_ip(request)
    remaining = auth.limiter.lock_remaining(ip)
    if remaining > 0:
        print(f"[auth] 登录被限流: ip={ip} 剩余锁定 {remaining}s")
        raise HTTPException(
            status_code=429,
            detail="登录尝试过于频繁，请稍后再试",
            headers={"Retry-After": str(remaining)},
        )

    if not auth.check_password(body.password):
        auth.limiter.record_failure(ip)
        print(f"[auth] 登录失败: ip={ip}")
        # 口令错误一律 401：达到阈值的那一次也返回 401（而非提前暴露「你被锁了」），
        # 锁定对**后续**请求生效 —— 既守住「失败恒为 401」的接口契约，也避免泄露锁定状态。
        raise HTTPException(status_code=401, detail="访问密码不正确")

    # 同一设备复用已有设备 id（Cookie 里本就带着），保证 30 天内换发 token 后设备身份不漂移
    payload = current_session(request)
    device_id = payload.get("did") if payload else auth.new_device_id()
    token, expires_at = auth.issue_token(device_id)
    auth.limiter.reset(ip)
    print(f"[auth] 登录成功: ip={ip} device={device_id[:8]}…")
    _set_session_cookie(response, token)
    return {
        "ok": True,
        "expiresAt": datetime.fromtimestamp(expires_at, timezone.utc).isoformat(),
    }


@router.post("/logout")
def logout(response: Response):
    """登出：下发同名过期 Cookie 清除本地会话（服务端无状态，无需额外清理）。"""
    _clear_session_cookie(response)
    return {"ok": True}


@router.get("/verify")
def verify(request: Request, auth: AuthManager = Depends(get_auth)):
    """**Nginx auth_request 专用**。

    契约极其严格：成功 200（带 X-Auth-Device 供网关联动），失败 401 且**响应体为空**。
    网关只要状态码；任何 JSON 错误详情都会泄漏进 Nginx 错误页，日志也会被刷屏。
    """
    if not auth.auth_required:
        # 未启用鉴权：网关需要拿到 200 才能放行（auth_request 遇 401 会触发登录跳转）
        return Response(status_code=200, headers={"X-Auth-Device": "local"})
    payload = current_session(request)
    if not payload:
        # 空体 401：无 detail、无 JSON，前端/网关都拿不到多余信息
        return Response(status_code=401)
    return Response(status_code=200, headers={"X-Auth-Device": payload["did"]})


@router.get("/session")
def session_info(request: Request, auth: AuthManager = Depends(get_auth)):
    """当前会话信息（不含任何口令材料）：{authRequired, authenticated, deviceId, expiresAt}。"""
    payload = current_session(request)
    exp = payload.get("exp") if payload else None
    return JSONResponse(
        {
            "authRequired": auth.auth_required,
            "authenticated": bool(payload),
            "deviceId": payload.get("did") if payload else None,
            "expiresAt": datetime.fromtimestamp(exp, timezone.utc).isoformat() if exp else None,
        }
    )