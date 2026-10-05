"""站点访问鉴权核心（口令 + 会话 token + 登录限流）。

设计要点（为什么这样做）：
1. **默认关**：口令来自 ``METAPILOT_SITE_PASSWORD``，未设置/为空即视为「未启用鉴权」，
   所有接口放行。本地开发（.env 里没有该键）与 Electron 桌面打包因此完全不受影响。
2. **无状态会话**：token = ``<payload_b64url>.<hmac_b64url>``，payload 含设备 id、签发与过期
   时间（秒级 Unix）。服务端不落库、不存 session，进程重启（只要密钥未变）会话依旧有效。
   密钥取 ``METAPILOT_AUTH_SECRET``；未设置时进程内随机生成并告警（重启后会话失效，属可接受的降级）。
3. **常数时间比较**：口令与签名一律走 ``hmac.compare_digest``，且先 sha256 摘要再比较，
   避免因长度不同提前返回造成时序侧信道。
4. **口令明文零泄漏**：口令只在内存中参与一次 sha256 摘要比较，不进日志、不进异常、不进响应体；
   登录失败日志只记录 remote_addr 与失败次数。
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import secrets
import threading
import time
import uuid
from typing import Any, Optional, Tuple

from ..config import settings

# 会话有效期 30 天（与 Cookie Max-Age 一致：同一设备 30 天内免重复输入口令）
SESSION_TTL = 30 * 24 * 3600
# 口令摘要用固定盐参与，纯粹为了让「长度不同也能常数时间比较」，不承载安全语义
_DIGEST_SALT = b"metapilot-site-auth"


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64d(s: str) -> bytes:
    pad = "=" * (-len(s) % 4)
    return base64.urlsafe_b64decode(s + pad)


def _digest(text: str) -> bytes:
    return hashlib.sha256(_DIGEST_SALT + text.encode("utf-8")).digest()


class LoginRateLimiter:
    """按 IP 的内存登录失败限流（防口令爆破）。

    单机单进程场景足够：Nginx 网关后端通常是单/少数 worker。
    规则：窗口内失败达到阈值 → 锁定一段时间；锁定期间直接拒绝（不再比对口令，
    否则攻击者仍能靠时间差区分「密码对但被锁」）。
    纯内存实现，无需新增依赖；进程重启即清零（攻击成本仍高于收益）。
    """

    def __init__(self, max_failures: int = 10, window_sec: int = 300, lock_sec: int = 900):
        self.max_failures = max_failures
        self.window_sec = window_sec
        self.lock_sec = lock_sec
        self._fails: dict[str, list[float]] = {}
        self._locked_until: dict[str, float] = {}
        self._lock = threading.Lock()

    def lock_remaining(self, ip: str) -> int:
        """剩余锁定秒数；0 表示未锁定。"""
        now = time.time()
        with self._lock:
            until = self._locked_until.get(ip, 0.0)
            if until <= now:
                self._locked_until.pop(ip, None)
                return 0
            return int(until - now)

    def record_failure(self, ip: str) -> int:
        """记录一次失败；达到阈值则锁定。返回剩余锁定秒数。"""
        now = time.time()
        with self._lock:
            bucket = [t for t in self._fails.get(ip, []) if now - t < self.window_sec]
            bucket.append(now)
            self._fails[ip] = bucket
            if len(bucket) >= self.max_failures:
                until = now + self.lock_sec
                self._locked_until[ip] = until
                # 锁定后清空失败桶：解锁时从 0 重新计数，否则一解锁立刻又被锁
                self._fails.pop(ip, None)
                return int(self.lock_sec)
            return 0

    def reset(self, ip: str) -> None:
        """登录成功即清空该 IP 的失败记录。"""
        with self._lock:
            self._fails.pop(ip, None)
            self._locked_until.pop(ip, None)


class AuthManager:
    """口令校验 + 会话签发/校验 + 限流。所有配置按需读取（便于运行时改 .env 后重启即生效）。"""

    def __init__(self) -> None:
        self.limiter = LoginRateLimiter()
        self._secret_cache: Optional[bytes] = None
        self._secret_lock = threading.Lock()

    # ---- 配置 ----
    @property
    def password(self) -> str:
        return (settings.metapilot_site_password or "").strip()

    @property
    def auth_required(self) -> bool:
        """是否启用鉴权：口令为空即关闭（本地开发 / 桌面打包的兼容保证）。"""
        return bool(self.password)

    def _secret(self) -> bytes:
        with self._secret_lock:
            configured = (settings.metapilot_auth_secret or "").strip()
            if configured:
                return configured.encode("utf-8")
            if self._secret_cache is None:
                self._secret_cache = secrets.token_bytes(32)
                print(
                    "[auth] 警告：未设置 METAPILOT_AUTH_SECRET，会话签名密钥已在内存中随机生成；"
                    "进程重启后所有已登录设备需重新输入口令。"
                )
            return self._secret_cache

    # ---- 口令 ----
    def check_password(self, submitted: str) -> bool:
        """常数时间比对口令；不记录/不回显输入值。"""
        if not self.auth_required:
            return False
        return hmac.compare_digest(_digest(submitted or ""), _digest(self.password))

    # ---- token ----
    def issue_token(self, device_id: str, ttl: int = SESSION_TTL) -> Tuple[str, int]:
        """签发会话 token，返回 (token, 过期时间 Unix 秒)。"""
        now = int(time.time())
        payload = {"did": device_id, "iat": now, "exp": now + ttl}
        raw = _b64e(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8"))
        return f"{raw}.{_b64e(self._sign(raw))}", payload["exp"]

    def _sign_key(self) -> bytes:
        """签名密钥 = METAPILOT_AUTH_SECRET ‖ 当前口令摘要前 16 字节。

        把口令摘要混进签名密钥：**改口令即刻作废全部已签发会话**。
        否则口令轮换后，旧的 30 天 token 在过期前仍能继续访问站点。
        """
        return self._secret() + _digest(self.password)[:16]

    def _sign(self, raw_payload: str) -> bytes:
        return hmac.new(self._sign_key(), raw_payload.encode("ascii"), hashlib.sha256).digest()

    def verify_token(self, token: str) -> Optional[dict]:
        """校验 token 并返回 payload；无效/过期/签名不符一律返回 None（不抛异常、不泄露原因）。"""
        if not token or token.count(".") != 1:
            return None
        raw, sig = token.split(".", 1)
        try:
            given = _b64d(sig)
        except (ValueError, binascii.Error):
            return None
        if not hmac.compare_digest(given, self._sign(raw)):
            return None
        try:
            payload: Any = json.loads(_b64d(raw).decode("utf-8"))
        except (ValueError, UnicodeDecodeError, binascii.Error):
            return None
        if not isinstance(payload, dict):
            return None
        did = payload.get("did")
        exp = payload.get("exp")
        if not isinstance(did, str) or not did or not isinstance(exp, int):
            return None
        if exp <= int(time.time()):
            return None
        return payload

    # ---- 设备 ----
    @staticmethod
    def new_device_id() -> str:
        return uuid.uuid4().hex