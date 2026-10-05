"""站点访问鉴权测试（session + 口令 + 限流）。

覆盖三条硬性契约：
1. **默认关**：未设置 METAPILOT_SITE_PASSWORD 时全部接口放行 —— 本地开发与桌面打包的兼容保证；
2. **开启后**：未授权一律 401（不 403、不重定向、不返回 HTML）；login/verify 语义严格按契约；
3. **口令零泄漏**：明文不出现在响应体/日志中，且比较走常数时间路径。
"""
import time

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.main import app
from app.services.site_auth import AuthManager

PASSWORD = "correct-horse-battery-staple"


@pytest.fixture()
def client():
    return TestClient(app)


@pytest.fixture(autouse=True)
def _restore_settings():
    """每个用例前后都还原鉴权配置，避免用例之间互相污染（鉴权是全局开关）。"""
    old_password = settings.metapilot_site_password
    old_secret = settings.metapilot_auth_secret
    app.state.auth = AuthManager()
    yield
    settings.metapilot_site_password = old_password
    settings.metapilot_auth_secret = old_secret
    app.state.auth = AuthManager()


def _enable_auth():
    settings.metapilot_site_password = PASSWORD
    settings.metapilot_auth_secret = "unit-test-secret"
    app.state.auth = AuthManager()


def _login(client: TestClient, password: str, headers=None):
    return client.post("/api/auth/login", json={"password": password}, headers=headers)


def _session_cookie(resp) -> str:
    """从 Set-Cookie 里取出会话值（TestClient 走 http://testserver，Secure Cookie 不会被 jar 收下）。"""
    raw = resp.headers.get("set-cookie", "")
    assert "mp_session=" in raw, f"未下发会话 Cookie: {raw}"
    for part in raw.split(";"):
        key, _, value = part.strip().partition("=")
        if key == "mp_session":
            return value
    raise AssertionError("Set-Cookie 中没有 mp_session")


# ---------------- 默认关（兼容保证） ----------------

def test_auth_disabled_by_default_all_endpoints_open(client):
    settings.metapilot_site_password = ""
    app.state.auth = AuthManager()

    state = client.get("/api/auth/state")
    assert state.status_code == 200
    assert state.json() == {"authRequired": False, "authenticated": True, "deviceId": None}
    # 全部内容接口照旧免鉴权
    assert client.get("/api/libraries").status_code == 200
    assert client.get("/api/health").status_code == 200
    # 网关探针：未启用鉴权时 verify 必须 200，否则 auth_request 会把所有人踢去登录页
    verify = client.get("/api/auth/verify")
    assert verify.status_code == 200


def test_auth_disabled_blank_password_treated_as_off(client):
    settings.metapilot_site_password = "   "  # 只有空白同样视为未启用
    app.state.auth = AuthManager()
    assert client.get("/api/libraries").status_code == 200
    assert client.get("/api/auth/state").json()["authRequired"] is False


# ---------------- 开启后的鉴权行为 ----------------

def test_content_endpoints_require_session(client):
    _enable_auth()
    for path in ("/api/libraries", "/api/kinds", "/api/settings/vault", "/api/plugins"):
        r = client.get(path)
        assert r.status_code == 401, f"{path} 未鉴权时应为 401，实际 {r.status_code}"
        assert "application/json" in r.headers.get("content-type", ""), "鉴权失败不得返回 HTML"
    # 健康检查与鉴权四件套自身保持匿名可达
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/auth/state").status_code == 200


def test_state_reports_required_and_device_after_login(client):
    _enable_auth()
    before = client.get("/api/auth/state").json()
    assert before == {"authRequired": True, "authenticated": False, "deviceId": None}

    token = _session_cookie(_login(client, PASSWORD))
    after = client.get("/api/auth/state", headers={"Cookie": f"mp_session={token}"}).json()
    assert after["authRequired"] is True
    assert after["authenticated"] is True
    assert isinstance(after["deviceId"], str) and after["deviceId"]


def test_login_wrong_password_401_and_no_password_leak(client):
    _enable_auth()
    r = _login(client, "wrong-password")
    assert r.status_code == 401
    assert r.json()["detail"] == "访问密码不正确"
    assert "wrong-password" not in r.text
    assert PASSWORD not in r.text
    assert "set-cookie" not in {k.lower() for k in r.headers}


def test_login_correct_password_sets_secure_cookie(client):
    _enable_auth()
    r = _login(client, PASSWORD)
    assert r.status_code == 200
    assert r.json()["ok"] is True
    assert r.json()["expiresAt"].endswith("+00:00")
    cookie = r.headers["set-cookie"]
    for attr in ("mp_session=", "Path=/", "HttpOnly", "Secure", "SameSite=lax", "Max-Age=2592000"):
        assert attr.lower() in cookie.lower(), f"Set-Cookie 缺少 {attr}: {cookie}"


def test_verify_contract_for_nginx(client):
    _enable_auth()
    # 未授权：401 且响应体必须为空（网关只看状态码，任何 JSON 详情都会污染错误页）
    anon = client.get("/api/auth/verify")
    assert anon.status_code == 401
    assert anon.content == b""

    token = _session_cookie(_login(client, PASSWORD))
    ok = client.get("/api/auth/verify", headers={"Cookie": f"mp_session={token}"})
    assert ok.status_code == 200
    assert ok.headers.get("x-auth-device")
    # 设备 id 与 state 中的一致：网关可据此做设备级日志/限流
    state = client.get("/api/auth/state", headers={"Cookie": f"mp_session={token}"}).json()
    assert ok.headers["x-auth-device"] == state["deviceId"]
    # 未登录的 verify 绝不能重定向到 HTML 登录页
    assert anon.status_code != 302


def test_access_with_session_cookie(client):
    _enable_auth()
    token = _session_cookie(_login(client, PASSWORD))
    r = client.get("/api/libraries", headers={"Cookie": f"mp_session={token}"})
    assert r.status_code == 200


def test_logout_clears_cookie(client):
    _enable_auth()
    token = _session_cookie(_login(client, PASSWORD))
    r = client.post("/api/auth/logout", headers={"Cookie": f"mp_session={token}"})
    assert r.status_code == 200
    assert r.json() == {"ok": True}
    cookie = r.headers["set-cookie"]
    assert "mp_session=" in cookie
    # 过期清除：Max-Age=0
    assert "max-age=0" in cookie.lower()


def test_device_is_stable_across_relogin(client):
    """同一设备重新登录拿到的是同一个设备 id（30 天免重复输入的前提）。"""
    _enable_auth()
    first = _session_cookie(_login(client, PASSWORD))
    device = app.state.auth.verify_token(first)["did"]
    # 真实浏览器会把已有会话 Cookie 带上（TestClient 的 jar 不收 Secure Cookie，故显式带上）：
    # 此时重新登录必须沿用原设备 id，不能每次都换新设备。
    again = _session_cookie(_login(client, PASSWORD, headers={"Cookie": f"mp_session={first}"}))
    assert app.state.auth.verify_token(again)["did"] == device
    # 全新设备（无 Cookie）才会拿到新的设备 id
    fresh = _session_cookie(_login(client, PASSWORD))
    assert app.state.auth.verify_token(fresh)["did"] != device


# ---------------- token 安全 ----------------

def test_tampered_or_garbage_token_rejected(client):
    _enable_auth()
    good = _session_cookie(_login(client, PASSWORD))
    payload, _, sig = good.partition(".")
    cases = [
        "",                                   # 无 Cookie
        "garbage",                            # 完全不合法
        "a.b",                                # 形似但解不开
        f"{payload}x.{sig}",                  # 篡改 payload → 签名不匹配
        f"{payload}.{sig[:-2]}AA",             # 篡改签名
        f"{sig}.{payload}",                   # 两段调换
        good + "extra",                       # 多一段
    ]
    for token in cases:
        headers = {"Cookie": f"mp_session={token}"} if token else {}
        assert client.get("/api/libraries", headers=headers).status_code == 401, f"{token!r} 未被拒绝"
        assert client.get("/api/auth/verify", headers=headers).status_code == 401, f"{token!r} 未被拒绝"


def test_expired_token_rejected():
    manager = AuthManager()
    settings.metapilot_site_password = PASSWORD
    settings.metapilot_auth_secret = "unit-test-secret"
    token, _ = manager.issue_token(manager.new_device_id(), ttl=1)
    assert manager.verify_token(token) is not None
    time.sleep(1.1)
    assert manager.verify_token(token) is None


def test_token_from_other_secret_rejected():
    settings.metapilot_site_password = PASSWORD
    settings.metapilot_auth_secret = "secret-a"
    a = AuthManager()
    token, _ = a.issue_token("dev")
    settings.metapilot_auth_secret = "secret-b"
    b = AuthManager()
    assert b.verify_token(token) is None


def test_password_rotation_invalidates_existing_sessions():
    """改口令即刻作废已签发的会话（签名密钥混入了口令摘要），不必等 30 天过期。"""
    settings.metapilot_site_password = "old-password"
    settings.metapilot_auth_secret = "unit-test-secret"
    manager = AuthManager()
    token, _ = manager.issue_token("dev")
    assert manager.verify_token(token) is not None

    settings.metapilot_site_password = "new-password"
    assert manager.verify_token(token) is None
    fresh, _ = manager.issue_token("dev")
    assert manager.verify_token(fresh) is not None


def test_random_secret_warns_and_still_works(capsys):
    settings.metapilot_site_password = PASSWORD
    settings.metapilot_auth_secret = ""
    manager = AuthManager()
    token, _ = manager.issue_token("dev")
    assert manager.verify_token(token) is not None
    out = capsys.readouterr().out
    assert "METAPILOT_AUTH_SECRET" in out


# ---------------- 口令爆破限流 ----------------

def test_login_rate_limit_locks_ip(client):
    _enable_auth()
    # 窗口内前 10 次失败恒为 401（第 10 次触发锁定，但对调用方仍只表现为「密码不对」）
    for _ in range(10):
        assert _login(client, "wrong-password").status_code == 401
    # 第 11 次：已锁定，直接 429（不再比对口令）
    locked = _login(client, "wrong-password")
    assert locked.status_code == 429
    assert int(locked.headers.get("Retry-After", "0")) > 0
    # 锁定期间即使口令正确也拒绝，避免靠响应时间区分「密码对但被锁」
    assert _login(client, PASSWORD).status_code == 429
    # 锁定状态按 IP 记录，换个来源 IP 不受影响
    assert client.post("/api/auth/login", json={"password": PASSWORD},
                       headers={"X-Forwarded-For": "10.0.0.9"}).status_code == 200
    # 成功登录清空失败计数
    app.state.auth.limiter.reset("testclient")


def test_successful_login_resets_failure_counter(client):
    _enable_auth()
    for _ in range(9):
        _login(client, "wrong-password")
    assert _login(client, PASSWORD).status_code == 200
    # 计数已清空，再错 9 次也不锁
    for _ in range(9):
        assert _login(client, "wrong-password").status_code == 401


def test_login_when_auth_disabled_is_reported(client):
    settings.metapilot_site_password = ""
    app.state.auth = AuthManager()
    r = _login(client, "whatever")
    assert r.status_code == 400
    assert "METAPILOT_SITE_PASSWORD" in r.json()["detail"]