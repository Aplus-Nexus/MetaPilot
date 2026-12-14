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


def test_backup_covers_all_user_data_and_is_lock_consistent():
    script = (ROOT / "deploy" / "scripts" / "backup-data.sh").read_text(encoding="utf-8")
    for lock in (
        ".storage-write.lock",
        ".progress.json.lock",
        ".answers.json.lock",
        ".stats.json.lock",
        ".exam_attempts.json.lock",
        ".ai_usage.json.lock",
    ):
        assert lock in script
    assert "tar -C \"$DATA_DIR\"" in script
    assert "gzip -t" in script
    assert "sha256sum" in script
    assert "KEEP_DAILY" in script
    assert "KEEP_WEEKLY" in script


def test_backup_timer_is_daily_and_catch_up_missed_runs():
    timer = (ROOT / "deploy" / "systemd" / "metapilot-backup.timer").read_text(encoding="utf-8")
    assert "OnCalendar=*-*-* 03:30:00" in timer
    assert "Persistent=true" in timer


def test_deploy_prunes_old_rollback_directories_with_path_guard():
    script = (ROOT / "deploy" / "scripts" / "deploy.sh").read_text(encoding="utf-8")
    assert 'KEEP_ROLLBACK="${KEEP_ROLLBACK:-3}"' in script
    assert 'realpath "$ROLLBACK_ROOT"' in script
    assert '拒绝删除 rollback 根目录之外的路径' in script
    assert 'tail -n +"$((KEEP_ROLLBACK + 1))"' in script
