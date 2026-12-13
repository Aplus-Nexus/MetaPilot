"""部署内容自检必须正确处理交互页面的 hash 路由。"""
from __future__ import annotations

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SYNC_PATH = ROOT / "deploy" / "scripts" / "sync_content.py"
spec = importlib.util.spec_from_file_location("deploy_sync_content", SYNC_PATH)
assert spec and spec.loader
sync_content = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync_content)


def test_interactive_asset_resolution_strips_hash_fragment(tmp_path):
    class Importer:
        assets_dir = tmp_path / "assets" / "courses"

    collection_id = "cid-1"
    asset = Importer.assets_dir / collection_id / "interactives" / "exam_runner.html"
    asset.parent.mkdir(parents=True)
    asset.write_text("<!doctype html>", encoding="utf-8")

    assert sync_content.resolve_interactive_asset(Importer(), collection_id, "interactives/exam_runner.html#mock-01") == asset
    assert sync_content.resolve_interactive_asset(Importer(), collection_id, "interactives/exam_runner.html") == asset
