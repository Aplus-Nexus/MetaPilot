"""index.json 损坏时从 .mpf 自动恢复，避免课程全部“消失”。"""
import json
import tempfile
from pathlib import Path

from app.main import app  # noqa: F401 - register core MPF types
from app.storage.store import LibraryStore


def test_corrupt_index_is_rebuilt_from_library_files():
    root = Path(tempfile.mkdtemp(prefix="metapilot_index_recovery_"))
    store = LibraryStore(root)
    first = store.create_library("库一")
    second = store.create_library("库二")
    store.create_folder(first["id"], {"name": "课程一", "kind": "course"})

    store.index_path.write_text("{broken json", encoding="utf-8")
    libraries = store.list_libraries()
    assert {item["id"] for item in libraries} == {first["id"], second["id"]}

    recovered = json.loads(store.index_path.read_text(encoding="utf-8"))
    assert len(recovered["libraries"]) == 2
