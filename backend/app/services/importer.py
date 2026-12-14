"""课程包导入/导出服务。

课程包格式（zip）：
  manifest.json   课程包元数据 + 完整内容（库/文档集/文档/小节/块）
  interactives/   动态交互块资产（html 等），被 block.file 引用

导入：上传 zip → 解析 manifest → 写入指定库（默认新建库）→ 资产落盘 assets/{cid}/
导出：指定课程 → 生成 manifest + 收集资产 → 打包 zip
"""
from __future__ import annotations

import io
import json
import math
import re
import shutil
import zipfile
from pathlib import Path
from typing import Optional

from ..services import mpf as mpf_service
from ..storage.store import LibraryStore, find_folder, gen_id, now_iso

FORMAT_VERSION = 1

# 课程包解压防线：压缩上传、manifest、单资产、总解压量和 entry 数全部设上限。
# 正常课程包通常只有几 MB；这些上限给大型互动课件留足空间，同时避免 zip bomb
# 在内存仅 3.6 GiB 的生产机上把进程拖垮。
MAX_COURSE_ZIP_BYTES = 64 * 1024 * 1024
MAX_MANIFEST_BYTES = 16 * 1024 * 1024
MAX_SINGLE_ASSET_BYTES = 64 * 1024 * 1024
MAX_UNCOMPRESSED_TOTAL_BYTES = 128 * 1024 * 1024
MAX_ZIP_ENTRIES = 2000


def _read_zip_entry_limited(zf: zipfile.ZipFile, info: zipfile.ZipInfo, limit: int) -> bytes:
    """流式读取一个 zip entry，并在真实解压字节超过上限时立即停止。"""
    parts: list[bytes] = []
    total = 0
    with zf.open(info, "r") as stream:
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                raise ValueError(f"课程包条目 {info.filename} 解压后过大")
            parts.append(chunk)
    return b"".join(parts)


def _is_within(base: Path, target: Path) -> bool:
    """target 是否位于 base 之内（防路径穿越）。

    用 is_relative_to 而非 str.startswith：后者会把
    /assets/col1_evil/x 误判为在 /assets/col1 之内（前缀字符串匹配）。
    """
    try:
        return target.is_relative_to(base)
    except (ValueError, OSError):
        return False


class CourseImporter:
    def __init__(self, store: LibraryStore, assets_dir: Path):
        self.store = store
        self.assets_dir = Path(assets_dir)
        self.assets_dir.mkdir(parents=True, exist_ok=True)

    # ---------------- 校验 ----------------
    def validate(self, manifest: dict) -> list[str]:
        errors = []
        if not isinstance(manifest, dict):
            return ["manifest 必须是 JSON 对象"]
        if not manifest.get("name"):
            errors.append("缺少课程名 name")
        collections = manifest.get("folders", manifest.get("collections"))
        if not isinstance(collections, list) or not collections:
            errors.append("缺少 folders（至少一个文件夹）")
        else:
            for col in collections:
                if not col.get("name"):
                    errors.append("存在未命名的文档集")
                for doc in col.get("documents", []):
                    if not doc.get("name"):
                        errors.append("存在未命名的文档（章节）")
                    for sec in doc.get("sections", []):
                        if not sec.get("name"):
                            errors.append("存在未命名的小节（知识点）")
                        for b in sec.get("blocks", []):
                            if not isinstance(b, dict) or not b.get("type"):
                                errors.append("存在缺少 type 字段的块（非法块）")
                            if b.get("type") == "interactive" and not b.get("file"):
                                errors.append("interactive 块缺少 file 字段")
                            if b.get("type") == "exam":
                                errors.extend(self._validate_exam(b, doc.get("name", ""), sec.get("name", "")))
        return errors

    def _validate_exam(self, block: dict, doc_name: str, section_name: str) -> list[str]:
        """校验整卷考试；分值、题号和答案必须完整，避免坏卷进入学习端。"""
        errors: list[str] = []
        label = f'考试块「{block.get("title") or doc_name} / {section_name}」'
        questions = block.get("questions")
        if not isinstance(questions, list) or not questions:
            return [f"{label}缺少 questions（至少一道题）"]
        try:
            total_points = float(block.get("totalPoints", 0))
        except (TypeError, ValueError):
            total_points = 0.0
        if total_points <= 0:
            errors.append(f"{label}的 totalPoints 必须大于 0")
        try:
            duration = int(block.get("durationSec", 0))
        except (TypeError, ValueError):
            duration = 0
        if duration <= 0:
            errors.append(f"{label}的 durationSec 必须大于 0")

        supported = {"single_choice", "multiple_choice", "judgment", "calculation", "short_answer", "analysis"}
        seen_ids: set[str] = set()
        points_sum = 0.0
        for idx, q in enumerate(questions, 1):
            qlabel = f"{label}第 {idx} 题"
            if not isinstance(q, dict):
                errors.append(f"{qlabel}必须是 JSON 对象")
                continue
            qid = str(q.get("id") or "").strip()
            if not qid:
                errors.append(f"{qlabel}缺少 id")
            elif qid in seen_ids:
                errors.append(f"{qlabel}的题目 id「{qid}」重复")
            else:
                seen_ids.add(qid)
            qtype = str(q.get("type") or "")
            if qtype not in supported:
                errors.append(f"{qlabel}使用了不支持的题型「{qtype}」")
            try:
                qpoints = float(q.get("points", 0))
            except (TypeError, ValueError):
                qpoints = 0.0
            if qpoints <= 0:
                errors.append(f"{qlabel}的 points 必须大于 0")
            else:
                points_sum += qpoints
            if qtype == "single_choice":
                options = q.get("options")
                if not isinstance(options, list) or len(options) < 2:
                    errors.append(f"{qlabel}单选题至少需要两个 options")
                if not isinstance(q.get("answer"), int) or not 0 <= q["answer"] < len(options or []):
                    errors.append(f"{qlabel}单选题 answer 必须是有效选项下标")
            elif qtype == "multiple_choice":
                answers = q.get("answers")
                if not isinstance(answers, list) or not answers:
                    errors.append(f"{qlabel}多选题缺少 answers")
            elif qtype == "judgment":
                if not isinstance(q.get("answer"), bool):
                    errors.append(f"{qlabel}判断题 answer 必须是 true/false")
            elif qtype == "calculation":
                items = q.get("items")
                if items is not None and (not isinstance(items, list) or not items):
                    errors.append(f"{qlabel}计算题 items 必须是非空数组")
            elif qtype in {"short_answer", "analysis"} and not str(q.get("reference") or "").strip():
                errors.append(f"{qlabel}主观题缺少 reference 参考答案")

        if total_points > 0 and not math.isclose(points_sum, total_points, rel_tol=1e-9, abs_tol=1e-6):
            errors.append(f"{label}题目分值合计 {points_sum:g} 与 totalPoints {total_points:g} 不一致")
        return errors

    # ---------------- 导入 ----------------

    def import_package(
        self,
        manifest: dict,
        asset_files: Optional[dict[str, bytes]] = None,
        library_id: str = "",
    ) -> dict:
        errors = self.validate(manifest)
        if errors:
            raise ValueError("课程包校验失败: " + "; ".join(errors))

        asset_files = asset_files or {}
        package_id = manifest.get("id") or gen_id()
        collections = manifest.get("folders", manifest.get("collections", [])) or []

        # 目标库
        created_library = False
        if library_id:
            lib = self.store.get_library(library_id)
        else:
            lib_name = (manifest.get("library") or {}).get("name") or manifest["name"]
            lib = self.store.create_library(lib_name, (manifest.get("library") or {}).get("description", ""))
            created_library = True

        # 若已有同 packageId 的课程则在新内容完整落盘后替换。
        # 不能先删旧课程：新包在创建文档/小节时若遇到磁盘或数据异常，
        # 旧版本应继续可用，避免一次失败更新造成课程丢失。
        existing = [
            col for col in lib.get("folders", lib.get("collections", []))
            if col.get("packageId") == package_id
        ]

        created = []

        def rollback_created() -> None:
            """清理本次导入的集合与资产，绝不触碰旧版本。"""
            for item in created:
                try:
                    self.store.delete_folder(item["collectionId"])
                except Exception:
                    pass
                shutil.rmtree(self.assets_dir / item["collectionId"], ignore_errors=True)
            if not library_id and created_library:
                try:
                    self.store.delete_library(lib["id"])
                except Exception:
                    pass

        try:
            tree_collections = [
                {
                    "name": col_data["name"],
                    "kind": col_data.get("kind", "course"),
                    "description": col_data.get("description", ""),
                    "author": col_data.get("author", manifest.get("author", "")),
                    "version": col_data.get("version", manifest.get("version", "1.0.0")),
                    "formatVersion": manifest.get("formatVersion", FORMAT_VERSION),
                    "documents": col_data.get("documents", []),
                }
                for col_data in collections
            ]
            # 单锁内一次性构建 manifest 的全部课程树并只落盘一次，避免多集合
            # 包按 collection 重复解析/重写整库，造成 O(collection²) 写放大。
            folders = self.store.create_folders_tree(
                lib["id"], tree_collections, package_id=package_id
            )
            created.extend(
                {"collectionId": folder["id"], "name": folder["name"]}
                for folder in folders
            )
        except Exception:
            # 中途失败回滚：清理本次已建内容，避免半导入残留脏数据。
            # 库是本流程新建且无其它内容时一并删除，否则仅删本次集合。
            rollback_created()
            raise

        # 资产落盘：按「各集合实际引用了哪些资产」分发到各自的 assets/<cid>/ 目录。
        #
        # 读取端是 GET /api/plugins/course/assets/{cid}/{file}（cid 为集合自己的 id），
        # 因此资产必须写进它所属集合的目录。此前无论包里有几个集合，资产一律写入
        # created[0] 的目录 —— 规范允许 collections 为数组，故多集合课程包中
        # 第二个及之后集合的交互块全部 404（页面白屏）。
        #
        # 分发规则（按可靠性排序）：
        #   1. manifest 显式声明每个集合的包内资产前缀（assetPrefix / assetDir）；
        #   2. 否则按交互块的 file 引用反查——把资产放到引用它的那个集合下；
        #   3. 再否则（无任何集合引用该资产）归入第一个集合，保持单集合包的旧行为。
        collections = manifest.get("folders", manifest.get("collections", [])) or []
        declared = [str(c.get("assetPrefix") or c.get("assetDir") or "").strip().strip("/")
                    for c in collections]
        declared = [p for p in declared if p]

        # 收集「集合下标 → 该集合引用到的资产相对路径」
        ref_by_index: dict[int, set[str]] = {}
        for idx, col_data in enumerate(collections):
            refs: set[str] = set()
            for doc_data in col_data.get("documents", []):
                for sec_data in doc_data.get("sections", []):
                    for block_data in sec_data.get("blocks", []):
                        f = block_data.get("file")
                        if isinstance(f, str) and f:
                            refs.add(f.replace("\\", "/").lstrip("./"))
            ref_by_index[idx] = refs

        # asset -> 目标集合下标
        owner: dict[str, int] = {}
        for idx, refs in ref_by_index.items():
            for f in refs:
                owner.setdefault(f, idx)

        try:
            for rel, content in asset_files.items():
                norm = str(rel).replace("\\", "/").lstrip("./")
                if declared:
                    # 规则 1：显式前缀最长匹配（支持多集合各自带目录前缀的包）
                    target_idx = 0
                    best = -1
                    for i, prefix in enumerate(declared):
                        if (norm == prefix or norm.startswith(prefix + "/")) and len(prefix) > best:
                            best, target_idx = len(prefix), i
                elif norm in owner:
                    # 规则 2：按引用反查所属集合
                    target_idx = owner[norm]
                else:
                    # 规则 3：无引用可依据（单集合包的老形态）→ 归入第一个集合
                    target_idx = 0

                col_dir = (self.assets_dir / created[target_idx]["collectionId"]).resolve()
                target = (col_dir / norm).resolve()
                if not _is_within(col_dir, target):
                    continue  # 防路径穿越：宁可跳过，也不写到集合目录之外
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
            self.store.invalidate_content_version_cache()
        except Exception:
            # 资产落盘失败也必须回滚新版本，否则会留下无资产/半资产课程；旧版本保留。
            rollback_created()
            raise

        # 新集合及其资产均已写入后，最后删除旧版本；若前面的任何步骤失败，
        # 旧版本仍保留，用户可以安全重试导入。
        for old in existing:
            self.store.delete_folder(old["id"])
            # 新版本已完整落盘后才回收旧集合资产。只删除 assets_dir 内的旧 cid，
            # 防止异常 packageId/路径把回收范围扩到目录外。
            old_assets = (self.assets_dir / old["id"]).resolve()
            if _is_within(self.assets_dir.resolve(), old_assets):
                shutil.rmtree(old_assets, ignore_errors=True)

        return {"libraryId": lib["id"], "imported": created, "packageId": package_id}

    def import_zip_bytes(self, data: bytes, library_id: str = "") -> dict:
        if len(data) > MAX_COURSE_ZIP_BYTES:
            raise ValueError(f"课程包压缩后超过上限 {MAX_COURSE_ZIP_BYTES // (1024 * 1024)} MB")
        try:
            zf = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile:
            raise ValueError("不是有效的 zip 课程包")
        with zf:
            infos = zf.infolist()
            files = [info for info in infos if not info.is_dir()]
            if len(files) > MAX_ZIP_ENTRIES:
                raise ValueError(f"课程包文件数超过上限 {MAX_ZIP_ENTRIES}")
            manifest_names = [info for info in files if info.filename.endswith("manifest.json")]
            if not manifest_names:
                raise ValueError("课程包缺少 manifest.json")
            manifest_info = manifest_names[0]
            if manifest_info.file_size > MAX_MANIFEST_BYTES:
                raise ValueError("manifest.json 解压后过大")
            try:
                manifest_bytes = _read_zip_entry_limited(zf, manifest_info, MAX_MANIFEST_BYTES)
                manifest = json.loads(manifest_bytes.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ValueError("manifest.json 不是有效的 UTF-8 JSON") from exc

            assets: dict[str, bytes] = {}
            total_uncompressed = 0
            for info in files:
                if info is manifest_info or info.filename.endswith("manifest.json"):
                    continue
                if info.file_size > MAX_SINGLE_ASSET_BYTES:
                    raise ValueError(f"课程包资产 {info.filename} 解压后过大")
                try:
                    content = _read_zip_entry_limited(zf, info, MAX_SINGLE_ASSET_BYTES)
                except RuntimeError as exc:
                    raise ValueError(f"无法读取课程包资产 {info.filename}") from exc
                total_uncompressed += len(content)
                if total_uncompressed > MAX_UNCOMPRESSED_TOTAL_BYTES:
                    raise ValueError(
                        f"课程包解压总大小超过上限 "
                        f"{MAX_UNCOMPRESSED_TOTAL_BYTES // (1024 * 1024)} MB"
                    )
                assets[info.filename] = content
        return self.import_package(manifest, assets, library_id)

    # ---------------- MetaPilot 文件（.mpf）导入 / 导出 ----------------

    def import_mpf(self, text: str, library_id: str = "") -> dict:
        """导入 .mpf 文本：doc → 课程/库；canvas → 图表集合。返回含 unresolved 未解析项。"""
        parsed = mpf_service.parse_mpf(text)
        if not parsed["ok"]:
            raise ValueError("; ".join(parsed["errors"]))
        if parsed["type"] == "doc":
            content = parsed["content"]
            manifest = {
                "formatVersion": parsed["meta"]["formatVersion"] or 1,
                "id": f"mpf-{gen_id()}",
                "name": parsed["meta"]["name"] or "导入的内容",
                "author": parsed["meta"]["author"] or "",
                "version": parsed["meta"]["version"] or "1.0.0",
                "description": parsed["meta"]["description"] or "",
                "library": content["library"] or {"name": parsed["meta"]["name"] or "导入的库", "description": ""},
                "collections": content.get("folders", content.get("collections", [])),
            }
            result = self.import_package(manifest, {}, library_id=library_id)
            result["type"] = "doc"
            result["unresolved"] = parsed["unresolved"]
            return result

        if parsed["type"] == "canvas":
            content = parsed["content"]
            if library_id:
                lib = self.store.get_library(library_id)
            else:
                lib = self.store.create_library("图表", "导入的 .canvas / .mpf 图表")
            col = self.store.create_folder(lib["id"], {
                "name": parsed["meta"]["name"] or "未命名图表",
                "kind": "canvas",
                "description": "由 .mpf/.canvas 导入的图表",
            })
            self.store.update_folder(col["id"], {"canvas": content})
            return {
                "type": "canvas",
                "libraryId": lib["id"],
                "collectionId": col["id"],
                "name": col["name"],
                "unresolved": [],
            }
        raise ValueError(f"不支持的 .mpf 类型: {parsed['type']}")

    @staticmethod
    def canvas_json_to_mpf(data: dict, name: str = "") -> str:
        """把 JSON Canvas（.canvas 文件）内容转换为 .mpf canvas 文本（宽容解析）。"""
        return mpf_service.canvas_data_to_mpf_text(data, name=name)

    def export_collection_mpf(self, collection_id: str) -> str:
        """导出文档集为 .mpf：canvas → canvas 类型；其它 → doc 类型。"""
        for it in self.store.list_libraries():
            lib = self.store.get_library(it["id"])
            col = find_folder(lib, collection_id)
            if col is None:
                continue
            if col.get("kind") == "canvas":
                return mpf_service.serialize_mpf({
                    "type": "canvas",
                    "name": col["name"],
                    "description": col.get("description", ""),
                    "canvas": col.get("canvas", {"nodes": [], "edges": []}),
                })
            return mpf_service.serialize_mpf({
                "type": "doc",
                "name": col["name"],
                "description": col.get("description", ""),
                "author": col.get("author", ""),
                "version": col.get("version", "1.0.0"),
                "folders": [col],
            })
        raise KeyError(f"文件夹不存在: {collection_id}")

    def export_library_mpf(self, library_id: str) -> str:
        """导出整个库为 .mpf（doc 类型）。"""
        lib = self.store.get_library(library_id)
        return mpf_service.serialize_mpf({
            "type": "doc",
            "id": lib["id"],
            "name": lib["name"],
            "description": lib.get("description", ""),
            "folders": lib.get("folders", lib.get("collections", [])),
        })

    # ---------------- Markdown / Obsidian 笔记导入 ----------------
    def import_markdown(self, text: str, filename: str, library_id: str = "", collection_id: str = "") -> dict:
        """将 markdown 文件导入为 文档（章节），二级及以上标题为 小节（知识点）。

        每个小节的正文内容保存为一个 markdown 块；一级标题优先作为文档名。
        """
        doc_name = filename
        lines = text.splitlines()
        sections: list[dict] = []
        current_name = "概述"
        current_lines: list[str] = []
        has_h1 = False

        def flush():
            content = "\n".join(current_lines).strip()
            if content:
                sections.append({"name": current_name, "content": content})

        for line in lines:
            m = re.match(r"^#\s+(.*)$", line)
            if m:
                has_h1 = True
                doc_name = m.group(1).strip() or filename
                continue
            m = re.match(r"^(#{2,6})\s+(.*)$", line)
            if m:
                flush()
                current_name = m.group(2).strip()
                current_lines = []
            else:
                current_lines.append(line)
        flush()

        # 目标库
        if library_id:
            lib = self.store.get_library(library_id)
        else:
            lib = self.store.create_library("笔记库", "导入的 Markdown / Obsidian 笔记")
        # 目标文档集（笔记集合）
        if collection_id:
            col = find_folder(lib, collection_id)
            if col is None:
                raise KeyError(f"文档集不存在: {collection_id}")
        else:
            col = self.store.create_folder(lib["id"], {
                "name": "我的笔记", "kind": "note", "description": "由 Markdown 导入",
            })
        doc = self.store.create_document(col["id"], {"name": doc_name, "docType": "note"})
        for sec in sections:
            s = self.store.create_section(doc["id"], {"name": sec["name"]})
            self.store.add_block(s["id"], {"type": "markdown", "content": sec["content"]})
        return {"libraryId": lib["id"], "collectionId": col["id"], "documentId": doc["id"], "sectionCount": len(sections)}

    # ---------------- 导出 ----------------

    def export_collection(self, collection_id: str) -> bytes:
        for it in self.store.list_libraries():
            try:
                lib = self.store.get_library(it["id"])
            except KeyError:
                continue
            for col in lib.get("folders", lib.get("collections", [])):
                if col["id"] != collection_id:
                    continue
                manifest = {
                    "formatVersion": FORMAT_VERSION,
                    "id": col.get("packageId") or col["id"],
                    "name": col["name"],
                    "author": col.get("author", ""),
                    "version": col.get("version", "1.0.0"),
                    "description": col.get("description", ""),
                    "kind": col.get("kind", "course"),
                    "folders": [col],
                }
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
                    zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
                    col_dir = self.assets_dir / collection_id
                    if col_dir.exists():
                        for p in col_dir.rglob("*"):
                            if p.is_file():
                                zf.writestr(p.relative_to(col_dir).as_posix(), p.read_bytes())
                return buf.getvalue()
        raise KeyError(f"课程不存在: {collection_id}")
