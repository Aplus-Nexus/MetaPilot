import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link, useNavigate, useParams } from "react-router-dom"
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  Circle,
  Link2,
  ListTree,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from "lucide-react"
import { toast } from "@/lib/toast"

import { useT } from "@/i18n"
import { api, type Folder, type Progress, type Section } from "@/lib/api"
import { cn } from "@/lib/utils"
import { resolveRefTarget } from "@/lib/tree"
import { usePluginEnabled } from "@/stores/plugins"
import { useSettingsStore, READER_FONT_SIZE_OPTIONS } from "@/stores/settings"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { PageError, PageNotFound } from "@/components/layout/AsyncState"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { OutlineNav } from "@/components/learn/OutlineNav"
import { BlockRenderer } from "@/components/learn/BlockRenderer"
import { TimedQuizProvider } from "@/components/learn/timed/TimedQuizProvider"
import { AskAiPanel } from "@/components/learn/AskAiPanel"
import { AnswerProvider, useAnswerCtx } from "@/components/learn/answers/AnswerProvider"

/** 需要作答的题目块类型（决定「读完且做完」判定与导航答题进度环）。 */
const QUESTION_TYPES = new Set([
  "single_choice",
  "multiple_choice",
  "fill_blank",
  "short_answer",
  "exam",
])

export default function LearnPage() {
  const { cid, sid } = useParams()
  const navigate = useNavigate()
  const t = useT()
  const [col, setCol] = useState<Folder | null>(null)
  const [progress, setProgress] = useState<Progress | null>(null)
  // 加载错误：后端不可达/404 时给出可重试的失败页，而非永久骨架屏
  const [loadError, setLoadError] = useState<string | null>(null)
  // 「标记学完」提交锁：防止连点产生重复 completedSections 条目
  const doneBusyRef = useRef(false)
  const startRef = useRef(Date.now())
  const courseEnabled = usePluginEnabled("course")

  // ---- 小节阅读进度（页面滑动比例）与"滑到底部 + 题目做完自动标记学完" ----
  const viewportRef = useRef<HTMLDivElement>(null)
  const [readRatio, setReadRatio] = useState(0)
  const autoCompletedRef = useRef(false)
  // 本小节已作答题数（由 AnswerProvider 上报，驱动「全部做完」判定与导航进度）
  const [answeredCount, setAnsweredCount] = useState(0)
  // 左栏大纲滚动视口：传给 OutlineNav 以便切换小节时把当前项滚动到可见处
  const outlineRef = useRef<HTMLDivElement>(null)
  // 答题进度（由 SectionBody 上报）：供左栏大纲底部悬浮工具条渲染。
  // docked=false 表示顶部工具条已滚出视口，此时在左下角浮出紧凑版。
  const [quizBar, setQuizBar] = useState<{ total: number; answered: number; pct: number; docked: boolean } | null>(null)
  const [resetConfirming, setResetConfirming] = useState(false)
  const resetRequestRef = useRef(0)
  // 全屏阅读：隐藏左栏大纲，正文占满窗口（Esc 退出，见下 useEffect）
  const [readerMode, setReaderMode] = useState(false)
  // 窄屏（< lg）大纲抽屉的开关：桌面端左栏常驻；手机/平板上收进抽屉，
  // 切换小节后自动关闭，保证点完目录立刻回到全宽正文。
  const [outlineOpen, setOutlineOpen] = useState(false)

  // 全屏阅读：Esc 退出。切小节时自动退回普通模式，避免在新章节里仍处于无导航状态。
  useEffect(() => {
    if (!readerMode) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setReaderMode(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [readerMode])
  useEffect(() => {
    setReaderMode(false)
  }, [sid])
  // 全屏阅读的本质：
  // 把 <html> 标上 reader-mode，index.css 里 .reader-mode 全局隐藏所有 chrome
  // （app header / sub-header / 底栏 / AskAi 浮动按钮）—— 这样跨组件协同
  // 不需要把它们接到状态里，比「逐一传 prop」更不易漏。
  useEffect(() => {
    const root = document.documentElement
    if (readerMode) root.classList.add("reader-mode")
    else root.classList.remove("reader-mode")
    return () => { root.classList.remove("reader-mode") }
  }, [readerMode])
  /** 接收 SectionBody 上报的答题进度。用 useCallback 固定引用，
   *  否则每次 setState 都会让下游 effect 再跑一遍，形成无意义循环。 */
  const handleQuizProgress = useCallback(
    (p: { total: number; answered: number; pct: number; docked: boolean }) => setQuizBar(p),
    [],
  )

  // ---- 左栏目录：可拖拽拉伸宽度 + 收起/展开（localStorage 记忆） ----
  const [navOpen, setNavOpen] = useState(() => localStorage.getItem("learn.navOpen") !== "0")
  const [navWidth, setNavWidth] = useState(() => {
    const w = Number(localStorage.getItem("learn.navWidth"))
    return Number.isFinite(w) && w >= 200 && w <= 520 ? w : 288
  })
  const navWidthRef = useRef(navWidth)
  navWidthRef.current = navWidth
  const resizeCleanupRef = useRef<(() => void) | null>(null)

  const closeNav = () => {
    localStorage.setItem("learn.navOpen", "0")
    setNavOpen(false)
  }
  const openNav = () => {
    localStorage.setItem("learn.navOpen", "1")
    setNavOpen(true)
  }
  const resizeNavWidth = (w: number) => setNavWidth(w)
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault()
    resizeCleanupRef.current?.() // 清理上一次未结束的拖拽
    const startX = e.clientX
    const startW = navWidthRef.current
    document.body.classList.add("select-none")
    const onMove = (ev: MouseEvent) => {
      resizeNavWidth(Math.min(520, Math.max(200, startW + (ev.clientX - startX))))
    }
    const onUp = () => {
      localStorage.setItem("learn.navWidth", String(navWidthRef.current))
      resizeCleanupRef.current?.()
    }
    const cleanup = () => {
      document.body.classList.remove("select-none")
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
      resizeCleanupRef.current = null
    }
    resizeCleanupRef.current = cleanup
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
  }
  // 组件卸载时移除拖拽监听，避免离开页面积累全局监听
  useEffect(() => () => resizeCleanupRef.current?.(), [])

  const load = useCallback(async () => {
    if (!cid) return
    setLoadError(null)
    let c: Folder
    try {
      c = await api.getFolder(cid)
    } catch (e) {
      setCol(null)
      setLoadError(e instanceof Error ? e.message : String(e))
      return
    }
    setCol(c)
    // 学习进度是课程插件能力（动态引入，核心页面不静态依赖插件模块）：课程类型才加载
    if (c.kind === "course" && courseEnabled) {
      void import("@/plugins/course/api").then((m) => m.getProgress(cid)).then(setProgress).catch(() => {})
    } else {
      setProgress(null)
    }
  }, [cid, courseEnabled])

  useEffect(() => {
    load()
  }, [load])

  // 学习时长统计（课程插件能力）：进入小节开始计时，离开时上报
  useEffect(() => {
    startRef.current = Date.now()
    return () => {
      const dur = Math.round((Date.now() - startRef.current) / 1000)
      if (dur >= 2 && cid && sid && col?.kind === "course" && courseEnabled) {
        void import("@/plugins/course/api")
          .then((m) => m.addSession({ collectionId: cid, sectionId: sid, durationSec: dur }))
          .catch(() => {})
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid, cid, col?.kind, courseEnabled])

  // 官方核心统计：文档访问（core 能力，与课程插件无关，始终上报）
  const visitRef = useRef<string>("")
  useEffect(() => {
    if (!cid || !sid || !col) return
    const doc = col.documents.find((d) => d.sections.some((s) => s.id === sid))
    if (!doc) return
    const visitKey = `${cid}:${doc.id}`
    if (visitRef.current === visitKey) return
    visitRef.current = visitKey
    api
      .statsCoreVisit({ collectionId: cid, documentId: doc.id, documentName: doc.name })
      .catch(() => {})
  }, [sid, cid, col])

  // 记录上次学习位置（课程插件能力）
  useEffect(() => {
    if (cid && sid && col?.kind === "course" && courseEnabled) {
      void import("@/plugins/course/api")
        .then((m) => m.setPosition(cid, currentDocId(sid) ?? "", sid))
        .catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cid, sid, col?.kind, courseEnabled])

  const flat = useMemo(() => {
    if (!col) return []
    return col.documents.flatMap((d) => d.sections.map((s) => ({ doc: d, section: s })))
  }, [col])

  const currentIndex = useMemo(
    () => flat.findIndex(({ section }) => section.id === sid),
    [flat, sid],
  )

  function currentDocId(targetSid: string): string | null {
    return flat.find(({ section }) => section.id === targetSid)?.doc.id ?? null
  }

  const current = flat[currentIndex]
  const prev = flat[currentIndex - 1]
  const next = flat[currentIndex + 1]

  // 小节引用其他文档：显示引用卡片并跳转
  const refTarget = useMemo(
    () => (col && current ? resolveRefTarget(col, current.section.refDocId) : null),
    [col, current],
  )

  const completedSet = useMemo(
    () => new Set(progress?.completedSections ?? []),
    [progress],
  )
  const isCompleted = sid ? completedSet.has(sid) : false
  const completedRef = useRef(completedSet)
  completedRef.current = completedSet

  // 课程类型依赖课程插件：禁用时仍可阅读（markdown 正常、题目/交互块显示原始数据），仅提示依赖。
  const isCourse = col?.kind === "course"
  const canTrack = isCourse && courseEnabled

  /** 当前小节需要作答的题目总数（用于「读到底部且全部做完」才自动标记学完）。 */
  const totalQuestions = useMemo(() => {
    if (!current) return 0
    return current.section.blocks.reduce((sum, b) => sum + questionUnits(b), 0)
  }, [current])

  /** 当前小节实时阅读进度（页面滑动比例 0~1），供目录圆圈显示部分进度。 */
  const readingProgress =
    canTrack && current && current.section.blocks.length > 0 ? { pct: readRatio } : undefined

  /** 自动标记学完：需同时满足「读到本节底部」与「本节题目全部作答」。 */
  async function markAutoComplete() {
    if (!cid || !sid || !canTrack) return
    if (completedRef.current.has(sid)) {
      autoCompletedRef.current = true
      return
    }
    if (autoCompletedRef.current) return
    // 本节有题目且尚未全部作答：先不标记，等用户做完后由答题回调或滚动再次触发
    if (totalQuestions > 0 && answeredCount < totalQuestions) return
    autoCompletedRef.current = true
    try {
      const { toggleCompleted } = await import("@/plugins/course/api")
      const r = await toggleCompleted(cid, sid)
      if (r.completed) {
        setProgress((p) =>
          p
            ? {
                ...p,
                completedSections: p.completedSections.includes(sid) ? p.completedSections : [...p.completedSections, sid],
              }
            : p,
        )
        toast.success(t("core.learn.autoCompleted"))
      } else {
        autoCompletedRef.current = false
      }
    } catch {
      autoCompletedRef.current = false
    }
  }

  /** 目录圆圈二次点击：清空该小节的完成进度（已完成则取消完成；当前小节同时清零实时阅读进度）。 */
  async function clearSection(sidToClear: string) {
    if (sidToClear === sid) {
      setReadRatio(0)
      autoCompletedRef.current = false
    }
    if (completedSet.has(sidToClear)) {
      try {
        const { toggleCompleted } = await import("@/plugins/course/api")
        await toggleCompleted(cid!, sidToClear)
        setProgress((p) =>
          p
            ? {
                ...p,
                completedSections: p.completedSections.filter((x) => x !== sidToClear),
              }
            : p,
        )
        toast.success(t("core.learn.clearedProgress"))
      } catch {
        /* 清空失败不阻断 */
      }
    }
  }

  /** 确认「重做本节」：递增重做信号（SectionContent 据此清后端作答并复位题目块）+ 清空实时阅读进度。 */
  function doResetSection() {
    resetRequestRef.current += 1
    setResetConfirming(false)
    setReadRatio(0)
    autoCompletedRef.current = false
  }

  async function toggleDone() {
    if (!cid || !sid || doneBusyRef.current) return
    // 提交锁 + 去重写入：防止连点往 completedSections 追加重复 id
    doneBusyRef.current = true
    try {
      const { toggleCompleted } = await import("@/plugins/course/api")
      const r = await toggleCompleted(cid, sid)
      setProgress((p) =>
        p
          ? {
              ...p,
              completedSections: r.completed
                ? p.completedSections.includes(sid)
                  ? p.completedSections
                  : [...p.completedSections, sid]
                : p.completedSections.filter((x) => x !== sid),
            }
          : p,
      )
      toast.success(r.completed ? t("core.learn.markedCompleted") : t("core.learn.unmarkedCompleted"))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("common.failed"))
    } finally {
      doneBusyRef.current = false
    }
  }

  function go(sectionId: string) {
    // 窄屏大纲抽屉：切换小节即收起，避免抽屉继续盖住正文
    setOutlineOpen(false)
    if (cid) navigate(`/learn/${cid}/${sectionId}`)
  }

  // 小节阅读进度：按页面滑动比例计算；滚动到页面底部附近且确实滚动过时才自动标记学完
  useEffect(() => {
    if (!canTrack || !current || !current.section.blocks.length) return
    const vp = viewportRef.current
    if (!vp) return
    setReadRatio(0)
    autoCompletedRef.current = false

    let frame = 0
    let lastRatio = -1
    const measure = () => {
      frame = 0
      const { scrollTop, clientHeight, scrollHeight } = vp
      // 页面滑动比例：视口底部到达文档顶部的位置占比（0~1）
      const ratio = Math.max(0, Math.min(1, scrollHeight > 0 ? (scrollTop + clientHeight) / scrollHeight : 1))
      // 只在千分位变化时提交 React 状态，滚动事件本身合并到下一帧
      const rounded = Math.round(ratio * 1000) / 1000
      if (rounded !== lastRatio) {
        lastRatio = rounded
        setReadRatio(rounded)
      }
      // 内容可滚动（确有滑动空间）且用户滚动到接近页面底部时就标记学完
      // （0.95 而非 1，容忍文章底部 padding，避免滚到内容末尾仍差几像素不触发）
      const scrollable = scrollHeight - clientHeight > 4
      if (scrollable && scrollTop > 0 && ratio >= 0.95) markAutoComplete()
    }
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(measure)
    }
    vp.addEventListener("scroll", onScroll, { passive: true })
    // 组件流渲染完成后的初始复查（校准初始比例，不满一屏时不会误标学完）
    const t0 = window.setTimeout(onScroll, 300)
    const t1 = window.setTimeout(onScroll, 1200)

    return () => {
      vp.removeEventListener("scroll", onScroll)
      if (frame) window.cancelAnimationFrame(frame)
      window.clearTimeout(t0)
      window.clearTimeout(t1)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cid, sid, canTrack, current?.section.id])

  // 本节题目全部做完时主动尝试标记学完（不要求用户再滚一次）：
  // 若已滚动到底部则立即标记；否则等待到底部后再由滚动回调触发。
  useEffect(() => {
    if (totalQuestions > 0 && answeredCount >= totalQuestions && readRatio >= 0.95) {
      void markAutoComplete()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answeredCount, totalQuestions, readRatio])
  const warnedRef = useRef(false)
  useEffect(() => {
    if (isCourse && !courseEnabled && !warnedRef.current) {
      warnedRef.current = true
      if (useSettingsStore.getState().showPluginWarnings) {
        toast.warning(t("core.learn.courseDisabledWarning"), {
          duration: 6000,
        })
      }
    }
  }, [t, isCourse, courseEnabled])

  if (loadError) {
    return <PageError message={loadError} onRetry={load} />
  }

  if (!col || currentIndex === -1) {
    // 已加载完但 sid 对不上任何小节（链接过期/小节已删）→ 明确的「不存在」态，而非骨架屏
    if (col) return <PageNotFound />
    return (
      <div className="mx-auto max-w-3xl space-y-4 px-4 py-6 sm:px-6 sm:py-8">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-64 w-full" />
      </div>
    )
  }

  return (
    <div
      // data-reader-container：全屏时这条 div 自己撑到 100dvh，
      // 免得各子元素按 flex 计算高度时还要把藏掉的 chrome 高度扣回去。
      data-reader-container
      className="flex h-[calc(100vh-var(--app-header-h))] supports-[height:100dvh]:h-[calc(100dvh-var(--app-header-h))]"
      // 把大纲宽度暴露为 CSS 变量：悬浮工具条据此让开左栏，避免遮挡目录
      style={{ "--learn-nav-w": navOpen ? `${navWidth}px` : "0px" } as React.CSSProperties}
    >
      {/* 左栏大纲：可拖拽拉伸、可收起/展开（收起后显示窄条恢复按钮） */}
      <aside
        style={navOpen ? { width: navWidth } : undefined}
        className={cn(
            "relative z-20 hidden min-h-0 shrink-0 flex-col border-r bg-card/50 lg:flex",
            !navOpen && "w-0 overflow-hidden border-r-0",
            // 全屏阅读时整栏隐藏，正文占满宽度
            readerMode && "!hidden",
          )}
      >
        <div className={cn("flex h-12 items-center gap-2 border-b pr-2", navOpen ? "pl-4" : "pl-0")}>
          {navOpen && <ListTree className="size-4 shrink-0 text-muted-foreground" />}
          {navOpen && <span className="min-w-0 flex-1 truncate text-sm font-medium">{col.name}</span>}
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            onClick={closeNav}
            title={t("core.learn.collapseNav")}
          >
            <PanelLeftClose className="size-4" />
          </Button>
        </div>
        {navOpen && (
          <>
            {/* 大纲区：可伸缩滚动；底部工具条 shrink-0 贴底，不随大纲一起滚走 */}
            <ScrollArea viewportRef={outlineRef} className="min-h-0 flex-1">
              <div className="p-3">
                <OutlineNav
                  folder={col}
                  currentSectionId={sid!}
                  completedSet={completedSet}
                  onNavigate={go}
                  readingProgress={readingProgress}
                  onClearSection={clearSection}
                scrollRef={outlineRef}
                />
              </div>
            </ScrollArea>

            {/* 底部固定区：答题进度 + 重做 + 全屏阅读。
                顶部工具条滚出视口时，悬浮版就出现在这里（属于大纲，不占用正文）。
                移动端改由大纲抽屉底部承载（OutlineFooter 为两处共用的组件）。 */}
            <OutlineFooter
              readerMode={readerMode}
              onToggleReader={() => setReaderMode((v) => !v)}
              quizBar={quizBar}
              resetConfirming={resetConfirming}
              onRequestReset={() => setResetConfirming(true)}
              onConfirmReset={doResetSection}
              onCancelReset={() => setResetConfirming(false)}
            />
            <div
              onMouseDown={startResize}
              role="separator"
              aria-orientation="vertical"
              aria-label={t("core.learn.resizeNav")}
              aria-valuenow={navWidth}
              aria-valuemin={200}
              aria-valuemax={520}
              tabIndex={0}
              // 键盘可达：左右方向键以 16px 步进调整，Shift 加速
              onKeyDown={(e) => {
                if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
                e.preventDefault()
                const step = e.shiftKey ? 48 : 16
                const delta = e.key === "ArrowRight" ? step : -step
                const w = Math.min(520, Math.max(200, navWidthRef.current + delta))
                setNavWidth(w)
                localStorage.setItem("learn.navWidth", String(w))
              }}
              className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none select-none transition-colors hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
              title={t("core.learn.resizeNav")}
            />
          </>
        )}
      </aside>
      {!navOpen && !readerMode && (
        <div className="hidden w-8 shrink-0 items-stretch border-r bg-card/50 lg:flex">
          <Button
            variant="ghost"
            size="icon"
            className="h-12 w-full rounded-none"
            onClick={openNav}
            title={t("core.learn.expandNav")}
          >
            <PanelLeftOpen className="size-4" />
          </Button>
        </div>
      )}

      {/* 主内容 */}
      {/* min-h-0 必需：flex 子项默认 min-height:auto，会被长内容撑高，
          导致整页一起长高、左栏的 h-[calc(100vh-56px)] 就跟着滚出视口。 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 顶部 sub-header
            窄屏紧凑：py-1 + h-10 行高 → 约 40px 总高；按钮 ≥44px（撑出 hit area）。
            这是「看不到正文」投诉里最大的一块隐性开销：sub-header 越矮，
            首屏可见正文越多。
            data-reader-hide：readerMode 时整条隐藏。*/}
        <div data-reader-hide className="flex h-10 items-center justify-between gap-1 border-b px-2 sm:h-auto sm:gap-2 sm:px-4 sm:py-2.5">
          <div className="flex min-w-0 items-center gap-0.5 sm:gap-2">
            {/* 窄屏大纲抽屉：< lg 才显示；全屏阅读时隐藏（正文需要全宽无干扰） */}
            <Sheet open={outlineOpen} onOpenChange={setOutlineOpen}>
              <SheetTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn("size-11 shrink-0 sm:size-9 lg:hidden", readerMode && "hidden")}
                  title={t("core.learn.expandNav")}
                >
                  <ListTree className="size-5 sm:size-4" />
                  <span className="sr-only">{t("core.learn.expandNav")}</span>
                </Button>
              </SheetTrigger>
              <SheetContent side="left" className="flex w-[min(20rem,88vw)] flex-col p-0">
                <SheetHeader className="border-b">
                  <SheetTitle className="truncate text-sm">{col.name}</SheetTitle>
                </SheetHeader>
                <ScrollArea viewportRef={outlineRef} className="min-h-0 flex-1">
                  <div className="p-3">
                    <OutlineNav
                      folder={col}
                      currentSectionId={sid!}
                      completedSet={completedSet}
                      onNavigate={go}
                      readingProgress={readingProgress}
                      onClearSection={clearSection}
                      scrollRef={outlineRef}
                    />
                  </div>
                </ScrollArea>
                {/* 与桌面左栏底部一致：全屏阅读开关 + 答题进度/重做（点完目录后抽屉关闭，这里是唯一入口） */}
                <OutlineFooter
                  readerMode={readerMode}
                  onToggleReader={() => setReaderMode((v) => !v)}
                  quizBar={quizBar}
                  resetConfirming={resetConfirming}
                  onRequestReset={() => setResetConfirming(true)}
                  onConfirmReset={doResetSection}
                  onCancelReset={() => setResetConfirming(false)}
                />
              </SheetContent>
            </Sheet>
            {/* 窄屏只显示返回图标（章节名面包屑在窄屏太挤，且学习者多
                用抽屉/底部「上一/下一」在章节间跳，回去到本文件夹用抽屉即可）。 */}
            <Link
              to={isCourse ? `/course/${cid}` : "/"}
              className="flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent/60 hover:text-foreground sm:hidden"
              title={t("core.learn.backToCourse")}
            >
              <ChevronLeft className="size-5" />
              <span className="sr-only">{t("core.learn.backToCourse")}</span>
            </Link>
            {/* 宽屏：返回 + 章节名（提供上下文） */}
            <Link
              to={isCourse ? `/course/${cid}` : "/"}
              className="hidden min-w-0 items-center gap-1 text-sm text-muted-foreground hover:text-foreground sm:flex"
            >
              <ChevronLeft className="size-4 shrink-0" />
              <span className="truncate">{current.doc.name}</span>
            </Link>
          </div>

          {/* 右侧：阅读工具（窄屏显示「A- / A+ / 全屏」三键；≥sm 仍走原来的「标记学完」）。
              把 readerMode 提到 sub-header 而非藏在抽屉里——
              「看不到正文穷」最直接的修复就是一键进入全屏阅读。 */}
          <ReaderToolbar
            className="sm:hidden"
            readerMode={readerMode}
            onToggleReader={() => setReaderMode((v) => !v)}
          />

          {canTrack ? (
            <Button
              variant={isCompleted ? "outline" : "default"}
              size="sm"
              onClick={toggleDone}
              className="hidden h-11 shrink-0 gap-1.5 sm:inline-flex sm:h-8"
            >
              {isCompleted ? <CheckCircle2 className="size-4" /> : <Circle className="size-4" />}
              {isCompleted ? t("core.learn.completed") : t("core.learn.markComplete")}
            </Button>
          ) : (
            <Badge variant="secondary" className="hidden shrink-0 sm:inline-flex">
              {t("core.learn.readingMode")}
            </Badge>
          )}
        </div>

        {/* 组件流 */}
        <ScrollArea viewportRef={viewportRef} className="min-h-0 flex-1">
          {/* 全屏阅读时放宽正文宽度（3xl -> 5xl），仍保留行宽上限以保证可读性
              窄屏 padding：左右各 3 (12px) 而非 4 (16px)——
              390 视口下每边省 4px = 全文共宽 8px，正文实际变宽；
              同时让 markdown-body 自身的 p-4/p-5 撑出舒适的「内文呼吸」，
              不会让文字贴到屏幕边缘。 */}
          <article
            className={cn(
              // 为左下角「问 AI」悬浮按钮预留底部滚动空间，避免最后一段正文被按钮遮住。
              "mx-auto space-y-5 px-3 pt-4 pb-20 sm:space-y-6 sm:px-6 sm:py-6",
              readerMode ? "max-w-5xl" : "max-w-3xl",
            )}
          >
            <header>
              <p className="text-xs font-medium uppercase tracking-wide break-words text-primary">
                {current.doc.name}
              </p>
              <h1 className="mt-1 text-xl font-semibold break-words sm:text-2xl">{current.section.name}</h1>
              <p className="mt-1 text-xs text-muted-foreground">
                {t(isCourse ? "core.learn.progressKnowledge" : "core.learn.progressDoc", {
                  pos: currentIndex + 1,
                  total: flat.length,
                })}
              </p>
            </header>

            {/* 小节引用其他文档：引用卡片 */}
            {refTarget && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 px-3 py-3 sm:px-4">
                <div className="flex min-w-0 items-center gap-2 text-sm">
                  <Link2 className="size-4 shrink-0 text-primary" />
                  <span className="min-w-0 break-words">
                    {t("core.learn.refToDoc", { name: refTarget.doc.name })}
                    {refTarget.section.name && <span className="text-muted-foreground">（{refTarget.section.name}）</span>}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-11 sm:h-8"
                  disabled={!refTarget.section.id}
                  onClick={() => refTarget.section.id && navigate(`/learn/${cid}/${refTarget.section.id}`)}
                >
                  {t("core.learn.gotoRefDoc")}
                </Button>
              </div>
            )}
            {/* 本节内容：包裹答题持久化 Provider（刷新不丢答案 + 支持重做） */}
            <TimedQuizProvider>
              <SectionContent
                cid={cid!}
                canTrack={canTrack}
                section={current.section}
                onAnswersChange={setAnsweredCount}
                onProgress={handleQuizProgress}
                resetSignal={resetRequestRef.current}
                onResetDone={() => {
                  setReadRatio(0)
                  autoCompletedRef.current = false
                }}
              />
            </TimedQuizProvider>
          </article>
        </ScrollArea>

        {/* 底部导航（safe-bottom 给手势条留白；窄屏按钮 ≥44px 触达）
            同样压低行高：h-12 (48px) 含 py 安全条，窄屏省 12px；按钮仍 44px。
            data-reader-hide：readerMode 时整条隐藏。 */}
        <div data-reader-hide className="safe-bottom flex h-12 shrink-0 items-center justify-between gap-2 border-t px-3 py-1 sm:px-4 sm:py-3">
          <Button
            variant="outline"
            size="sm"
            disabled={!prev}
            onClick={() => prev && go(prev.section.id)}
            className={cn("h-11 min-w-0 shrink sm:h-8", !prev && "invisible")}
          >
            <ArrowLeft className="size-4 shrink-0" />
            <span className="truncate">{t("core.learn.prevKnowledge")}</span>
          </Button>
          {canTrack ? (
            // 与顶部「标记学完」重复，窄屏隐藏以给上下两个按钮留足宽度
            <Button variant="ghost" size="sm" className="hidden h-11 sm:inline-flex sm:h-8" onClick={toggleDone}>
              {isCompleted ? t("core.learn.unmarkComplete") : t("core.learn.markCurrentComplete")}
            </Button>
          ) : null}
          <div className="flex min-w-0 shrink-0 items-center gap-1">
            {!canTrack && (
              <span className="shrink-0 text-xs text-muted-foreground">
                {currentIndex + 1} / {flat.length}
              </span>
            )}
            <AskAiPanel inline />
          </div>
          <Button
            size="sm"
            disabled={!next}
            onClick={() => next && go(next.section.id)}
            className={cn("h-11 min-w-0 shrink justify-end sm:h-8", !next && "invisible")}
          >
            <span className="truncate">{t("core.learn.nextKnowledge")}</span>
            <ArrowRight className="size-4 shrink-0" />
          </Button>
        </div>
      </div>

      {/* 全屏阅读：左栏已隐藏，退出入口固定在右上角（不依赖左栏，避免无处可退）
          data-reader-show：这是 readerMode 下唯一保留的 chrome，让用户永远能退出。 */}
      {readerMode && (
        <Button
          size="sm"
          variant="outline"
          data-reader-show
          onClick={() => setReaderMode(false)}
          className="fixed right-3 top-[calc(env(safe-area-inset-top)+0.5rem)] z-50 shadow-md sm:right-6 sm:top-6"
          title={t("core.learn.exitReader")}
        >
          <Minimize2 className="size-4" />
          {t("core.learn.exitReader")}
        </Button>
      )}

    </div>
  )
}

/** 答题进度（由 SectionBody 上报，供大纲底部固定区渲染）。 */
interface QuizBarState {
  total: number
  answered: number
  pct: number
  docked: boolean
}

/**
 * 大纲底部固定区：全屏阅读开关 + 答题进度 + 重做。
 *
 * 桌面端（≥ lg）渲染在左栏大纲底部 —— 顶部工具条滚出视口后的悬浮版就出现在这里
 * （属于大纲区域，不占用正文宽度）；移动端大纲收进抽屉，这里就是抽屉底部，
 * 保证窄屏下同样能看到进度并能重做本节。
 */
function OutlineFooter({
  readerMode,
  onToggleReader,
  quizBar,
  resetConfirming,
  onRequestReset,
  onConfirmReset,
  onCancelReset,
}: {
  readerMode: boolean
  onToggleReader: () => void
  quizBar: QuizBarState | null
  resetConfirming: boolean
  onRequestReset: () => void
  onConfirmReset: () => void
  onCancelReset: () => void
}) {
  const t = useT()
  return (
    <div className="shrink-0 border-t px-3 py-2.5">
      {/* 全屏阅读开关：始终可见 */}
      <Button
        size="sm"
        variant="ghost"
        className="mb-2 min-h-11 w-full justify-start sm:min-h-8"
        onClick={onToggleReader}
        title={t("core.learn.readerMode")}
      >
        {readerMode ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
        {t(readerMode ? "core.learn.exitReader" : "core.learn.readerMode")}
      </Button>

      {quizBar && quizBar.total > 0 && (
        <div className="rounded-lg border bg-card px-3 py-2">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">
              {t("core.learn.quizProgress", { done: quizBar.answered, total: quizBar.total })}
            </span>
            <span className="font-medium tabular-nums">{quizBar.pct}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn(
                "h-full rounded-full transition-all",
                quizBar.pct >= 100 ? "bg-emerald-500" : "bg-primary",
              )}
              style={{ width: `${quizBar.pct}%` }}
            />
          </div>
          <div className="mt-2">
            {resetConfirming ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs text-muted-foreground">{t("core.learn.resetConfirm")}</span>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="destructive" className="min-h-11 flex-1 sm:min-h-8" onClick={onConfirmReset}>
                    {t("core.learn.resetYes")}
                  </Button>
                  <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-8" onClick={onCancelReset}>
                    {t("core.learn.resetNo")}
                  </Button>
                </div>
              </div>
            ) : (
              <Button size="sm" variant="outline" className="min-h-11 w-full sm:min-h-8" onClick={onRequestReset}>
                <RotateCcw className="size-4" />
                {t("core.learn.resetSection")}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 阅读工具条：A- / A+ 调字号 + 全屏阅读切换。
 *
 * 位置：在窄屏 sub-header 内与返回按钮并排；是「正文看不清」时的第一响应入口。
 * 宽屏（≥sm）不渲染 —— 那时右侧已经有「标记学完」按钮，再加工具条会挤。
 */
function ReaderToolbar({
  className,
  readerMode,
  onToggleReader,
}: {
  className?: string
  readerMode: boolean
  onToggleReader: () => void
}) {
  const t = useT()
  const readerFontSize = useSettingsStore((s) => s.readerFontSize)
  const setReaderFontSize = useSettingsStore((s) => s.setReaderFontSize)
  const i = READER_FONT_SIZE_OPTIONS.indexOf(readerFontSize)
  const canShrink = i > 0
  const canGrow = i >= 0 && i < READER_FONT_SIZE_OPTIONS.length - 1
  return (
    <div className={cn("flex shrink-0 items-center gap-0.5", className)}>
      <Button
        variant="ghost"
        size="icon"
        className="size-11 shrink-0"
        onClick={() => canShrink && setReaderFontSize(READER_FONT_SIZE_OPTIONS[i - 1])}
        disabled={!canShrink}
        title={t("core.learn.fontSmaller")}
        aria-label={t("core.learn.fontSmaller")}
      >
        <ZoomOut className="size-5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-11 shrink-0"
        onClick={() => canGrow && setReaderFontSize(READER_FONT_SIZE_OPTIONS[i + 1])}
        disabled={!canGrow}
        title={t("core.learn.fontLarger")}
        aria-label={t("core.learn.fontLarger")}
      >
        <ZoomIn className="size-5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-11 shrink-0"
        onClick={onToggleReader}
        title={readerMode ? t("core.learn.exitReader") : t("core.learn.readerMode")}
        aria-label={readerMode ? t("core.learn.exitReader") : t("core.learn.readerMode")}
      >
        {readerMode ? <Minimize2 className="size-5" /> : <Maximize2 className="size-5" />}
      </Button>
    </div>
  )
}

/**
 * 本节内容容器：内含答题持久化 Provider。
 *
 * 为什么要单独拆成组件（而不是在 LearnPage 里直接用 useAnswerCtx）：
 *  - 题目块必须位于 AnswerProvider 之内，才能读到 answers / save；
 *  - 而「重做」按钮也要读写同一份状态，因此二者应同处 Provider 内；
 *  - LearnPage 只负责传入 section，避免把答题状态泄漏到页面层。
 */
function SectionContent({
  cid,
  canTrack,
  section,
  onAnswersChange,
  onResetDone,
  onProgress,
  resetSignal,
}: {
  cid: string
  canTrack: boolean
  section: Section
  /** 已作答题数变化时上报，驱动「读到底部且全做完」判定。 */
  onAnswersChange?: (n: number) => void
  onResetDone?: () => void
  /** 答题进度上报（供左栏大纲底部悬浮工具条使用）。 */
  onProgress?: (p: { total: number; answered: number; pct: number; docked: boolean }) => void
  /** 外部重做信号（来自左栏大纲底部的「重做」按钮）；变化时重建 Provider。 */
  resetSignal?: number
}) {
  const t = useT()
  const [inner, setInner] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const lastSignal = useRef(resetSignal ?? 0)

  // 外部（左栏底部「重做」）触发：先清后端作答，再靠 key 变化重建 Provider 复位题目块。
  // 直接改 key 只会重挂载组件，不会删掉已落库的答案，所以必须显式调清空接口。
  useEffect(() => {
    const sig = resetSignal ?? 0
    if (sig === lastSignal.current) return
    lastSignal.current = sig
    setInner((v) => v + 1)
    setConfirming(false)
    if (canTrack && cid && section.id) {
      void import("@/plugins/course/api")
        .then((m) => m.clearSectionAnswers(cid, section.id))
        .catch(() => {})
    }
  }, [resetSignal, canTrack, cid, section.id])

  return (
    <AnswerProvider
      // key 绑定 section：切换小节时整个 Provider 重建，天然清空上一节的本地 state
      key={`${section.id}:${inner}:${resetSignal ?? 0}`}
      cid={cid}
      sid={section.id}
      enabled={canTrack}
      onAnswersChange={onAnswersChange}
    >
      <SectionBody
        section={section}
        cid={cid}
        confirming={confirming}
        onAskConfirm={() => setConfirming(true)}
        onCancelConfirm={() => setConfirming(false)}
        onReset={() => {
          setInner((v) => v + 1)
          setConfirming(false)
          onResetDone?.()
        }}
        emptyHint={t("core.learn.emptySection")}
        progressText={(done, total) => t("core.learn.quizProgress", { done, total })}
        resetLabel={t("core.learn.resetSection")}
        resetConfirmText={t("core.learn.resetConfirm")}
        resetYes={t("core.learn.resetYes")}
        resetNo={t("core.learn.resetNo")}
        onProgress={onProgress}
      />
    </AnswerProvider>
  )
}

/** Provider 内部：可调用 useAnswerCtx，负责工具条与题目块渲染。 */
function SectionBody({
  section,
  cid,
  confirming,
  onAskConfirm,
  onCancelConfirm,
  onReset,
  emptyHint,
  progressText,
  resetLabel,
  resetConfirmText,
  resetYes,
  resetNo,
  onProgress,
}: {
  section: Section
  cid: string
  confirming: boolean
  onAskConfirm: () => void
  onCancelConfirm: () => void
  onReset: () => void
  emptyHint: string
  progressText: (done: number, total: number) => string
  resetLabel: string
  resetConfirmText: string
  resetYes: string
  resetNo: string
  /** 答题进度上报（供左栏大纲底部悬浮工具条使用）。 */
  onProgress?: (p: { total: number; answered: number; pct: number; docked: boolean }) => void
}) {
  const { answers, reset, epoch } = useAnswerCtx()
  /** 确认重做：先让 Provider 清空后端作答并复位题目块，再通知外层重置阅读进度。 */
  const handleReset = useCallback(() => {
    reset()
    onReset()
  }, [reset, onReset])
  const total = useMemo(
    () => section.blocks.reduce((sum, b) => sum + questionUnits(b), 0),
    [section.blocks],
  )
  const answered = useMemo(
    () => Object.values(answers).reduce((sum, r) => sum + answerUnits(r), 0),
    [answers],
  )
  const pct = total > 0 ? Math.min(100, Math.round((answered / total) * 100)) : 0
  // 顶部工具条是否已滚出视口：IntersectionObserver 观察顶部锚点。
  // 滚出后由左栏大纲底部浮出紧凑版（见 LearnPage 的 aside），
  // 避免长章节里「已答 x/y」和「重做」按钮消失在几千字之外。
  const [docked, setDocked] = useState(true)
  const anchorRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = anchorRef.current
    if (!el || total === 0) return
    const io = new IntersectionObserver(
      ([e]) => setDocked(e.isIntersecting),
      // 视口下沿留 80px 容差：工具条完全滚出后才浮出，避免擦边反复横跳
      { rootMargin: "-80px 0px 0px 0px", threshold: 0 },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [total])

  // 把答题进度与重做动作上报给页面层：悬浮版要渲染在左栏大纲里，
  // 而大纲不在本 Provider 子树内，所以这里只做状态搬运。
  useEffect(() => {
    onProgress?.({ total, answered, pct, docked })
  }, [total, answered, pct, docked, onProgress])

  return (
    <div className="space-y-6">
      {total > 0 && (
        <div ref={anchorRef} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-3 py-3 sm:px-4">
          <div className="min-w-0 flex-1">
            <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{progressText(answered, total)}</span>
              <span className="font-medium tabular-nums">{pct}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn("h-full rounded-full transition-all", pct >= 100 ? "bg-emerald-500" : "bg-primary")}
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
          {confirming ? (
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <span className="text-xs text-muted-foreground">{resetConfirmText}</span>
              <Button size="sm" variant="destructive" className="h-11 sm:h-8" onClick={handleReset}>
                {resetYes}
              </Button>
              <Button size="sm" variant="ghost" className="h-11 sm:h-8" onClick={onCancelConfirm}>
                {resetNo}
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="outline" className="h-11 w-full sm:h-8 sm:w-auto" onClick={onAskConfirm}>
              <RotateCcw className="size-4" />
              {resetLabel}
            </Button>
          )}
        </div>
      )}

      {section.blocks.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          {emptyHint}
        </p>
      ) : (
        section.blocks.map((block) => (
          <div key={`${epoch}:${block.id}`} className="[content-visibility:auto] [contain-intrinsic-size:auto_240px]">
            <BlockRenderer block={block} collectionId={cid} sectionId={section.id} />
          </div>
        ))
      )}
    </div>
  )
}

function questionUnits(block: { type: string; questions?: unknown }): number {
  if (!QUESTION_TYPES.has(block.type)) return 0
  if (block.type === "exam") {
    return Array.isArray(block.questions) ? block.questions.length : 0
  }
  return 1
}

function answerUnits(record: { submitted: boolean; value: unknown }): number {
  const value = record.value as { examSubmittedCount?: unknown } | null
  if (value && typeof value === "object" && Number.isFinite(Number(value.examSubmittedCount))) {
    return Math.max(0, Number(value.examSubmittedCount))
  }
  return record.submitted || hasAnswerValue(record.value) ? 1 : 0
}

function hasAnswerValue(v: unknown): boolean {
  if (v == null) return false
  if (typeof v === "string") return v.trim().length > 0
  if (Array.isArray(v)) return v.length > 0
  return true
}
