"""部署层高可用约束的静态回归测试。"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_nginx_native_unit_tracks_master_and_restarts():
    unit = (ROOT / "deploy" / "systemd" / "nginx.service").read_text(encoding="utf-8")
    assert "Type=forking" in unit
    assert "PIDFile=/www/server/nginx/logs/nginx.pid" in unit
    assert "Restart=always" in unit
    assert "RestartSec=5" in unit
    assert "ExecStartPre=/www/server/nginx/sbin/nginx -t" in unit


def test_provision_installs_native_nginx_unit_before_metapilot_unit():
    script = (ROOT / "deploy" / "scripts" / "provision-server.sh").read_text(encoding="utf-8")
    nginx_install = script.index('systemd/nginx.service" "/etc/systemd/system/nginx.service')
    metapilot_install = script.index('render_template "${DEPLOY_SRC}/systemd/metapilot.service"')
    assert nginx_install < metapilot_install
