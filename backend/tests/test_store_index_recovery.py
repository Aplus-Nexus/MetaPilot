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


def test_cross_library_move_never_deletes_source_before_target_is_durable(monkeypatch):
    root = Path(tempfile.mkdtemp(prefix="metapilot_move_atomic_"))
    store = LibraryStore(root)
    source = store.create_library("源库")
    target = store.create_library("目标库")
    folder = store.create_folder(source["id"], {"name": "要移动的课程", "kind": "course"})

    original_save = store._save_lib
    writes = {"count": 0}

    def fail_second_write(lib):
        writes["count"] += 1
        if writes["count"] == 2:
            raise OSError("simulated second disk failure")
        original_save(lib)

    monkeypatch.setattr(store, "_save_lib", fail_second_write)
    try:
        store.move_folder(folder["id"], target["id"])
    except OSError:
        pass
    else:
        raise AssertionError("预期的第二次写失败未发生")

    source_after = store.get_library(source["id"])
    assert any(f["id"] == folder["id"] for f in source_after["folders"]),         "目标库尚未确认落盘时不得删除源库中的集合"


def test_entity_locator_loads_only_owning_library(monkeypatch):
    root = Path(tempfile.mkdtemp(prefix="metapilot_entity_index_"))
    store = LibraryStore(root)
    libraries = [store.create_library(f"库{i}") for i in range(20)]
    target_folder = store.create_folder(libraries[-1]["id"], {"name": "目标课程", "kind": "course"})

    store.get_library(libraries[-1]["id"])
    calls = {"load": 0}
    original_load = store._load_lib

    def counted_load(lid):
        calls["load"] += 1
        return original_load(lid)

    monkeypatch.setattr(store, "_load_lib", counted_load)
    store.update_folder(target_folder["id"], {"name": "改名后的课程"})
    assert calls["load"] <= 2, f"应只读取所属库，实际读取 {calls['load']} 个库"
