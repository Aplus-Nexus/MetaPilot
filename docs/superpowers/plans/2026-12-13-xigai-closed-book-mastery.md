# 习概闭卷冲刺课程与全真模拟 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付导论+第一至第十二章为主的习概闭卷课程，包含 585 道参考题训练、6 套全真模拟卷（交付硬下限 5 套）、真实后端判分与错题复盘，并部署到生产站点。

**Architecture:** 后端新增课程插件的考试定义校验、服务端判分、草稿/成绩存储和考试 API；客户端考试运行器作为课程交互资产通过同源 API 使用这些能力。课程包由可复现 Python 生成器从 2023 版教材、585 题参考题库、60 道以上教材化原创题和章节精讲构建。

**Tech Stack:** FastAPI, Pydantic v2, pytest, Python 3.11, React 19, TypeScript/Vite, self-contained HTML/CSS/JS, Electron/Chromium, Nginx, systemd.

**Spec:** `docs/superpowers/specs/2026-12-13-xigai-closed-book-mastery-design.md`

## Global Constraints

- 考试格式固定为 `30 单选 ×1 + 10 多选 ×2 + 20 判断 ×1 = 70`；课程另用百分制正确率表达 90+ 目标。
- 模拟卷默认 90 分钟；不得出现闭卷主观大题。
- 至少交付 5 套可用模拟卷；目标 6 套，发布前不足 5 套即失败。
- 主复习范围为导论+第一至第十二章；第十三至第十七章只做低成本兜底。
- 585 道第一至第十二章参考题必须全部接入；不得冒充广工往年原卷。
- 6 套模拟卷之间不得复用题目；至少 60 道模拟题必须是新编教材化题。
- 产品运行链路禁止 mock；测试替身只能存在于隔离单元测试。
- 90+ 闸门必须来自真实答题与真实模拟成绩。
- 每个独立功能完成测试后提交一次；不提交其他 agent 的截图与无关改动。
- 线上部署目录固定为 `/www/wwwroot/metapilot`。

---

### Task 1: 设计文档与实施计划

**Files:**
- Create: `docs/superpowers/specs/2026-12-13-xigai-closed-book-mastery-design.md`
- Create: `docs/superpowers/plans/2026-12-13-xigai-closed-book-mastery.md`

**Interfaces:**
- Consumes: 用户确认的考试格式、范围、5 套硬下限。
- Produces: 本 spec 和 plan，后续任务以其为验收依据。

- [ ] **Step 1: 自检 spec**

Run: `rg -n "TODO|TBD|360 道原创|填空 \\+ 20" docs/superpowers/specs/2026-12-13-xigai-closed-book-mastery-design.md`

Expected: 无输出；若有旧方案残留，立即修正。

- [ ] **Step 2: 自检 plan**

Run: `rg -n "TODO|TBD|Similar to Task|appropriate error handling" docs/superpowers/plans/2026-12-13-xigai-closed-book-mastery.md`

Expected: 无输出。

- [ ] **Step 3: 提交**

```bash
git add docs/superpowers/specs/2026-12-13-xigai-closed-book-mastery-design.md docs/superpowers/plans/2026-12-13-xigai-closed-book-mastery.md
git commit -m "docs: 设计习概闭卷课程与至少五套全真模拟"
```

---

### Task 2: 考试判分与存储

**Files:**
- Create: `backend/app/storage/exams.py`
- Create: `backend/plugins/course/exam_service.py`
- Create: `backend/tests/test_course_exams.py`

**Interfaces:**
- Produces: `ExamStore(data_dir: str | Path)` with `get_draft(cid, exam_id)`, `save_draft(cid, exam_id, answers, remaining_sec)`, `clear_draft(cid, exam_id)`, `add_attempt(cid, exam_id, attempt)`, `list_attempts(cid, exam_id)`.
- Produces: `load_exam(assets_dir, collection_id, exam_id) -> dict`, `validate_exam(exam) -> list[str]`, `public_exam(exam) -> dict`, `grade_exam(exam, answers) -> dict`.

- [ ] **Step 1: 写失败测试**

在 `test_course_exams.py` 建立一个小型合法试卷，覆盖单选、多选、判断、空答、错答；断言：

```python
def test_grade_exam_scores_exact_answers():
    exam = _sample_exam()
    result = grade_exam(exam, {
        "S1": 0,
        "M1": [0, 2],
        "J1": 1,
    })
    assert result["score"] == 4
    assert result["sectionScores"][0]["score"] == 1
    assert result["sectionScores"][1]["score"] == 2
    assert result["sectionScores"][2]["score"] == 1


def test_grade_exam_multiple_requires_exact_set():
    exam = _sample_exam()
    result = grade_exam(exam, {"M1": [0]})
    assert result["score"] == 0
    assert "M1" in result["wrongQuestionIds"]
```

再写 `test_validate_exam_rejects_wrong_question_counts`、`test_exam_store_round_trips_draft_and_attempt`、`test_exam_store_recovers_from_corrupt_json`。

- [ ] **Step 2: 运行并确认 RED**

Run: `cd backend && python -m pytest tests/test_course_exams.py -v`

Expected: FAIL，原因分别是 `exam_service`/`ExamStore` 不存在。

- [ ] **Step 3: 实现最小代码**

- `ExamStore` 使用 `_read_json`、`_write_json` 和 `threading.Lock`；草稿覆盖，attempt 追加，最多保留 100 条。
- `exam_service.load_exam` 校验 `cid`/`examId` 安全字符并用 `Path.resolve()` 防止路径逃逸。
- `validate_exam` 校验 30/10/20、每题形状、原始总分 70 分、题号唯一、答案合法。
- `grade_exam` 严格集合比较多选，输出 `score`、`totalPoints`、`sectionScores`、`chapterScores`、`wrongQuestionIds`、`questionResults`。
- `public_exam` 删除 `answer`、`answers`、`explanation`。

- [ ] **Step 4: 运行 GREEN**

Run: `cd backend && python -m pytest tests/test_course_exams.py -v`

Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add backend/app/storage/exams.py backend/plugins/course/exam_service.py backend/tests/test_course_exams.py
git commit -m "feat(course): 新增全真模拟考试判分与成绩存储"
```

---

### Task 3: 考试 API 与插件注册

**Files:**
- Create: `backend/plugins/course/routes_exams.py`
- Create: `backend/tests/test_course_exam_api.py`
- Modify: `backend/plugins/course/__init__.py`
- Modify: `backend/plugins/course/plugin.json`

**Interfaces:**
- Consumes: Task 2 的 `ExamStore`、`load_exam`、`public_exam`、`grade_exam`。
- Produces: `/api/plugins/course/exams/{cid}/{examId}`、`/draft`、`/submit`、`/attempts`、`/{cid}/exam-summary`。

- [ ] **Step 1: 写失败 API 测试**

测试使用真实 `CourseImporter` 导入包含 `exams/mock-01.json` 与考试运行器资产的 manifest；替换 `app.state.importer` 和 `app.state.exams` 到临时目录，验证：

```python
def test_exam_get_does_not_leak_answers(tmp_path):
    _seed_exam(tmp_path)
    r = client.get("/api/plugins/course/exams/cid-1/mock-01")
    assert r.status_code == 200
    assert "answer" not in json.dumps(r.json())
    assert "explanation" not in json.dumps(r.json())


def test_exam_submit_scores_and_persists_attempt(tmp_path):
    _seed_exam(tmp_path)
    payload = {"answers": {"S1": 0, "M1": [0, 2], "J1": 1}, "durationSec": 321}
    r = client.post("/api/plugins/course/exams/cid-1/mock-01/submit", json=payload)
    assert r.status_code == 200
    assert r.json()["attempt"]["score"] == 70
    history = client.get("/api/plugins/course/exams/cid-1/mock-01/attempts").json()
    assert len(history["attempts"]) == 1
```

另测草稿保存/恢复、未知题号 422、`../` 路径 404、summary 统计。

- [ ] **Step 2: 运行并确认 RED**

Run: `cd backend && python -m pytest tests/test_course_exam_api.py -v`

Expected: FAIL 404/导入失败，因为路由和 `app.state.exams` 尚未注册。

- [ ] **Step 3: 实现路由**

- `routes_exams.py` 使用 `request.app.state.exams` 和 `request.app.state.importer.assets_dir`。
- GET 返回公开试卷、草稿、最近一次 attempt 摘要。
- PUT draft 校验答案后保存，DELETE 清空。
- POST submit 校验、判分、保存 attempt、清空草稿、返回完整解析。
- GET attempts 返回历史。
- GET `exam-summary` 放在动态 `{examId}` 路由之前，避免被捕获。
- Pydantic 限制 `remainingSec`、`durationSec` 和答案 payload 大小。
- `CoursePlugin.register` 创建 `app.state.exams = ExamStore(DATA_DIR)` 并挂载 router。
- plugin 版本升一次，changelog 写明全真模拟考试能力。

- [ ] **Step 4: 运行 GREEN 与课程回归**

Run: `cd backend && python -m pytest tests/test_course_exam_api.py tests/test_importer.py tests/test_multi_collection_assets.py -v`

Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add backend/plugins/course/routes_exams.py backend/tests/test_course_exam_api.py backend/plugins/course/__init__.py backend/plugins/course/plugin.json
git commit -m "feat(course): 接通模拟考试草稿交卷与历史成绩 API"
```

---

### Task 4: 课程仓库、参考题库解析与生成器

**Files:**
- Create: `courses/xigai-101-closed-book/` as a separate Git repository
- Create: `courses/xigai-101-closed-book/docs/source-export/exercise.md`
- Create: `courses/xigai-101-closed-book/docs/source-export/answer.md`
- Create: `courses/xigai-101-closed-book/scripts/reference_bank.py`
- Create: `courses/xigai-101-closed-book/scripts/build_course.py`
- Create: `courses/xigai-101-closed-book/tests/test_build_course.py`

**Interfaces:**
- Produces: `parse_reference(exercise_text: str, answer_text: str) -> list[ReferenceQuestion]`.
- Produces: `build_reference_documents(questions) -> list[dict]` with first 12 chapters only.
- Consumes: `.xigai/xi-101-export.zip` 内容作为源文件副本。

- [ ] **Step 1: 初始化课程仓库并复制真实源文件**

```bash
mkdir -p courses/xigai-101-closed-book/docs/source-export
cp .xigai/work/xi-bank/exercise.md courses/xigai-101-closed-book/docs/source-export/
cp .xigai/work/xi-bank/answer.md courses/xigai-101-closed-book/docs/source-export/
cd courses/xigai-101-closed-book
git init
```

- [ ] **Step 2: 写失败解析测试**

```python
def test_reference_bank_has_all_690_and_focused_585():
    questions = parse_reference(EXERCISE.read_text(encoding="utf-8"),
                                ANSWER.read_text(encoding="utf-8"))
    assert len(questions) == 690
    assert len({q.source_id for q in questions}) == 690
    assert len([q for q in questions if q.chapter_index <= 12]) == 585
    assert all(q.answer_indexes and q.explanation for q in questions)


def test_focused_documents_have_native_question_blocks():
    docs = build_reference_documents(parse_reference(...))
    blocks = [b for d in docs for s in d["sections"] for b in s["blocks"]]
    assert len(blocks) == 585
    assert all(b["type"] in {"single_choice", "multiple_choice"} for b in blocks)
```

- [ ] **Step 3: 运行 RED**

Run: `cd courses/xigai-101-closed-book && python -m pytest tests/test_build_course.py -v`

Expected: FAIL，解析函数不存在。

- [ ] **Step 4: 实现解析器与 manifest 生成骨架**

- 用正则解析 `**(CxLyQz)**` 题号、题干、选项和答案块。
- 判断题转 `single_choice`，`options=["对","错"]`。
- 多选转 `multiple_choice`，答案字母转零基下标集合。
- 保留 `sourceId`、`sourceKind="reference-bank"`、`explanation`。
- 只生成第一至第十二章（C0–C12）585 题。
- 构建 `manifest.json` 时同时写入导航、章节和模拟卷占位；脚本先在临时文件生成，全部校验通过后再原子替换，失败不留下半成品。
- 课程简介明确“参考题库，非广工原卷”。

- [ ] **Step 5: 运行 GREEN**

Run: `cd courses/xigai-101-closed-book && python -m pytest tests/test_build_course.py -v`

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add docs/source-export scripts tests manifest.json README.md
git commit -m "feat: 接入585道前12章参考题并建立课程生成器"
```

---

### Task 5: 客户端考试运行器与学习驾驶舱

**Files:**
- Create: `courses/xigai-101-closed-book/interactives/exam_runner.html`
- Create: `courses/xigai-101-closed-book/interactives/study_cockpit.html`
- Create: `courses/xigai-101-closed-book/tests/test_static_contracts.py`

**Interfaces:**
- Consumes: Task 3 的真实 API。
- Produces: iframe 自包含考试页面；从 URL 解析 `cid`，从查询参数或 data 属性解析 `examId`。

- [ ] **Step 1: 写失败静态契约测试**

```python
def test_exam_runner_contracts():
    html = (ROOT / "interactives/exam_runner.html").read_text(encoding="utf-8")
    assert "/api/plugins/course/exams/" in html
    assert "submit" in html
    assert "draft" in html
    assert "setInterval" in html
    assert "remainingSec" in html
```

- [ ] **Step 2: 运行 RED**

Run: `cd courses/xigai-101-closed-book && python -m pytest tests/test_static_contracts.py -v`

Expected: FAIL，HTML 不存在。

- [ ] **Step 3: 实现考试运行器**

- 解析 `location.pathname` 的 `/assets/{cid}/interactives/exam_runner.html`，解析 `?examId=mock-01`。
- GET 试卷，恢复 draft；渲染单选、多选、判断。
- 倒计时显示，剩余 ≤5 分钟变红；到 0 自动交卷。
- 每次作答和每 10 秒调用 PUT draft；网络错误显示错误状态，不伪造成绩。
- 交卷后展示总分、题型/章节得分、错题和逐题解析。
- 历史成绩从 GET attempts 读取。
- 窄屏答题卡可折叠，无横向滚动。

- [ ] **Step 4: 实现学习驾驶舱**

- 调用 `exam-summary` 获取 6 套成绩。
- 调用现有 `/progress/{cid}` 与 `/answers/{cid}` 获取学习进度。
- 显示 6 套完成情况、至少 3 套 ≥90、最近一套 ≥90、参考题 95% 目标。
- 所有数字来自真实 fetch，失败态明确提示。

- [ ] **Step 5: 运行 GREEN**

Run: `cd courses/xigai-101-closed-book && python -m pytest tests/test_static_contracts.py -v`

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add interactives tests/test_static_contracts.py
git commit -m "feat: 新增真实后端的模拟考试运行器与冲刺驾驶舱"
```

---

### Task 6: 六套模拟卷与教材化原创题

**Files:**
- Create: `courses/xigai-101-closed-book/data/original_questions.json`
- Create: `courses/xigai-101-closed-book/scripts/mock_builder.py`
- Modify: `courses/xigai-101-closed-book/scripts/build_course.py`
- Modify: `courses/xigai-101-closed-book/tests/test_build_course.py`
- Create: `courses/xigai-101-closed-book/exams/mock-01.json` … `mock-06.json`

**Interfaces:**
- Consumes: 585 题解析结果、`original_questions.json`。
- Produces: 6 个 exam JSON，每个 30/10/20、原始总分 70 分、90 分钟。

- [ ] **Step 1: 写失败题量与唯一性测试**

```python
def test_six_mock_exams_are_full_and_unique():
    exams = [json.loads((ROOT / f"exams/mock-{i:02d}.json").read_text(encoding="utf-8"))
             for i in range(1, 7)]
    assert len(exams) >= 5
    ids = []
    for exam in exams:
        sections = {s["type"]: s for s in exam["sections"]}
        assert len(sections["single_choice"]["questions"]) == 30
        assert len(sections["multiple_choice"]["questions"]) == 10
        assert len(sections["judgment"]["questions"]) == 20
        assert sum(len(s["questions"]) * s["pointsPerQuestion"] for s in exam["sections"]) == 70
        ids.extend(q["id"] for s in exam["sections"] for q in s["questions"])
    assert len(ids) == len(set(ids)) == 360
```

另断言至少 60 题 `origin="textbook-original"`，且每题 `explanation` 含“教材”或章节依据。

- [ ] **Step 2: 运行 RED**

Run: `cd courses/xigai-101-closed-book && python -m pytest tests/test_build_course.py -v`

Expected: FAIL，`exams/mock-01.json` 不存在。

- [ ] **Step 3: 编写 60 道以上教材化原创题**

- 每题字段：`id/chapter/page/stem/options/answers/explanation/origin`。
- 重点覆盖导论+第一至第十二章的高频定语、清单、时间节点和原文判断。
- 判断题写 `answers=[0]` 或 `[1]`，多选题至少两个答案。
- 每套固定 5 道原创单选、3 道原创多选、2 道原创判断。
- 其余 50 题从对应章节的 585 题中按题型和难度选取；6 套不重复使用同题。
- 每套最多 2 题来自第十三至第十七章兜底范围。

- [ ] **Step 4: 实现 mock_builder**

- 按章节配额分配单选、多选、判断。
- 稳定排序并做确定性重排，生成可复现的 6 套卷。
- 校验每套分数、题量、跨卷 ID 唯一。
- 将 exam JSON 写入 `exams/`。
- 生成器输出每套章节分布统计，便于审题。

- [ ] **Step 5: 运行 GREEN**

Run: `cd courses/xigai-101-closed-book && python -m pytest tests/test_build_course.py -v && python scripts/build_course.py --exercise docs/source-export/exercise.md --answer docs/source-export/answer.md --out .`

Expected: PASS；打印 `mocks=6 questions=585 originalMockQuestions>=60`。

- [ ] **Step 6: 提交**

```bash
git add data/original_questions.json scripts/mock_builder.py scripts/build_course.py tests/test_build_course.py exams
git commit -m "feat: 生成六套全真模拟卷与教材化原创题"
```

---

### Task 7: 章节精讲、易混矩阵与兜底速览

**Files:**
- Create: `courses/xigai-101-closed-book/scripts/study_content.py`
- Create: `courses/xigai-101-closed-book/interactives/confusion_matrix.html`
- Modify: `courses/xigai-101-closed-book/scripts/build_course.py`
- Modify: `courses/xigai-101-closed-book/tests/test_build_course.py`

**Interfaces:**
- Consumes: 教材 OCR 章节页码与用户重点笔记。
- Produces: 导论+12 章学习文档、13–17 章速览、跨章易混矩阵、90+ 导航。

- [ ] **Step 1: 写失败内容覆盖测试**

```python
def test_manifest_covers_focus_and_fallback_chapters():
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    names = [d["name"] for c in manifest["collections"] for d in c["documents"]]
    for i in range(13):
        assert any(n.startswith("导论") if i == 0 else n.startswith(f"第{i}章") for n in names)
    assert any("第十三至第十七章" in n for n in names)
    assert any("全真模拟" in n for n in names)
```

- [ ] **Step 2: 运行 RED**

Run: `cd courses/xigai-101-closed-book && python -m pytest tests/test_build_course.py::test_manifest_covers_focus_and_fallback_chapters -v`

Expected: FAIL，章节精讲尚未生成。

- [ ] **Step 3: 写章节精讲内容**

每章至少包含：

- 教材结构与页码。
- 5–10 个原文锚点。
- “最/首要/根本/关键/本质/第一”辨析。
- 单选、多选、判断各自易错提醒。
- 3–5 个关页复述题与参考答案。
- 本章高频清单和跨章关联。

第十三至第十七章合并为一份速览，不做长篇精讲。

- [ ] **Step 4: 实现易混矩阵交互**

覆盖用户提供的核心易混项，支持按章节/关键词筛选、翻卡自测、隐藏答案，不依赖外部资源。

- [ ] **Step 5: 生成 manifest 并运行 GREEN**

Run: `cd courses/xigai-101-closed-book && python -m pytest tests/test_build_course.py -v && python scripts/build_course.py --exercise docs/source-export/exercise.md --answer docs/source-export/answer.md --out .`

Expected: PASS；manifest 包含全部精讲、参考题、6 套模拟和兜底文档。

- [ ] **Step 6: 提交**

```bash
git add scripts/study_content.py scripts/build_course.py interactives/confusion_matrix.html tests manifest.json
git commit -m "feat: 补齐前12章精讲跨章易混矩阵与17章兜底"
```

---

### Task 8: 独立校验、真实导入与浏览器验收

**Files:**
- Create: `courses/xigai-101-closed-book/scripts/validate_course.py`
- Create: `courses/xigai-101-closed-book/README.md`
- Modify: `courses/xigai-101-closed-book/tests/test_build_course.py`
- Maybe Modify: `backend/plugins/course/*` only if real integration finds a bug.

**Interfaces:**
- Consumes: 全部课程包与后端 API。
- Produces: 可部署课程 zip、验证报告、浏览器证据。

- [ ] **Step 1: 实现独立校验器**

校验：

- 585 题全部出现且题号唯一。
- 6 套模拟卷存在；至少 5 套通过完整校验。
- 每套 30/10/20、原始总分 70 分。
- 360 个模拟题 ID 跨卷唯一。
- 所有答案、解析、选项合法。
- 所有资产路径存在。
- `CourseImporter.validate(manifest)` 无错误。

- [ ] **Step 2: 运行校验**

Run:

```bash
cd courses/xigai-101-closed-book
python scripts/build_course.py --exercise docs/source-export/exercise.md --answer docs/source-export/answer.md --out .
python scripts/validate_course.py --package .
python -m pytest -v
```

Expected: 全部成功，打印 `mocks=6`、`reference=585`、`examQuestions=360`。

- [ ] **Step 3: 真实后端导入**

使用临时数据目录 `CourseImporter.import_package` 导入整个包；断言 585 个题目块、6 个 exam 资产、考试运行器资产存在。

- [ ] **Step 4: 启动真实后端与浏览器验收**

启动后端使用非阻塞后台进程，验证：

- 考试 GET 不泄漏答案。
- 草稿保存后刷新可恢复。
- 交卷后分数、错题、解析正确。
- 历史成绩增加。
- 考试运行器桌面和 390px 窄屏都无白屏/横向溢出。
- 5 套以上模拟卷可打开。

- [ ] **Step 5: 提交验收脚本、README 与修复**

```bash
git add scripts/validate_course.py README.md tests
git commit -m "test: 完成习概课程包全量校验与真实导入验收"
```

---

### Task 9: 生产部署与最终验收

**Files:**
- Modify: `core/deploy/README.md` only if actual behavior changes.
- Modify: `core/backend/plugins/course/plugin.json` only if final version needs bump.
- Runtime: `/www/wwwroot/metapilot`

**Interfaces:**
- Consumes: 已提交的 core 与课程包。
- Produces: `https://mp.yunchengai.site` 上真实可用课程。

- [ ] **Step 1: 完整回归**

Run:

```bash
cd backend && python -m pytest -v
cd ../client && npm run build
cd ../courses/xigai-101-closed-book && python scripts/validate_course.py --package .
```

Expected: 后端全绿、前端构建成功、课程校验成功。

- [ ] **Step 2: 部署**

在隔离子 agent 中运行非阻塞部署，避免阻塞主线程：

```bash
cd core
SSH_HOST=106.53.163.170 SSH_PORT=22 SSH_USER=root bash deploy/scripts/deploy.sh
```

- [ ] **Step 3: 生产真实请求验收**

- 从服务器 `shared/.env` 读取真实站点口令，不把口令写进提交。
- 登录成功。
- 课程 `xigai-101-closed-book` 可见。
- 6 个 `exams/mock-XX.json` 可通过课程 API 加载。
- 至少 5 套在浏览器中完整打开。
- 草稿、交卷、历史与解析链路在生产可用。
- 记录公开 URL，不向用户回显密码；如用户明确要求再单独说明访问方式。

- [ ] **Step 4: 提交部署修正**

如出现真实环境 bug，先写回归测试，再修复并单独提交：

```bash
git add <修复文件>
git commit -m "fix(deploy): 修正习概模拟考试上线链路"
```

---

## Execution Notes

- 课程仓库与 core 仓库分别提交。
- 后端长进程、浏览器服务和部署均用后台进程或隔离子 agent。
- 如果本轮只能完成部分任务，优先保证 Task 2/3/4/6：至少 5 套全真模拟先达到可验证状态；随后继续 Task 5/7/8/9。
- 最终必须实际验证至少 5 套模拟卷，而不能只凭 manifest 声称存在。