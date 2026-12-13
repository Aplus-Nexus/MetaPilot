#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MetaPilot 内容幂等合并器。

把两处内容源合并进服务端的数据目录：

  A. 已有库（SEED_DATA_SRC，来自仓库 core/backend/data）
     index.json + libraries/*.mpf + assets/
  B. 课程包（COURSES_SRC，来自仓库 courses/）
     每个包一个目录，含 manifest.json + interactives/ + docs/ + scripts/

【为什么必须复用 CourseImporter，而不是自己拼 JSON？】
课程包不是简单的一份 JSON：CollectionImporter 要做
  - manifest 校验（name / folders / documents / sections / blocks 逐层检查）
  - 按 packageId 幂等替换（同一包重复导入不会产生同名文件夹副本）
  - **资产落位**：interactives 必须写到 assets/courses/{新集合id}/interactives/ 下，
    因为读取端是 GET /api/plugins/course/assets/{cid}/{file}，
    cid 是集合自己的 id。资产放错集合 = 交互块 404 = 页面白屏。
    这一点在 importer.py 的注释里踩过一次坑（多集合包第二个及之后集合全 404）。
自己另发明一套拼 JSON 的逻辑，几乎必然重新踩这个坑 —— 所以这里老老实实调它。

【幂等语义】
  - 库：按「库名」查找，找到就复用，找不到才创建。
    create_library 每次都生成新 id，若无脑调用，重跑脚本就会造出一堆同名库。
  - 课程包：manifest 里的 id 是稳定的（如 "wlb-sunshine"），
    importer 以它作为 packageId 标记集合，重复导入时替换而非新增。
  - 资产：集合被替换后 id 会变，旧 id 的资产目录会变成孤儿，
    本脚本在导入后主动清理，避免磁盘无限膨胀。

【绝不造假数据】
本脚本只搬运真实的 manifest.json 与真实目录结构，不生成、不补齐、不编造任何内容。
没有 manifest.json 的目录会被跳过并明确报告（而不是拿 mock 顶上）。
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple


# ---------------------------------------------------------------------------
# 日志
# ---------------------------------------------------------------------------
def log(msg: str) -> None:
    print(f"[内容] {msg}", flush=True)


def ok(msg: str) -> None:
    print(f"  \033[32m✓\033[0m {msg}", flush=True)


def warn(msg: str) -> None:
    print(f"  \033[33m!\033[0m {msg}", flush=True)


def err(msg: str) -> None:
    print(f"  \033[31m✗\033[0m {msg}", flush=True)


# ---------------------------------------------------------------------------
# 导入后端模块
# ---------------------------------------------------------------------------
def load_backend(backend_src: Path):
    """把后端源码目录挂到 sys.path 上，直接复用它的存储层与导入器。

    刻意**不** import app.config —— 那会在 import 期就读取 .env 并解析配置，
    这里只需要「一个指向目标目录的 LibraryStore」，直接 new 更干净、更可控。
    """
    if not backend_src.is_dir():
        raise SystemExit(f"后端源码目录不存在：{backend_src}")

    sys.path.insert(0, str(backend_src))
    try:
        from app.services.importer import CourseImporter
        from app.services.mpf import register_core_mpf_types
        from app.storage.store import LibraryStore
    except ImportError as exc:  # pragma: no cover
        raise SystemExit(f"导入后端模块失败（{backend_src}）：{exc}") from exc

    # 注册官方 .mpf 类型，seed 脚本也是这么做的
    register_core_mpf_types()
    return LibraryStore, CourseImporter


# ---------------------------------------------------------------------------
# A. 合并「已有库」
# ---------------------------------------------------------------------------
# 只搬运内容，不搬运运行期状态。
# progress / answers / stats / ai_insight / kb 都是**本机个人使用状态**，
# 把开发者机器上的学习进度发布到公网毫无意义，还会泄露隐私。
SEED_KEEP_TOP = ("index.json", "libraries", "assets")


def seed_libraries(seed_dir: Path, data_dir: Path, store, dry_run: bool,
                   fresh_install: bool) -> Tuple[int, int]:
    """把 seed-data 里的库合并进数据目录。

    返回 (新增库数, 跳过库数)。

    - fresh_install（全新部署）：整份 seed 复制过去。
    - 已有数据（重复部署 / 线上已有内容）：**只补缺失的库**，
      已存在的库一律不覆盖 —— 线上用户可能已经在里面加了自己的东西，
      用仓库里的旧文件盖回去等于删用户数据。
    """
    seed_libs = seed_dir / "libraries"
    if not seed_libs.is_dir():
        warn(f"seed-data 无 libraries 目录：{seed_libs}（跳过已有库合并）")
        return 0, 0

    added = skipped = 0

    if fresh_install:
        if dry_run:
            log("全新部署（--dry-run）：将整份复制 seed-data")
        else:
            for item in SEED_KEEP_TOP:
                src = seed_dir / item
                if not src.exists():
                    continue
                dst = data_dir / item
                if src.is_dir():
                    if dst.exists():
                        shutil.rmtree(dst)
                    shutil.copytree(src, dst)
                else:
                    shutil.copy2(src, dst)
        n = len(list(seed_libs.glob("*.mpf")))
        ok(f"全新部署：已复制 {n} 个库")
        return n, 0

    # 增量模式：逐个库按 id 判断是否已存在
    target_libs = data_dir / "libraries"
    target_libs.mkdir(parents=True, exist_ok=True)
    assets_src = seed_dir / "assets"
    assets_dst = data_dir / "assets"

    for src in sorted(seed_libs.glob("*.mpf")):
        lib_id = src.stem
        if (target_libs / src.name).exists():
            skipped += 1
            continue
        if dry_run:
            ok(f"将导入库 {lib_id}")
        else:
            shutil.copy2(src, target_libs / src.name)
            # update_library() 内部会 _save_lib + _refresh_index_item，
            # 于是新库被登记进 index.json —— 否则文件在、列表里看不到。
            store.update_library(lib_id)
        added += 1

    # 资产目录：只补缺失的集合目录，已有的一律不动
    if assets_src.is_dir():
        for src_dir in sorted(p for p in assets_src.iterdir() if p.is_dir()):
            dst_dir = assets_dst / src_dir.name
            if dst_dir.exists():
                continue
            if dry_run:
                ok(f"将复制资产目录 assets/{src_dir.name}")
            else:
                shutil.copytree(src_dir, dst_dir)

    ok(f"已有库合并：新增 {added} 个，跳过 {skipped} 个（已存在的不覆盖）")
    return added, skipped


# ---------------------------------------------------------------------------
# B. 合并「课程包」
# ---------------------------------------------------------------------------
def find_or_create_library(store, name: str, description: str) -> Tuple[str, bool]:
    """按名字找库，找不到才建。

    create_library 每次生成新 id，所以必须先查 —— 否则重跑一次多一个同名库。
    """
    for item in store.list_libraries():
        if item.get("name") == name:
            return item["id"], False
    lib = store.create_library(name, description)
    return lib["id"], True


def collect_assets(pkg_dir: Path) -> Dict[str, bytes]:
    """把课程包目录里的资产文件收成 {相对路径: 内容}。

    键必须是「相对包根的 posix 路径」（例如 interactives/foo.html），
    因为 manifest 里交互块的 file 字段就是这个形态，
    importer 靠它反查资产该归到哪个集合、写到 assets/{cid}/ 下的哪个位置。
    """
    assets: Dict[str, bytes] = {}
    for path in sorted(pkg_dir.rglob("*")):
        if not path.is_file():
            continue
        if path.name == "manifest.json" or path.suffix == ".json":
            # manifest 本身由 import_package 单独处理，不进资产表
            if path.name == "manifest.json":
                continue
        rel = path.relative_to(pkg_dir).as_posix()
        # 跳过仓库元数据与文档源文件：它们不参与运行期渲染
        if rel.startswith(".git/") or "/.git/" in rel or rel.startswith("__pycache__/"):
            continue
        assets[rel] = path.read_bytes()
    return assets


def import_courses(courses_dir: Path, data_dir: Path, store, importer,
                   lib_name: str, dry_run: bool) -> Tuple[int, int, int]:
    """导入全部课程包。返回 (成功数, 跳过数, 失败数)。"""
    if not courses_dir.is_dir():
        warn(f"课程目录不存在：{courses_dir}")
        return 0, 0, 0

    lib_id, created = find_or_create_library(
        store, lib_name, "由课程包 manifest.json 导入的官方课程"
    )
    ok(f"目标库「{lib_name}」（{'本次新建' if created else '复用已有'}，id={lib_id}）")

    lib = store.get_library(lib_id)
    existing_packages = {
        col.get("packageId"): col["id"]
        for col in (lib.get("folders") or lib.get("collections") or [])
    }

    pkg_dirs = sorted(p for p in courses_dir.iterdir() if p.is_dir())
    done = skipped = failed = 0

    for pkg_dir in pkg_dirs:
        manifest_path = pkg_dir / "manifest.json"
        name = pkg_dir.name

        if not manifest_path.is_file():
            # 不造假数据：没有 manifest 就不导入，如实报告。
            skipped += 1
            warn(f"跳过 {name}：没有 manifest.json（它不是可导入的课程包）")
            continue

        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            failed += 1
            err(f"跳过 {name}：manifest.json 解析失败（{exc}）")
            continue

        package_id = manifest.get("id") or name
        old_cid = existing_packages.get(package_id)

        # 资产只收 interactives/ 与其它运行期资源；
        # docs/ 与 scripts/ 是课程包源文件，不参与前端渲染，收进来只会白占磁盘。
        assets = {
            rel: data
            for rel, data in collect_assets(pkg_dir).items()
            if not rel.startswith(("docs/", "scripts/"))
        }

        if dry_run:
            ok(f"[dry-run] 将导入 {name}（{len(manifest.get('folders') or manifest.get('collections') or [])} "
               f"个集合，{len(assets)} 个资产）")
            done += 1
            continue

        try:
            result = importer.import_package(manifest, assets, library_id=lib_id)
        except Exception as exc:  # noqa: BLE001 —— 单个包失败不应中断整批导入
            failed += 1
            err(f"导入 {name} 失败：{exc}")
            continue

        # 集合被替换后 id 会变，旧 id 的资产目录成了孤儿。
        # importer 的 export 只按「当前集合 id」找资产，孤儿目录不会被访问，
        # 但会一直占磁盘 —— 清掉，保证反复部署不会膨胀。
        new_cids = {item["collectionId"] for item in result["imported"]}
        if old_cid and old_cid not in new_cids:
            stale = Path(importer.assets_dir) / old_cid
            if stale.exists():
                shutil.rmtree(stale, ignore_errors=True)

        existing_packages[package_id] = result["imported"][0]["collectionId"] if result["imported"] else None
        done += 1
        n_col = len(result["imported"])
        ok(f"导入 {manifest.get('name', name)}：{n_col} 个集合，{len(assets)} 个资产")

    return done, skipped, failed


# ---------------------------------------------------------------------------
# 校验
# ---------------------------------------------------------------------------
def resolve_interactive_asset(importer, collection_id: str, file_ref: str) -> Path:
    """解析交互块资产路径；`#fragment` 属于页面内部状态，不是文件名。"""
    return Path(importer.assets_dir) / collection_id / str(file_ref).split("#", 1)[0]


def verify(store, importer, lib_name: str) -> bool:
    """导入后自检：确认没有同名重复、没有资产丢失。"""
    problems = []
    lib_id, _ = find_or_create_library(store, lib_name, "")
    lib = store.get_library(lib_id)
    cols = lib.get("folders") or lib.get("collections") or []

    # 1) 同一个库内不能出现同名文件夹
    seen: Dict[str, int] = {}
    for col in cols:
        seen[col.get("name", "")] = seen.get(col.get("name", ""), 0) + 1
    for n, c in seen.items():
        if c > 1:
            problems.append(f"库「{lib_name}」内有 {c} 个同名文件夹「{n}」")

    # 2) 库列表里不能出现同名库
    names: Dict[str, int] = {}
    for it in store.list_libraries():
        names[it.get("name", "")] = names.get(it.get("name", ""), 0) + 1
    for n, c in names.items():
        if c > 1 and n == lib_name:
            problems.append(f"存在 {c} 个同名库「{n}」")

    # 3) 每个 interactive 块引用的资产必须真实落盘，否则页面白屏
    missing = 0
    for col in cols:
        cid = col.get("id")
        for doc in col.get("documents") or []:
            for sec in doc.get("sections") or []:
                for blk in sec.get("blocks") or []:
                    if blk.get("type") == "interactive" and blk.get("file"):
                        p = resolve_interactive_asset(importer, cid, blk["file"])
                        if not p.is_file():
                            missing += 1
    if missing:
        problems.append(f"有 {missing} 个 interactive 块引用的资产文件缺失（页面白屏）")

    if problems:
        for p in problems:
            err(p)
        return False
    ok(f"自检通过：{len(cols)} 个集合，无重复、资产齐全")
    return True


# ---------------------------------------------------------------------------
def main() -> int:
    # 控制台编码：Windows 上默认 GBK，打印 ✓/✗ 与中文会直接抛 UnicodeEncodeError
    # 中途崩溃（比报错本身更难排查）。统一强制 UTF-8，errors=replace 保证永不因编码失败。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass  # 极老的解释器没有 reconfigure，忽略

    ap = argparse.ArgumentParser(description="MetaPilot 内容幂等合并器")
    ap.add_argument("--backend-src", required=True, type=Path, help="后端源码目录（含 app/）")
    ap.add_argument("--data-dir", required=True, type=Path, help="服务端数据目录")
    ap.add_argument("--seed-dir", required=True, type=Path, help="已有库来源目录")
    ap.add_argument("--courses-dir", required=True, type=Path, help="课程包来源目录")
    ap.add_argument("--library-name", default="官方课程包", help="课程包导入的目标库名")
    ap.add_argument("--dry-run", action="store_true", help="只报告不落盘")
    args = ap.parse_args()

    LibraryStore, CourseImporter = load_backend(args.backend_src.resolve())

    data_dir = args.data_dir.resolve()
    data_dir.mkdir(parents=True, exist_ok=True)

    # 【必须在构造 LibraryStore 之前判断】
    # LibraryStore 的构造函数会立刻把 index.json 写出来，
    # 若在它之后再问「index.json 存不存在」，结果永远是 True，
    # 全新部署会被误判成增量部署，于是走「只补缺失库」分支 —— 什么都不补。
    fresh_install = not any((data_dir / "libraries").glob("*.mpf"))

    store = LibraryStore(data_dir)

    # 与 main.py 保持一致的资产根目录：<data>/assets/courses/{cid}/
    assets_dir = data_dir / "assets" / "courses"
    assets_dir.mkdir(parents=True, exist_ok=True)
    importer = CourseImporter(store, assets_dir)

    log(f"数据目录：{data_dir}")
    log(f"课程来源：{args.courses_dir}")

    # --- A. 已有库 ---
    print()
    log("── 合并已有库 ──")
    seed_libraries(args.seed_dir.resolve(), data_dir, store, args.dry_run, fresh_install)

    # --- B. 课程包 ---
    print()
    log("── 导入课程包 ──")
    done, skipped, failed = import_courses(
        args.courses_dir.resolve(), data_dir, store, importer,
        args.library_name, args.dry_run
    )

    # --- 校验 ---
    if not args.dry_run:
        print()
        log("── 自检 ──")
        if not verify(store, importer, args.library_name):
            return 1

    print()
    ok(f"完成：导入 {done} 个课程包，跳过 {skipped} 个，失败 {failed} 个")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
