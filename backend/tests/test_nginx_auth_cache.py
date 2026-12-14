"""Nginx API 缓存必须在读取缓存之前完成鉴权。"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONF = ROOT / "deploy" / "nginx" / "mp.yunchengai.site.conf"


def _location_block(source: str, header: str) -> str:
    start = source.index(header)
    brace = source.index("{", start)
    depth = 0
    for index in range(brace, len(source)):
        if source[index] == "{":
            depth += 1
        elif source[index] == "}":
            depth -= 1
            if depth == 0:
                return source[brace:index + 1]
    raise AssertionError(f"unclosed block: {header}")


def test_api_cache_hit_still_requires_nginx_auth():
    source = CONF.read_text(encoding="utf-8")
    api = _location_block(source, "    location /api/ {")
    assert "auth_request /_mp_auth;" in api
    assert "error_page 401 = @mp_api_unauthorized;" in api
    assert "location @mp_api_unauthorized" in source
    assert "\"detail\"" in _location_block(source, "    location @mp_api_unauthorized {")


def test_asset_auth_failure_is_not_cached_as_immutable():
    source = CONF.read_text(encoding="utf-8")
    assets = _location_block(source, "    location /assets/ {")
    assert "add_header  Cache-Control $mp_asset_cache_control always;" in assets
    assert "default \"no-store\";" in source


def test_readiness_probe_is_anonymous_and_uncached():
    source = CONF.read_text(encoding="utf-8")
    ready = _location_block(source, "    location = /api/ready {")
    assert "auth_request" not in ready
    assert "proxy_cache off;" in ready
    assert "proxy_no_cache 1;" in ready
