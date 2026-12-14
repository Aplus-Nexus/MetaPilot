"""本地存储层（库文件为 .mpf 格式）。

布局（data_dir）:
  index.json              库摘要列表
  libraries/{id}.mpf      每个库的完整内容树（.mpf doc 类型，兼容旧 .json 自动迁移）
  progress.json           学习进度（每课程独立）
  stats.json              学习时长会话
  assets/{cid}/           课程包资产（interactives 等）
  kb/                     知识库向量索引
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import shutil
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None

try:
    import msvcrt
except ImportError:  # pragma: no cover - POSIX
    msvcrt = None

from ..services import mpf as mpf_service


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def gen_id() -> str:
    return uuid.uuid4().hex[:12]


def _read_json(path: Path, default: Any):
    if not path.exists():
        return default
    try:
        with path.open("r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, UnicodeDecodeError, OSError, ValueError):
        # 文件内容畸形/不可读时兜底返回默认值，避免单文件损坏导致相关 API 全量 500
        return default


def _atomic_write_text(path: Path, text: str) -> None:
    """以唯一临时文件 + fsync + 原子替换写入文本。

    固定 ``.tmp`` 文件名会让并发写互相截断/争抢同一路径，甚至把一个 JSON 的尾部
    拼到另一个 JSON 后面。唯一临时文件确保每个写者拥有独立文件；fsync 保证
    替换前内容已落到磁盘，rename 保证读者只会看到完整旧版或完整新版。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
        text=True,
    )
    temp_path = Path(temp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        # Windows 上多个写者同时替换同一目标时，杀毒/索引服务偶发短暂持有句柄；
        # 唯一临时文件已消除内容争用，这里只对瞬时拒绝做有限重试。
        for attempt in range(20):
            try:
                os.replace(temp_path, path)
                break
            except PermissionError:
                if attempt == 19:
                    raise
                time.sleep(0.005)
        if os.name == "posix":
            # rename 本身的持久化需要同步父目录；个别网络文件系统不支持目录 fsync，
            # 失败时不能让一次已经成功的内容写入被误报为失败。
            try:
                dir_fd = os.open(path.parent, os.O_RDONLY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
            except OSError:
                pass
    except BaseException:
        try:
            temp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _write_json(path: Path, data: Any) -> None:
    _atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2))


# ---------------- 树内定位工具 ----------------

def _folders(lib: dict) -> list:
    """库内顶层文件夹列表（新键 folders；旧 .mpf/.json 的 collections 键读取兼容）。"""
    folders = lib.get("folders")
    if folders is None:
        folders = lib.get("collections", [])
    return folders


def _section_count(folder: dict) -> int:
    """集合内全部小节的轻量计数；结构异常时按可用部分计数，不抛错。"""
    docs = folder.get("documents")
    if not isinstance(docs, list):
        return 0
    total = 0
    for doc in docs:
        if not isinstance(doc, dict):
            continue
        sections = doc.get("sections")
        if isinstance(sections, list):
            total += sum(1 for sec in sections if isinstance(sec, dict))
    return total


def _first_section_id(folder: dict) -> Optional[str]:
    """集合内首个有内容的小节 id（库摘要用，供前端「阅读」直达 /learn）。

    结构守卫：documents/sections 非数组或元素非 dict 时按无小节处理，
    防止畸形 .mpf 让库列表接口整体 500（与项目既有结构守卫风格一致）。
    """
    docs = folder.get("documents")
    if not isinstance(docs, list):
        return None
    for doc in docs:
        if not isinstance(doc, dict):
            continue
        sections = doc.get("sections")
        if not isinstance(sections, list):
            continue
        for sec in sections:
            if isinstance(sec, dict) and sec.get("id"):
                return str(sec["id"])
    return None


def find_folder(lib: dict, fid: str) -> Optional[dict]:
    for f in _folders(lib):
        if f["id"] == fid:
            return f
    return None


def find_document(lib: dict, did: str) -> tuple[Optional[dict], Optional[dict]]:
    for f in _folders(lib):
        for d in f.get("documents", []):
            if d["id"] == did:
                return f, d
    return None, None


def find_section(lib: dict, sid: str) -> tuple[Optional[dict], Optional[dict], Optional[dict]]:
    for f in _folders(lib):
        for d in f.get("documents", []):
            for s in d.get("sections", []):
                if s["id"] == sid:
                    return f, d, s
    return None, None, None


def find_block(lib: dict, bid: str) -> tuple[Optional[dict], Optional[dict], Optional[dict], Optional[dict]]:
    for f in _folders(lib):
        for d in f.get("documents", []):
            for s in d.get("sections", []):
                for b in s.get("blocks", []):
                    if b["id"] == bid:
                        return f, d, s, b
    return None, None, None, None


# ---------------- 库存储 ----------------

class _StorageLock:
    """同一数据目录内跨线程、跨进程的写事务锁。

    仅靠 ``threading.Lock`` 无法覆盖多个 uvicorn worker、独立导入脚本与部署脚本；
    它们在各自进程内都以为自己是唯一写者，会读到同一旧版并互相覆盖。锁文件由
    操作系统在进程退出/崩溃时自动释放，不会像手写 lockfile 那样留下永久死锁。
    同一线程可重入，便于公开写方法调用其它同样加锁的方法。
    """

    def __init__(self, path: Path):
        self.path = path
        self._thread_lock = threading.RLock()
        self._local = threading.local()

    def __enter__(self):
        self._thread_lock.acquire()
        depth = getattr(self._local, "depth", 0)
        if depth == 0:
            # 部署/备份脚本与服务进程交接时，文件属主或目录状态可能短暂变化；
            # 对瞬时 PermissionError 做短重试，避免一次内容同步因锁文件竞争失败。
            handle = None
            for attempt in range(40):
                try:
                    handle = self.path.open("a+b")
                    break
                except PermissionError:
                    if attempt == 39:
                        raise
                    time.sleep(0.05)
            assert handle is not None
            try:
                if fcntl is not None:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
                elif msvcrt is not None:  # pragma: no cover - Windows
                    handle.seek(0, os.SEEK_END)
                    if handle.tell() == 0:
                        handle.write(b"0")
                        handle.flush()
                        os.fsync(handle.fileno())
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
                self._local.handle = handle
            except BaseException:
                handle.close()
                self._thread_lock.release()
                raise
        self._local.depth = depth + 1
        return self

    def __exit__(self, exc_type, exc, tb):
        depth = self._local.depth - 1
        self._local.depth = depth
        if depth == 0:
            handle = self._local.handle
            try:
                if fcntl is not None:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
                elif msvcrt is not None:  # pragma: no cover - Windows
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            finally:
                handle.close()
                del self._local.handle
        self._thread_lock.release()
        return False


# 其它 JSON 存储（进度/答案/考试/AI 用量）复用同一套跨进程锁语义。
StorageLock = _StorageLock


# 库文件解析缓存的条目上限（防止库多且大时内存无界增长）
MAX_CACHED_LIBS = 64
# 内容版本在进程内短暂缓存：匿名健康探针可能每秒调用多次，而 678 个资产逐个
# stat 只是为了得到同一个哈希。所有应用内写入都会主动失效；外部批量改动由部署
# 脚本重启进程，因此 30 秒 TTL 只影响极端的手工改文件场景。
CONTENT_VERSION_TTL_SEC = 30.0

BLOCK_FIELDS = (
    "content", "question", "options", "answer", "answers",
    "blanks", "reference", "explanation", "keywords",
    "sourceKind", "sourceId",
    "ai_graded", "title", "file", "height",
    # 限时答题模块（交互式学习插件 1.1.0）
    "timeLimitSec", "hiddenBefore", "autoSubmitOnTimeout", "retryable", "continuePrev",
    # 动态交互 HTML（mode=dynamic + 情景设定 + 多模态开关）
    "mode", "scenario", "multimodal",
    # AI 评判结果（保存于交互块，重做覆盖）
    "lastResult",
    # 整卷考试（exam）
    "instructions", "durationSec", "totalPoints", "allowImmediateReveal", "questions",
)


def make_block(data: dict) -> dict:
    block = {"id": gen_id(), "type": data["type"]}
    for key in BLOCK_FIELDS:
        if key in data and data[key] is not None:
            block[key] = data[key]
    return block




def _build_folder_tree(data: dict, package_id: str = "") -> dict:
    """构建单个顶层集合的完整内存树，不触碰存储。"""
    stamp = now_iso()
    folder = {
        "id": gen_id(),
        "name": data["name"],
        "kind": data.get("kind", "note"),
        "description": data.get("description", ""),
        "author": data.get("author", ""),
        "version": data.get("version", "1.0.0"),
        "formatVersion": data.get("formatVersion", 1),
        "packageId": data.get("packageId", package_id),
        "createdAt": stamp,
        "updatedAt": stamp,
        "documents": [],
        "folders": [],
        "canvas": {"nodes": [], "edges": []} if data.get("kind") == "canvas" else None,
    }
    for doc_data in data.get("documents", []):
        doc = {
            "id": gen_id(),
            "name": doc_data["name"],
            "docType": doc_data.get("docType", "study"),
            "folderId": doc_data.get("folderId", ""),
            "createdAt": stamp,
            "updatedAt": stamp,
            "sections": [],
        }
        for sec_data in doc_data.get("sections", []):
            sec = {
                "id": gen_id(),
                "name": sec_data["name"],
                "refDocId": sec_data.get("refDocId", ""),
                "createdAt": stamp,
                "updatedAt": stamp,
                "blocks": [make_block(block_data) for block_data in sec_data.get("blocks", [])],
            }
            doc["sections"].append(sec)
        folder["documents"].append(doc)
    return folder


class LibraryStore:
    def __init__(self, data_dir: str | Path):
        self.root = Path(data_dir)
        self.libs_dir = self.root / "libraries"
        self.index_path = self.root / "index.json"
        self.libs_dir.mkdir(parents=True, exist_ok=True)
        self.lock = _StorageLock(self.root / ".storage-write.lock")
        # 库文件解析缓存：lid -> (mtime_ns, size, 解析结果)
        # 为什么自己建缓存而不用 functools.lru_cache：解析 .mpf 的代价依赖磁盘上的**文件内容**，
        # 而 lru_cache 只按参数 key 缓存，既看不到文件变化（改了库却返回旧树），
        # 也没有任何办法在写入后主动失效。这里以 mtime_ns + size 作为有效性指纹，
        # 写入（_save_lib）会显式失效，指纹同时兜住外部直接改文件的情况。
        # 上限：库可能很大且数量不可控，按插入顺序淘汰最旧的，避免常驻内存无界增长。
        self._lib_cache: dict[str, tuple] = {}
        self._cache_lock = threading.Lock()
        self._content_version_cache: tuple[float, str] | None = None
        self._content_version_lock = threading.Lock()
        # 实体 id -> 所属库。避免每次单对象编辑都扫描并深拷贝所有库。
        self._entity_library: dict[tuple[str, str], str] = {}
        self._entity_lock = threading.RLock()
        if not self.index_path.exists():
            with self.lock:
                if not self.index_path.exists():
                    _write_json(self.index_path, {"libraries": []})

    def _invalidate_lib_cache(self, lid: str) -> None:
        """写入后立刻失效（不等下一次 mtime 比对，杜绝同粒度写入导致的陈旧命中）。"""
        with self._cache_lock:
            self._lib_cache.pop(lid, None)

    def clear_lib_cache(self) -> None:
        with self._cache_lock:
            self._lib_cache.clear()

    # ---- 内容版本（部署侧观察内容变化） ----

    def content_version(self) -> str:
        """返回内容版本；实际磁盘扫描结果按 TTL 缓存。"""
        now = time.monotonic()
        with self._content_version_lock:
            cached = self._content_version_cache
            if cached is not None and now - cached[0] < CONTENT_VERSION_TTL_SEC:
                return cached[1]
            version = self._compute_content_version()
            self._content_version_cache = (now, version)
            return version

    def invalidate_content_version_cache(self) -> None:
        """内容写入后主动失效；保证同一进程下一次读取立刻看到新版本。"""
        with self._content_version_lock:
            self._content_version_cache = None

    def storage_readiness(self) -> dict:
        """轻量就绪检查：只验证关键目录/索引，不遍历每个资产文件。"""
        checks = {
            "dataDirWritable": os.access(self.root, os.W_OK),
            "librariesDirReadable": os.access(self.libs_dir, os.R_OK | os.X_OK),
            "indexReadable": False,
            "libraryFiles": 0,
        }
        try:
            self._load_index()
            checks["indexReadable"] = True
            checks["libraryFiles"] = sum(1 for _ in self.libs_dir.glob("*.mpf"))
        except (OSError, ValueError):
            pass
        return checks

    def _compute_content_version(self) -> str:
        """index.json + libraries/*.mpf + assets/ 的稳定短哈希。

        只看 (相对路径, mtime_ns, size)：内容文件可能很大，逐字节读会拖慢探针；
        任何新增/删除/改动课程或资产都会改变其中一项，从而改变版本号。
        目录顺序显式排序，保证同一份内容在任何机器上都算出同一个值。
        """
        entries: list[tuple] = []
        index = self.index_path
        if index.exists():
            st = index.stat()
            entries.append(("index.json", st.st_mtime_ns, st.st_size))
        for lib_file in sorted(self.libs_dir.glob("*.mpf")):
            st = lib_file.stat()
            entries.append((f"libraries/{lib_file.name}", st.st_mtime_ns, st.st_size))
        assets_dir = self.root / "assets"
        if assets_dir.is_dir():
            for path in sorted(assets_dir.rglob("*")):
                if not path.is_file():
                    continue
                st = path.stat()
                rel = path.relative_to(self.root).as_posix()
                entries.append((rel, st.st_mtime_ns, st.st_size))
        digest = hashlib.sha256()
        for rel, mtime_ns, size in entries:
            digest.update(f"{rel}\0{mtime_ns}\0{size}\0".encode("utf-8"))
        return digest.hexdigest()[:12]

    # ---- 内部 ----
    def _load_index(self) -> list[dict]:
        data = _read_json(self.index_path, None)
        if isinstance(data, dict):
            items = data.get("libraries")
            if isinstance(items, list):
                return items
        # index.json 缺失/畸形时不能直接返回空列表：磁盘上的 .mpf 仍然完好，
        # 否则用户会看到“所有课程突然消失”。持写锁重读一次（避免其它进程已修复）
        # 后从库文件重建摘要，并把修复结果原子写回。
        if not any(self.libs_dir.glob("*.mpf")):
            return []
        with self.lock:
            data = _read_json(self.index_path, None)
            if isinstance(data, dict) and isinstance(data.get("libraries"), list):
                return data["libraries"]
            recovered: list[dict] = []
            for lib_path in sorted(self.libs_dir.glob("*.mpf")):
                try:
                    lib = self._parse_lib_cached(lib_path, lib_path.stem)
                except (KeyError, OSError, ValueError):
                    continue
                recovered.append(self._make_index_entry(lib))
            if recovered:
                self._save_index(recovered)
            return recovered

    def _save_index(self, items: list[dict]) -> None:
        _write_json(self.index_path, {"libraries": items})

    def _lib_path(self, lid: str) -> Path:
        return self.libs_dir / f"{lid}.mpf"

    def _parse_lib_cached(self, mpf_path: Path, lid: str) -> dict:
        """解析 .mpf 为库 dict，按 mtime_ns + size 缓存（写入/外部改动都会失效）。

        只缓存**解析结果**，每次返回深拷贝：调用方（各写接口）会就地修改库对象，
        若把缓存对象直接交出去，未落盘的改动会污染缓存并被后续请求读到。
        """
        st = mpf_path.stat()
        fingerprint = (st.st_mtime_ns, st.st_size)
        with self._cache_lock:
            hit = self._lib_cache.get(lid)
            if hit is not None and hit[0] == fingerprint and hit[1] == mpf_path:
                return copy.deepcopy(hit[2])

        parsed = mpf_service.parse_mpf(mpf_path.read_text(encoding="utf-8"))
        if not parsed["ok"]:
            raise KeyError(f"库文件损坏: {lid}: {'; '.join(parsed['errors'])}")
        meta = parsed["meta"]
        lib = {
            "id": lid,
            "name": meta["name"],
            "description": meta["description"],
            "createdAt": meta.get("createdAt") or now_iso(),
            "updatedAt": meta.get("updatedAt") or now_iso(),
            "folders": parsed["content"].get("folders") or parsed["content"].get("collections") or [],
        }
        self._index_library_entities(lid, lib)
        with self._cache_lock:
            self._lib_cache[lid] = (fingerprint, mpf_path, lib)
            # dict 保序 → 最旧插入的在前；超上限时按插入顺序淘汰（近似 LRU）
            while len(self._lib_cache) > MAX_CACHED_LIBS:
                self._lib_cache.pop(next(iter(self._lib_cache)), None)
        return copy.deepcopy(lib)

    def _load_lib(self, lid: str) -> dict:
        mpf_path = self._lib_path(lid)
        json_path = self.libs_dir / f"{lid}.json"
        if mpf_path.exists():
            lib = self._parse_lib_cached(mpf_path, lid)
            # 置顶标记存索引摘要（index.json），不进入 .mpf 内容：
            # 它与 isDefault 都可能被**不改库文件**的操作改动，故不缓存，每次实时取值。
            for it in self._load_index():
                if it["id"] == lid:
                    lib["pinned"] = bool(it.get("pinned"))
                    break
            lib["isDefault"] = self.is_default_target("library", lid)
            return lib
        if json_path.exists():
            # 旧 .json 格式：读取并自动迁移为 .mpf。迁移也必须持有写锁，
            # 避免两个 worker 同时迁移时重复写索引或覆盖并发更新。
            with self.lock:
                lib = _read_json(json_path, None)
                if lib is not None and not mpf_path.exists():
                    self._save_lib(lib)
                if lib is not None:
                    return lib
        raise KeyError(f"库不存在: {lid}")

    def _save_lib(self, lib: dict) -> None:
        doc = {
            "type": "doc",
            "id": lib["id"],
            "name": lib.get("name", ""),
            "description": lib.get("description", ""),
            "createdAt": lib.get("createdAt", ""),
            "updatedAt": lib.get("updatedAt", ""),
            "folders": _folders(lib),
        }
        mpf_path = self._lib_path(lib["id"])
        # 原子写：唯一临时文件 + fsync + 替换，避免并发写争用同一 .tmp，
        # 也避免写入中途崩溃/断电留下半写文件导致库解析失败。
        _atomic_write_text(mpf_path, mpf_service.serialize_mpf(doc))
        # 写入后立即失效缓存，保证「改完内容立刻读到新内容」（否则同请求内的后续读取会拿到旧树）
        self._invalidate_lib_cache(lib["id"])
        self._refresh_index_item(lib)
        self._index_library_entities(lib["id"], lib)
        self.invalidate_content_version_cache()

    def _make_index_entry(self, lib: dict) -> dict:
        return {
            "id": lib["id"],
            "name": lib["name"],
            "description": lib.get("description", ""),
            "updatedAt": lib.get("updatedAt"),
            "pinned": bool(lib.get("pinned")),
            "isDefault": self.is_default_target("library", lib["id"]),
            "folderCount": len(_folders(lib)),
            "folders": [
                {
                    "id": f["id"],
                    "name": f["name"],
                    "kind": f.get("kind", "note"),
                    # 首个有内容的小节：前端据此提供「阅读」直达入口（/learn 需 sectionId），
                    # 避免为拿一个 id 而拉取整份集合详情
                    "firstSectionId": _first_section_id(f),
                    "sectionCount": _section_count(f),
                }
                for f in _folders(lib)
            ],
        }

    def _refresh_index_item(self, lib: dict) -> None:
        items = self._load_index()
        entry = self._make_index_entry(lib)
        for i, it in enumerate(items):
            if it["id"] == lib["id"]:
                items[i] = entry
                break
        else:
            items.append(entry)
        self._save_index(items)

    # ---- 库级 ----
    def list_libraries(self) -> list[dict]:
        """库摘要列表：默认且置顶 → 最前；置顶 → 其次；默认（未置顶）→ 紧随置顶组；其余保持创建顺序。

        isDefault 实时从默认保存目标派生（index 缓存中的旧值可能过期，不依赖）。

        firstSectionId 回填：索引条目只在库被写时（_save_lib → _refresh_index_item）
        刷新，故升级前建的库在 index.json 里没有该键。此时从库文件实时计算并回写索引，
        否则「阅读」直达入口对存量库永久失效（前端字段为可选，不会报错，只会静默不生效）。
        """
        items = self._load_index()
        dt = self.get_default_target()
        default_id = dt.get("id") if dt.get("kind") == "library" else None
        for it in items:
            it["isDefault"] = it["id"] == default_id

        if self._backfill_first_section_ids(items):
            self._save_index(items)

        def sort_key(it: dict) -> int:
            pinned = bool(it.get("pinned"))
            is_default = bool(it.get("isDefault"))
            return 0 if (pinned and is_default) else (1 if pinned else (2 if is_default else 3))

        return sorted(items, key=sort_key)

    def _backfill_first_section_ids(self, items: list[dict]) -> bool:
        """为缺 firstSectionId 键的索引条目实时补齐（按库文件计算）。

        返回是否发生回填（仅在有改动时让调用方落盘，避免每次读列表都写文件）。
        库文件缺失/损坏时跳过该库并保留原条目，不因单个坏库让整个列表 500。
        """
        changed = False
        for it in items:
            folders = it.get("folders")
            if not isinstance(folders, list) or not folders:
                continue
            if all(
                isinstance(f, dict) and "firstSectionId" in f and "sectionCount" in f
                for f in folders
            ):
                continue  # 已是新格式，无需回填
            try:
                lib = self._load_lib(it["id"])
            except (KeyError, OSError, ValueError):
                continue
            computed = [
                {
                    "id": f["id"],
                    "name": f["name"],
                    "kind": f.get("kind", "note"),
                    "firstSectionId": _first_section_id(f),
                    "sectionCount": _section_count(f),
                }
                for f in _folders(lib)
            ]
            it["folders"] = computed
            changed = True
        return changed

    def get_library(self, lid: str) -> dict:
        return self._load_lib(lid)

    def create_library(self, name: str, description: str = "") -> dict:
        with self.lock:
            lib = {
                "id": gen_id(),
                "name": name,
                "description": description,
                "pinned": False,
                "isDefault": False,
                "createdAt": now_iso(),
                "updatedAt": now_iso(),
                "folders": [],
            }
            self._save_lib(lib)
            return lib

    def update_library(self, lid: str, name: Optional[str] = None, description: Optional[str] = None,
                       pinned: Optional[bool] = None) -> dict:
        with self.lock:
            lib = self._load_lib(lid)
            if name is not None:
                lib["name"] = name
            if description is not None:
                lib["description"] = description
            if pinned is not None:
                lib["pinned"] = bool(pinned)
            lib["updatedAt"] = now_iso()
            self._save_lib(lib)
            return lib

    # ---- 默认保存目标（库 / 软链接统一，唯一） ----

    def get_default_target(self) -> dict:
        """全局默认保存目标：{kind: library|symlink, id}；未设置时为空串。"""
        data = _read_json(self.root / "default_target.json", None)
        if not isinstance(data, dict):
            # 文件畸形/结构异常：视为未设置默认目标
            return {"kind": "", "id": ""}
        return data

    def set_default_target(self, kind: str, target_id: str) -> dict:
        """设置默认保存目标（唯一）：库或软链接都经此登记，AI 洞察等插件读取。"""
        entry = {"kind": kind, "id": target_id}
        with self.lock:
            _write_json(self.root / "default_target.json", entry)
        return entry

    def is_default_target(self, kind: str, target_id: str) -> bool:
        t = self.get_default_target()
        return t.get("kind") == kind and t.get("id") == target_id

    def clear_default_target(self, kind: str, target_id: str) -> dict:
        """目标被删除/取消默认时清除其默认标记（避免悬空）；返回清除后的默认保存目标。"""
        if self.is_default_target(kind, target_id):
            return self.set_default_target("", "")
        return self.get_default_target()

    def set_default_library(self, lid: str) -> dict:
        """把指定库设为默认保存目标（唯一），并返回库信息。"""
        with self.lock:
            self._load_lib(lid)  # 确认存在
            self.set_default_target("library", lid)
            return self._load_lib(lid)

    def delete_library(self, lid: str) -> None:
        with self.lock:
            # 清理该库下所有图表的 .canvas 文件
            try:
                lib = self._load_lib(lid)
                for fld in _folders(lib):
                    if fld.get("kind") == "canvas":
                        self._canvas_path(fld["id"]).unlink(missing_ok=True)
            except KeyError:
                pass
            path = self._lib_path(lid)
            if path.exists():
                path.unlink()
            self._invalidate_lib_cache(lid)
            old = self.libs_dir / f"{lid}.json"
            if old.exists():
                old.unlink()
            items = [it for it in self._load_index() if it["id"] != lid]
            self._save_index(items)
            # 若删除的是默认保存目标，清除默认标记
            self.clear_default_target("library", lid)

    # ---- 顶层文件夹（原文档集：课程/图表/笔记等） ----
    def create_folder(self, lid: str, data: dict) -> dict:
        with self.lock:
            lib = self._load_lib(lid)
            folder = {
                "id": gen_id(),
                "name": data["name"],
                "kind": data.get("kind", "note"),
                "description": data.get("description", ""),
                "author": data.get("author", ""),
                "version": data.get("version", "1.0.0"),
                "formatVersion": data.get("formatVersion", 1),
                "packageId": data.get("packageId", ""),
                "createdAt": now_iso(),
                "updatedAt": now_iso(),
                "documents": [],
                "folders": [],
                "canvas": {"nodes": [], "edges": []} if data.get("kind") == "canvas" else None,
            }
            lib.setdefault("folders", []).append(folder)
            lib["updatedAt"] = now_iso()
            self._save_lib(lib)
            return folder

    def create_folders_tree(self, lid: str, collections: list[dict], package_id: str = "") -> list[dict]:
        """一次性构建 manifest 的全部顶层集合树，只加载并落盘一次。

        相比逐个 collection 调用 ``create_folder_tree``，这里在同一个写锁和同一个
        库快照内构建全部 folder，最后只执行一次 ``_save_lib``，避免多集合课程包
        随 collection 数量增长的重复整库解析、深拷贝和序列化。
        """
        with self.lock:
            lib = self._load_lib(lid)
            folders = [_build_folder_tree(data, package_id) for data in collections]
            if not folders:
                return []
            lib.setdefault("folders", []).extend(folders)
            lib["updatedAt"] = now_iso()
            self._save_lib(lib)
            return folders

    def create_folder_tree(self, lid: str, data: dict, package_id: str = "") -> dict:
        """兼容单集合调用：构建一棵完整子树并只落盘一次。"""
        folders = self.create_folders_tree(lid, [data], package_id=package_id)
        return folders[0]

    def update_folder(self, fid: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("folder", fid):
                fld = find_folder(lib, fid)
                if fld is None:
                    continue
                for key in ("name", "kind", "description", "author", "version", "packageId", "formatVersion", "canvas",
                            # 通用转换标记：文件夹由其它类型转换而来（如文档 → 课程），供任何插件/核心读取
                            "convertedFrom", "convertedAt"):
                    if key in data and data[key] is not None:
                        fld[key] = data[key]
                fld["updatedAt"] = now_iso()
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                # 图表保存时同步落盘 Obsidian 原生 .canvas 文件（与 .mpf 兼容双向）
                if data.get("canvas") is not None and fld.get("kind") == "canvas":
                    self._save_canvas_file(fid, data["canvas"])
                return fld

    # ---- 图表 .canvas 文件（Obsidian 兼容：保存/导入同步写回原生 .canvas） ----

    def _canvas_path(self, fid: str) -> Path:
        return self.root / "canvases" / f"{fid}.canvas"

    def _save_canvas_file(self, fid: str, canvas: dict) -> None:
        path = self._canvas_path(fid)
        path.parent.mkdir(parents=True, exist_ok=True)
        _write_json(path, {
            "nodes": canvas.get("nodes", []),
            "edges": canvas.get("edges", []),
        })

    def delete_folder(self, fid: str) -> None:
        with self.lock:
            for lib in self._iter_libs_for("folder", fid):
                folders = lib.setdefault("folders", [])
                for i, fld in enumerate(folders):
                    if fld["id"] == fid:
                        del folders[i]
                        lib["updatedAt"] = now_iso()
                        self._save_lib(lib)
                        self._canvas_path(fid).unlink(missing_ok=True)
                        return
            raise KeyError(f"文件夹不存在: {fid}")

    def get_folder_any(self, fid: str) -> dict:
        """统一获取文件夹：顶层返回全量；嵌套返回其基本信息。"""
        for lib in self._iter_libs_for("folder", fid):
            fld = find_folder(lib, fid)
            if fld is not None:
                return fld
            owner = self._find_owner_folder(fid, lib)
            if owner is not None:
                folder = next((x for x in owner.get("folders", []) if x["id"] == fid), None)
                return {"id": folder["id"], "name": folder["name"],
                        "parentId": folder.get("parentId", "")}
        raise KeyError(f"文件夹不存在: {fid}")

    def update_folder_any(self, fid: str, data: dict) -> dict:
        """统一更新：顶层或嵌套文件夹（先顶层后嵌套）。"""
        for lib in self._iter_libs_for("folder", fid):
            if find_folder(lib, fid) is not None:
                return self.update_folder(fid, data)
        return self.update_subfolder(fid, data)

    def delete_folder_any(self, fid: str) -> None:
        """统一删除：顶层或嵌套文件夹（先顶层后嵌套）。"""
        for lib in self._iter_libs_for("folder", fid):
            if find_folder(lib, fid) is not None:
                self.delete_folder(fid)
                return
        self.delete_subfolder(fid)

    def _index_library_entities(self, lid: str, lib: dict) -> None:
        """重建单个库的实体→库索引（folder/document/section/block）。"""
        entries: dict[tuple[str, str], str] = {}

        def add(kind: str, entity_id: str) -> None:
            if entity_id:
                entries[(kind, str(entity_id))] = lid

        def walk_folder(folder: dict) -> None:
            add("folder", folder.get("id", ""))
            for doc in folder.get("documents", []) or []:
                if not isinstance(doc, dict):
                    continue
                add("document", doc.get("id", ""))
                for sec in doc.get("sections", []) or []:
                    if not isinstance(sec, dict):
                        continue
                    add("section", sec.get("id", ""))
                    for block in sec.get("blocks", []) or []:
                        if isinstance(block, dict):
                            add("block", block.get("id", ""))
            for child in folder.get("folders", []) or []:
                if isinstance(child, dict):
                    walk_folder(child)

        for folder in _folders(lib):
            if isinstance(folder, dict):
                walk_folder(folder)
        with self._entity_lock:
            self._entity_library = {
                key: value for key, value in self._entity_library.items()
                if value != lid
            }
            self._entity_library.update(entries)

    def _entity_in_library(self, kind: str, entity_id: str, lib: dict) -> bool:
        if kind == "folder":
            if find_folder(lib, entity_id) is not None:
                return True

            def has_child(folder: dict) -> bool:
                for child in folder.get("folders", []) or []:
                    if not isinstance(child, dict):
                        continue
                    if child.get("id") == entity_id or has_child(child):
                        return True
                return False

            return any(has_child(f) for f in _folders(lib) if isinstance(f, dict))
        if kind == "document":
            _, doc = find_document(lib, entity_id)
            return doc is not None
        if kind == "section":
            _, _, sec = find_section(lib, entity_id)
            return sec is not None
        if kind == "block":
            _, _, _, block = find_block(lib, entity_id)
            return block is not None
        return False

    def _library_for_entity(self, kind: str, entity_id: str) -> Optional[dict]:
        """只加载实体所属库；索引缺失时回退一次全库扫描并自动修复。"""
        if not entity_id:
            return None
        with self._entity_lock:
            lid = self._entity_library.get((kind, entity_id))
        if lid:
            try:
                lib = self._load_lib(lid)
                if self._entity_in_library(kind, entity_id, lib):
                    return lib
            except (KeyError, OSError, ValueError):
                pass
        for it in self._load_index():
            try:
                lib = self._load_lib(it["id"])
            except (KeyError, OSError, ValueError):
                continue
            if self._entity_in_library(kind, entity_id, lib):
                with self._entity_lock:
                    self._entity_library[(kind, entity_id)] = lib["id"]
                return lib
        return None

    def _iter_libs_for(self, kind: str, entity_id: str):
        lib = self._library_for_entity(kind, entity_id)
        if lib is not None:
            yield lib

    def _iter_all_libs(self):
        for it in self._load_index():
            yield self._load_lib(it["id"])

    # ---- 嵌套文件夹（顶层文件夹内的目录层级） ----

    def _folder_tree(self, fld: dict) -> dict[str, dict]:
        """返回 folderId -> folder 的映射（fld 为顶层文件夹）。"""
        return {f["id"]: f for f in fld.get("folders", [])}

    def _folder_descendants(self, fld: dict, fid: str) -> set[str]:
        """返回 fid 及其全部子孙文件夹 id。"""
        tree = self._folder_tree(fld)
        out: set[str] = set()
        stack = [fid]
        while stack:
            cur = stack.pop()
            if cur in out:
                continue
            out.add(cur)
            for f in tree.values():
                if f.get("parentId") == cur:
                    stack.append(f["id"])
        return out

    def create_subfolder(self, fid: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("folder", fid):
                fld = find_folder(lib, fid)
                if fld is None:
                    continue
                parent_id = data.get("parentId", "")
                if parent_id:
                    tree = self._folder_tree(fld)
                    if parent_id not in tree:
                        raise KeyError(f"父文件夹不存在: {parent_id}")
                folder = {
                    "id": gen_id(),
                    "name": data["name"],
                    "parentId": parent_id,
                    "createdAt": now_iso(),
                }
                fld.setdefault("folders", []).append(folder)
                fld["updatedAt"] = now_iso()
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return folder
            raise KeyError(f"文件夹不存在: {fid}")

    def update_subfolder(self, fid: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("folder", fid):
                fld = self._find_owner_folder(fid, lib)
                if fld is None:
                    continue
                folder = next((f for f in fld.get("folders", []) if f["id"] == fid), None)
                if folder is None:
                    raise KeyError(f"文件夹不存在: {fid}")
                if "name" in data and data["name"] is not None:
                    folder["name"] = data["name"]
                if "parentId" in data:
                    new_parent = data["parentId"] or ""
                    # 防环：父不能是自身或其后代
                    if new_parent == fid:
                        raise ValueError("父文件夹不能是自身")
                    if new_parent:
                        descendants = self._folder_descendants(fld, fid)
                        if new_parent in descendants:
                            raise ValueError("父文件夹不能是其自身的子文件夹")
                        if new_parent not in self._folder_tree(fld):
                            raise KeyError(f"父文件夹不存在: {new_parent}")
                    folder["parentId"] = new_parent
                fld["updatedAt"] = now_iso()
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return folder
            raise KeyError(f"文件夹不存在: {fid}")

    def delete_subfolder(self, fid: str) -> None:
        """删除嵌套文件夹：级联删除其全部子孙文件夹与其中的文档。"""
        with self.lock:
            for lib in self._iter_libs_for("folder", fid):
                fld = self._find_owner_folder(fid, lib)
                if fld is None:
                    continue
                doomed = self._folder_descendants(fld, fid)
                fld["folders"] = [f for f in fld.get("folders", []) if f["id"] not in doomed]
                fld["documents"] = [
                    d for d in fld.get("documents", [])
                    if (d.get("folderId") or "") not in doomed
                ]
                fld["updatedAt"] = now_iso()
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return
            raise KeyError(f"文件夹不存在: {fid}")

    @staticmethod
    def _find_owner_folder(fid: str, lib: dict):
        """返回包含嵌套文件夹 fid 的顶层文件夹。"""
        for f in _folders(lib):
            if any(x["id"] == fid for x in f.get("folders", [])):
                return f
        return None

    # ---- 文档 ----
    def create_document(self, fid: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("folder", fid):
                fld = find_folder(lib, fid)
                if fld is None:
                    continue
                doc = {
                    "id": gen_id(),
                    "name": data["name"],
                    "docType": data.get("docType", "study"),
                    "folderId": data.get("folderId", ""),
                    "createdAt": now_iso(),
                    "updatedAt": now_iso(),
                    "sections": [],
                }
                fld.setdefault("documents", []).append(doc)
                lib["updatedAt"] = now_iso()
                fld["updatedAt"] = now_iso()
                self._save_lib(lib)
                return doc
            raise KeyError(f"文件夹不存在: {fid}")

    def update_document(self, did: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("document", did):
                _, doc = find_document(lib, did)
                if doc is None:
                    continue
                for key in ("name", "docType", "folderId"):
                    if key in data and data[key] is not None:
                        doc[key] = data[key]
                doc["updatedAt"] = now_iso()
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return doc
            raise KeyError(f"文档不存在: {did}")

    def delete_document(self, did: str) -> None:
        with self.lock:
            for lib in self._iter_libs_for("document", did):
                col, doc = find_document(lib, did)
                if col is None:
                    continue
                col["documents"] = [d for d in col.get("documents", []) if d["id"] != did]
                col["updatedAt"] = now_iso()
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return
            raise KeyError(f"文档不存在: {did}")

    # ---- 小节（知识点） ----
    def create_section(self, did: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("document", did):
                _, doc = find_document(lib, did)
                if doc is None:
                    continue
                sec = {
                    "id": gen_id(),
                    "name": data["name"],
                    "refDocId": data.get("refDocId", ""),
                    "createdAt": now_iso(),
                    "updatedAt": now_iso(),
                    "blocks": [],
                }
                doc.setdefault("sections", []).append(sec)
                lib["updatedAt"] = now_iso()
                doc["updatedAt"] = now_iso()
                self._save_lib(lib)
                return sec
            raise KeyError(f"文档不存在: {did}")

    def update_section(self, sid: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("section", sid):
                _, _, sec = find_section(lib, sid)
                if sec is None:
                    continue
                if "name" in data and data["name"] is not None:
                    sec["name"] = data["name"]
                if "refDocId" in data:
                    sec["refDocId"] = data["refDocId"] or ""
                if "blocks" in data and data["blocks"] is not None:
                    sec["blocks"] = data["blocks"]
                sec["updatedAt"] = now_iso()
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return sec
            raise KeyError(f"小节不存在: {sid}")

    def delete_section(self, sid: str) -> None:
        with self.lock:
            for lib in self._iter_libs_for("section", sid):
                _, doc, sec = find_section(lib, sid)
                if doc is None:
                    continue
                doc["sections"] = [s for s in doc.get("sections", []) if s["id"] != sid]
                doc["updatedAt"] = now_iso()
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return
            raise KeyError(f"小节不存在: {sid}")

    def reorder_sections(self, did: str, ids: list[str]) -> list[dict]:
        with self.lock:
            for lib in self._iter_libs_for("document", did):
                _, doc = find_document(lib, did)
                if doc is None:
                    continue
                by_id = {s["id"]: s for s in doc.get("sections", [])}
                doc["sections"] = [by_id[i] for i in ids if i in by_id]
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return doc["sections"]
            raise KeyError(f"文档不存在: {did}")

    # ---- 块 ----
    def add_block(self, sid: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("section", sid):
                _, _, sec = find_section(lib, sid)
                if sec is None:
                    continue
                block = make_block(data)
                sec.setdefault("blocks", []).append(block)
                lib["updatedAt"] = now_iso()
                sec["updatedAt"] = now_iso()
                self._save_lib(lib)
                return block
            raise KeyError(f"小节不存在: {sid}")

    def update_block(self, bid: str, data: dict) -> dict:
        with self.lock:
            for lib in self._iter_libs_for("block", bid):
                _, _, _, block = find_block(lib, bid)
                if block is None:
                    continue
                if "type" in data and data["type"] is not None:
                    block["type"] = data["type"]
                for key in (
                    "content", "question", "options", "answer", "answers",
                    "blanks", "reference", "explanation", "keywords",
                    "sourceKind", "sourceId",
                    "ai_graded", "title", "file", "height",
                    # 限时答题模块（交互式学习插件 1.1.0）
                    "timeLimitSec", "hiddenBefore", "autoSubmitOnTimeout", "retryable", "continuePrev",
                    # 动态交互 HTML（mode=dynamic + 情景设定 + 多模态开关）
                    "mode", "scenario", "multimodal",
                    # AI 评判结果（保存于交互块，重做覆盖）
                    "lastResult",
                    # 整卷考试（exam）
                    "instructions", "durationSec", "totalPoints", "allowImmediateReveal", "questions",
                ):
                    if key in data:
                        block[key] = data[key]
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return block
            raise KeyError(f"块不存在: {bid}")

    def delete_block(self, bid: str) -> None:
        with self.lock:
            for lib in self._iter_libs_for("block", bid):
                _, _, sec, block = find_block(lib, bid)
                if sec is None:
                    continue
                sec["blocks"] = [b for b in sec.get("blocks", []) if b["id"] != bid]
                lib["updatedAt"] = now_iso()
                sec["updatedAt"] = now_iso()
                self._save_lib(lib)
                return
            raise KeyError(f"块不存在: {bid}")

    def reorder_blocks(self, sid: str, ids: list[str]) -> list[dict]:
        with self.lock:
            for lib in self._iter_libs_for("section", sid):
                _, _, sec = find_section(lib, sid)
                if sec is None:
                    continue
                by_id = {b["id"]: b for b in sec.get("blocks", [])}
                sec["blocks"] = [by_id[i] for i in ids if i in by_id]
                lib["updatedAt"] = now_iso()
                self._save_lib(lib)
                return sec["blocks"]
            raise KeyError(f"小节不存在: {sid}")

    # ---- 复制 / 移动 / 批量操作（集合与文档） ----

    @staticmethod
    def _remap_ids_deep(node: dict) -> tuple[dict, dict[str, str]]:
        """深拷贝节点并为全部层级（folder/document/section/block）重生成 id；
        内部 parentId 引用同步重映射到新 id。返回 (新副本, old->new 映射)。"""
        old_to_new: dict[str, str] = {}

        def collect(o: Any) -> None:
            if isinstance(o, dict):
                if isinstance(o.get("id"), str) and o["id"]:
                    old_to_new.setdefault(o["id"], gen_id())
                for v in o.values():
                    collect(v)
            elif isinstance(o, list):
                for v in o:
                    collect(v)

        def remap(o: Any) -> None:
            if isinstance(o, dict):
                if isinstance(o.get("id"), str) and o["id"] in old_to_new:
                    o["id"] = old_to_new[o["id"]]
                if isinstance(o.get("parentId"), str) and o["parentId"] in old_to_new:
                    o["parentId"] = old_to_new[o["parentId"]]
                # 文档归属的嵌套文件夹 / 小节引用的外部文档：同批重映射，避免副本内引用悬空
                if isinstance(o.get("folderId"), str) and o["folderId"] in old_to_new:
                    o["folderId"] = old_to_new[o["folderId"]]
                if isinstance(o.get("refDocId"), str) and o["refDocId"] in old_to_new:
                    o["refDocId"] = old_to_new[o["refDocId"]]
                for v in o.values():
                    remap(v)
            elif isinstance(o, list):
                for v in o:
                    remap(v)

        out = copy.deepcopy(node)
        collect(out)
        remap(out)
        return out, old_to_new

    def copy_folder(self, fid: str, name_suffix: str = "") -> dict:
        """复制顶层文件夹（深拷贝：嵌套文件夹/文档/小节/块/画布）到同一库；返回新文件夹。"""
        with self.lock:
            for lib in self._iter_libs_for("folder", fid):
                fld = find_folder(lib, fid)
                if fld is None:
                    continue
                new_fld, mapping = self._remap_ids_deep(fld)
                new_fld["id"] = mapping.get(fid, gen_id())
                new_fld["name"] = f"{fld.get('name', '')}{name_suffix}"
                ts = now_iso()
                new_fld["createdAt"] = ts
                new_fld["updatedAt"] = ts
                lib.setdefault("folders", []).append(new_fld)
                lib["updatedAt"] = ts
                self._save_lib(lib)
                # 图表画布文件同步复制（.canvas → 新 id）
                if fld.get("kind") == "canvas" and fld.get("canvas"):
                    src_canvas = self._canvas_path(fid)
                    if src_canvas.exists():
                        dst = self._canvas_path(new_fld["id"])
                        dst.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(src_canvas, dst)
                return new_fld
            raise KeyError(f"文件夹不存在: {fid}")

    def copy_document(self, did: str, name_suffix: str = "") -> dict:
        """复制文档（深拷贝：小节/块）到同一文件夹；返回新文档。"""
        with self.lock:
            for lib in self._iter_libs_for("document", did):
                col, doc = find_document(lib, did)
                if doc is None:
                    continue
                new_doc, mapping = self._remap_ids_deep(doc)
                new_doc["id"] = mapping.get(did, gen_id())
                new_doc["name"] = f"{doc.get('name', '')}{name_suffix}"
                ts = now_iso()
                new_doc["createdAt"] = ts
                new_doc["updatedAt"] = ts
                col.setdefault("documents", []).append(new_doc)
                col["updatedAt"] = ts
                lib["updatedAt"] = ts
                self._save_lib(lib)
                return new_doc
            raise KeyError(f"文档不存在: {did}")

    def copy_subfolder(self, sfid: str, name_suffix: str = "") -> dict:
        """复制嵌套文件夹（含子孙文件夹与其中的文档）到同一顶层文件夹内（同父）；返回新文件夹。"""
        with self.lock:
            for lib in self._iter_libs_for("folder", sfid):
                owner = self._find_owner_folder(sfid, lib)
                if owner is None:
                    continue
                src = next((f for f in owner.get("folders", []) if f["id"] == sfid), None)
                if src is None:
                    raise KeyError(f"文件夹不存在: {sfid}")
                new_sub, mapping = self._remap_ids_deep(src)
                new_sub["id"] = mapping.get(sfid, gen_id())
                new_sub["name"] = f"{src.get('name', '')}{name_suffix}"
                new_sub["parentId"] = src.get("parentId", "")
                ts = now_iso()
                new_sub["createdAt"] = ts
                new_sub["updatedAt"] = ts
                owner.setdefault("folders", []).append(new_sub)
                owner["updatedAt"] = ts
                lib["updatedAt"] = ts
                self._save_lib(lib)
                return new_sub
            raise KeyError(f"文件夹不存在: {sfid}")

    def move_folder(self, fid: str, target_lid: str) -> dict:
        """移动顶层集合（课程/笔记/图表等）到目标库（跨库）。画布文件按 id 共享存储，无需搬运。"""
        with self.lock:
            src_lib = None
            fld = None
            for lib in self._iter_libs_for("folder", fid):
                f = find_folder(lib, fid)
                if f is not None:
                    src_lib, fld = lib, f
                    break
            if fld is None:
                raise KeyError(f"文件夹不存在: {fid}")
            if src_lib["id"] == target_lid:
                raise ValueError("顶层集合只能在库之间移动")
            target_lib = self._load_lib(target_lid)
            src_lib["folders"] = [x for x in src_lib.get("folders", []) if x["id"] != fid]
            target_lib.setdefault("folders", []).append(fld)
            ts = now_iso()
            fld["updatedAt"] = ts
            src_lib["updatedAt"] = ts
            target_lib["updatedAt"] = ts
            # 两阶段提交：先把目标库完整落盘，再提交源库删除。若第二写失败，
            # 最坏情况是两库暂时都有该对象（可人工去重），绝不会从源库丢失。
            self._save_lib(target_lib)
            self._save_lib(src_lib)
            return fld

    def move_document(self, did: str, target_lid: str, target_fid: str, target_folder_id: str = "") -> dict:
        """移动文档到目标库的目标顶层文件夹（folderId 为空=根级；否则必须存在于目标文件夹）。"""
        with self.lock:
            src_lib = None
            src_col = None
            doc = None
            for lib in self._iter_libs_for("document", did):
                c, d = find_document(lib, did)
                if d is not None:
                    src_lib, src_col, doc = lib, c, d
                    break
            if doc is None:
                raise KeyError(f"文档不存在: {did}")
            # 同库移动：复用源加载的同一对象，避免两份拷贝导致目标侧追加丢失
            target_lib = src_lib if src_lib["id"] == target_lid else self._load_lib(target_lid)
            target_col = find_folder(target_lib, target_fid)
            if target_col is None:
                raise KeyError(f"目标文件夹不存在: {target_fid}")
            if target_folder_id:
                if target_folder_id not in self._folder_tree(target_col):
                    raise KeyError(f"目标子文件夹不存在: {target_folder_id}")
            # 已在目标位置：跳过（避免无意义写入）
            if (
                src_lib["id"] == target_lid
                and src_col["id"] == target_fid
                and (doc.get("folderId") or "") == target_folder_id
            ):
                return doc
            src_col["documents"] = [d for d in src_col.get("documents", []) if d["id"] != did]
            doc["folderId"] = target_folder_id
            target_col.setdefault("documents", []).append(doc)
            ts = now_iso()
            doc["updatedAt"] = ts
            src_col["updatedAt"] = ts
            target_col["updatedAt"] = ts
            src_lib["updatedAt"] = ts
            target_lib["updatedAt"] = ts
            if src_lib["id"] != target_lib["id"]:
                # 目标优先提交；第二写失败只可能留下可恢复的重复副本，不丢文档。
                self._save_lib(target_lib)
                self._save_lib(src_lib)
            else:
                self._save_lib(src_lib)
            return doc

    def move_subfolder(self, sfid: str, target_lid: str, target_owner_fid: str, target_parent_id: str = "") -> dict:
        """移动嵌套文件夹（含子孙文件夹与其中文档）到目标库的目标顶层文件夹下（parentId 空=其根级）。"""
        with self.lock:
            src_lib = None
            src_owner = None
            for lib in self._iter_libs_for("folder", sfid):
                o = self._find_owner_folder(sfid, lib)
                if o is not None:
                    src_lib, src_owner = lib, o
                    break
            if src_owner is None:
                raise KeyError(f"文件夹不存在: {sfid}")
            # 同库移动：复用源加载的同一对象，避免两份拷贝导致目标侧追加丢失
            target_lib = src_lib if src_lib["id"] == target_lid else self._load_lib(target_lid)
            target_owner = find_folder(target_lib, target_owner_fid)
            if target_owner is None:
                raise KeyError(f"目标文件夹不存在: {target_owner_fid}")
            if target_parent_id:
                if target_parent_id not in self._folder_tree(target_owner):
                    raise KeyError(f"目标子文件夹不存在: {target_parent_id}")
            # 已在目标位置：跳过
            if src_lib["id"] == target_lid and src_owner["id"] == target_owner_fid:
                f = next((x for x in src_owner.get("folders", []) if x["id"] == sfid), None)
                if f and (f.get("parentId") or "") == target_parent_id:
                    return f
            # 防环：同一顶层文件夹内，目标父不能是自身或其子孙
            if src_lib["id"] == target_lid and src_owner["id"] == target_owner_fid:
                doomed = self._folder_descendants(src_owner, sfid)
                if target_parent_id in doomed:
                    raise ValueError("目标父文件夹不能是待移动文件夹自身或其子文件夹")
            # 收集并移除源子树（含子孙文件夹与其内文档）
            doomed = self._folder_descendants(src_owner, sfid)
            moved = [f for f in src_owner.get("folders", []) if f["id"] in doomed]
            src_owner["folders"] = [f for f in src_owner.get("folders", []) if f["id"] not in doomed]
            moved_docs = [d for d in src_owner.get("documents", []) if (d.get("folderId") or "") in doomed]
            src_owner["documents"] = [d for d in src_owner.get("documents", []) if (d.get("folderId") or "") not in doomed]
            # 根节点挂到目标父；子树内部 parentId 相对关系保持
            root = next(f for f in moved if f["id"] == sfid)
            root["parentId"] = target_parent_id
            target_owner.setdefault("folders", []).extend(moved)
            target_owner.setdefault("documents", []).extend(moved_docs)
            ts = now_iso()
            src_owner["updatedAt"] = ts
            target_owner["updatedAt"] = ts
            src_lib["updatedAt"] = ts
            target_lib["updatedAt"] = ts
            if src_lib["id"] != target_lib["id"]:
                # 目标优先提交，避免第二个库写失败时源文件夹已经被删掉。
                self._save_lib(target_lib)
                self._save_lib(src_lib)
            else:
                self._save_lib(src_lib)
            return root

    def bulk_delete(self, top_folder_ids=(), sub_folder_ids=(), document_ids=()) -> dict:
        """批量删除：先文档（可能位于子文件夹内），再子文件夹，最后顶层集合（级联清理）。"""
        deleted = 0
        for did in document_ids:
            try:
                self.delete_document(did)
                deleted += 1
            except KeyError:
                pass
        for sfid in sub_folder_ids:
            try:
                self.delete_subfolder(sfid)
                deleted += 1
            except KeyError:
                pass
        for fid in top_folder_ids:
            try:
                self.delete_folder(fid)
                deleted += 1
            except KeyError:
                pass
        return {"deleted": deleted}

    def bulk_duplicate(self, top_folder_ids=(), sub_folder_ids=(), document_ids=(), name_suffix: str = "") -> dict:
        """批量创建副本（深拷贝）：返回新对象列表（顶层集合 → 文档 → 嵌套文件夹）。"""
        copies: list[dict] = []
        for fid in top_folder_ids:
            try:
                copies.append(self.copy_folder(fid, name_suffix))
            except KeyError:
                pass
        for sfid in sub_folder_ids:
            try:
                copies.append(self.copy_subfolder(sfid, name_suffix))
            except KeyError:
                pass
        for did in document_ids:
            try:
                copies.append(self.copy_document(did, name_suffix))
            except KeyError:
                pass
        return {"copied": len(copies), "items": copies}

    def bulk_move(self, target_lid: str, top_folder_ids=(), sub_folder_ids=(), document_ids=(),
                  target_fid: str = "", target_parent_id: str = "") -> dict:
        """批量移动：文档/嵌套文件夹 → 目标库的目标顶层文件夹；顶层集合 → 目标库根。

        先整体校验（目标库/目标文件夹存在、顶层集合均不在目标库），再逐项执行；校验失败不产生任何写入。
        """
        target_lib = self._load_lib(target_lid)  # 校验目标库存在
        if target_fid and find_folder(target_lib, target_fid) is None:
            raise KeyError(f"目标文件夹不存在: {target_fid}")
        if target_parent_id and target_parent_id not in self._folder_tree(find_folder(target_lib, target_fid)):
            raise KeyError(f"目标子文件夹不存在: {target_parent_id}")
        # 顶层集合：源库不得是目标库（优先整体校验，避免执行一半后再报错）
        for fid in top_folder_ids:
            for lib in self._iter_libs_for("folder", fid):
                f = find_folder(lib, fid)
                if f is not None:
                    if lib["id"] == target_lid:
                        raise ValueError(f"集合「{f.get('name', '')}」已在目标库中，顶层集合只能在库之间移动")
                    break
        moved: list[dict] = []
        for did in document_ids:
            try:
                moved.append(self.move_document(did, target_lid, target_fid, target_parent_id))
            except KeyError:
                pass
        for sfid in sub_folder_ids:
            try:
                moved.append(self.move_subfolder(sfid, target_lid, target_fid, target_parent_id))
            except KeyError:
                pass
        for fid in top_folder_ids:
            found = False
            for lib in self._iter_all_libs():
                f = find_folder(lib, fid)
                if f is not None:
                    found = True
                    break
            if not found:
                continue  # 不存在，与其它对象 NotFound 语义一致（忽略）
            moved.append(self.move_folder(fid, target_lid))
        return {"moved": len(moved), "items": moved}
