import { useEffect, useRef, useState } from "react"
import { BookOpen, ChevronDown, Folder as FolderIcon, Trash2 } from "lucide-react"

import { useT } from "@/i18n"
import type { Document, Folder } from "@/lib/api"
import { cn } from "@/lib/utils"
import { buildFolderTree, type FolderNode } from "@/lib/tree"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { SectionRing } from "@/components/learn/SectionRing"

interface Props {
  folder: Folder
  currentSectionId: string
  completedSet: Set<string>
  onNavigate: (sectionId: string) => void
  /** 当前小节的实时阅读进度（页面滑动比例 0~1），仅对当前小节生效。 */
  readingProgress?: { pct: number }
  /** 点击圆圈二次确认后清空某一小节的完成进度。 */
  onClearSection?: (sectionId: string) => void
  /** 大纲滚动视口：切换小节时用它判断当前项是否在可视区，避免盲目滚回顶部。 */
  scrollRef?: React.RefObject<HTMLDivElement | null>
}

/** 判断文件夹节点子树（含嵌套文件夹与文档的小节）是否包含指定小节。 */
function nodeContainsSection(node: FolderNode, sectionId: string): boolean {
  if (node.documents.some((d) => d.sections.some((s) => s.id === sectionId))) return true
  return node.children.some((c) => nodeContainsSection(c, sectionId))
}

function DocBlock({
  doc,
  currentSectionId,
  completedSet,
  onNavigate,
  readingProgress,
  onClearSection,
  activeRef,
}: {
  doc: Document
  currentSectionId: string
  completedSet: Set<string>
  onNavigate: (sectionId: string) => void
  readingProgress?: { pct: number }
  onClearSection?: (sectionId: string) => void
  /** 当前小节节点引用，用于切换小节时自动滚动大纲到可见处。 */
  activeRef?: React.RefObject<HTMLDivElement | null>
}) {
  const [open, setOpen] = useState(() => doc.sections.some((s) => s.id === currentSectionId))
  const [armedSid, setArmedSid] = useState<string | null>(null)
  const docDone = doc.sections.length > 0 && doc.sections.every((s) => completedSet.has(s.id))
  const t = useT()

  // 进入当前小节（切换章节/小节）时自动展开所在章节
  const containsCurrent = doc.sections.some((s) => s.id === currentSectionId)
  useEffect(() => {
    if (containsCurrent) setOpen(true)
  }, [containsCurrent, currentSectionId])

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium hover:bg-accent/60 sm:min-h-0">
        <ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", !open && "-rotate-90")} />
        {docDone ? (
          <SectionRing done />
        ) : (
          <BookOpen className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate">{doc.name}</span>
        {doc.docType === "quiz" && <Badge variant="outline">{t("core.library.quiz")}</Badge>}
      </CollapsibleTrigger>
      <CollapsibleContent className="ml-4 space-y-0.5 border-l pl-2">
        {doc.sections.map((sec) => {
          const active = sec.id === currentSectionId
          const done = completedSet.has(sec.id)
          const isCurrent = sec.id === currentSectionId
          const prog =
            isCurrent && readingProgress && readingProgress.pct > 0
              ? Math.max(0, Math.min(1, readingProgress.pct))
              : 0
          const hasProgress = !done && isCurrent && prog > 0
          const canClear = done || hasProgress
          const armed = armedSid === sec.id && canClear
          const tooltipText = armed
            ? t("core.learn.clearProgressHint")
            : hasProgress
              ? t("core.learn.progressTooltip", { pct: Math.round(prog * 100) })
              : ""
          return (
            <div
              key={sec.id}
              ref={active ? activeRef : undefined}
              onMouseLeave={() => setArmedSid((v) => (v === sec.id ? null : v))}
              className={cn(
                // 窄屏：整行可点且 ≥44px 高（进度圆圈按钮也放大触达）；≥sm 回到紧凑密度
                "flex items-center gap-2 rounded-md px-2 py-2 text-[13px] transition-colors sm:py-1.5",
                active
                  ? "bg-primary/10 font-medium text-primary"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              <Tooltip
                open={armed || undefined}
                onOpenChange={(o) => {
                  if (!o) setArmedSid((v) => (v === sec.id ? null : v))
                }}
              >
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={sec.name}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (!canClear) return
                      if (armed) {
                        setArmedSid(null)
                        onClearSection?.(sec.id)
                      } else {
                        setArmedSid(sec.id)
                      }
                    }}
                    className="flex min-h-11 shrink-0 items-center justify-center rounded-full p-1.5 transition-colors hover:bg-accent focus-visible:outline-none sm:min-h-0 sm:p-0.5"
                  >
                    {done ? (
                      <SectionRing done />
                    ) : armed ? (
                      <span className="relative inline-flex size-3.5 shrink-0 items-center justify-center">
                        <SectionRing pct={1} className="text-destructive" />
                        <Trash2 className="absolute size-2.5 text-destructive" />
                      </span>
                    ) : (
                      <SectionRing pct={prog} className="text-primary" />
                    )}
                  </button>
                </TooltipTrigger>
                {tooltipText && <TooltipContent side="right">{tooltipText}</TooltipContent>}
              </Tooltip>
              <button
                type="button"
                onClick={() => onNavigate(sec.id)}
                className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left sm:min-h-0"
              >
                <span className="min-w-0 flex-1 truncate">{sec.name}</span>
                {sec.refDocId && <Badge variant="outline" className="text-[10px]">{t("core.learn.ref")}</Badge>}
              </button>
            </div>
          )
        })}
        {doc.sections.length === 0 && (
          <p className="px-2 py-1 text-xs text-muted-foreground">{t("core.edit.noSections")}</p>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

function FolderBlock({
  node,
  currentSectionId,
  completedSet,
  onNavigate,
  readingProgress,
  onClearSection,
  activeRef,
}: {
  node: FolderNode
  currentSectionId: string
  completedSet: Set<string>
  onNavigate: (sectionId: string) => void
  readingProgress?: { pct: number }
  onClearSection?: (sectionId: string) => void
  activeRef?: React.RefObject<HTMLDivElement | null>
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  // 当前小节位于本文件夹子树内时自动展开（跨章节切换目录跟随展开）
  const containsCurrent = nodeContainsSection(node, currentSectionId)
  useEffect(() => {
    if (containsCurrent) setOpen(true)
  }, [containsCurrent, currentSectionId])

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium hover:bg-accent/60 sm:min-h-0">
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform [&[data-state=closed]]:-rotate-90" />
        <FolderIcon className="size-3.5 shrink-0 text-primary" />
        <span className="min-w-0 flex-1 truncate">{node.name}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="ml-4 space-y-0.5 border-l pl-2">
        {node.children.map((child) => (
          <FolderBlock
            key={child.id}
            node={child}
            currentSectionId={currentSectionId}
            completedSet={completedSet}
            onNavigate={onNavigate}
            readingProgress={readingProgress}
            onClearSection={onClearSection}
            activeRef={activeRef}
          />
        ))}
        {node.documents.map((doc) => (
          <DocBlock
            key={doc.id}
            doc={doc}
            currentSectionId={currentSectionId}
            completedSet={completedSet}
            onNavigate={onNavigate}
            readingProgress={readingProgress}
            onClearSection={onClearSection}
            activeRef={activeRef}
          />
        ))}
        {node.children.length === 0 && node.documents.length === 0 && (
          <p className="px-2 py-1 text-xs text-muted-foreground">{t("core.edit.emptyFolder")}</p>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

export function OutlineNav({
  folder,
  currentSectionId,
  completedSet,
  onNavigate,
  readingProgress,
  onClearSection,
  scrollRef,
}: Props) {
  const tree = buildFolderTree(folder)
  const t = useT()
  // 当前小节 DOM 引用：用于切换小节时把大纲自动滚动到可见位置。
  // 需求是「大纲需要滚动时跟随」——只在目标不在可视区时才滚动，
  // 避免每次切换都把大纲拽回顶部、丢失用户已有的滚动位置。
  const activeRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = activeRef.current
    const container = scrollRef?.current
    if (!el || !container) return
    // 等一帧，确保 Collapsible 已展开（当前小节所在文档/文件夹可能刚被自动打开）
    const raf = requestAnimationFrame(() => {
      const cRect = container.getBoundingClientRect()
      const eRect = el.getBoundingClientRect()
      const PAD = 12
      const above = eRect.top < cRect.top + PAD
      const below = eRect.bottom > cRect.bottom - PAD
      if (!above && !below) return // 已在可视区：不打扰用户当前滚动位置
      el.scrollIntoView({ block: above ? "start" : "end", behavior: "smooth" })
    })
    return () => cancelAnimationFrame(raf)
  }, [currentSectionId, scrollRef])
  // 课程总进度：已完成小节 / 全部小节（与目录圆圈同源，顶部给一个整体视图）
  const allSections = folder.documents.flatMap((d) => d.sections)
  const totalSections = allSections.length
  const doneSections = allSections.filter((s) => completedSet.has(s.id)).length
  const pct = totalSections > 0 ? Math.round((doneSections / totalSections) * 100) : 0
  return (
    <TooltipProvider>
      <nav className="space-y-1">
        {totalSections > 0 && (
          <div className="mb-3 rounded-lg border bg-card px-3 py-2.5">
            <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{t("core.learn.courseProgress")}</span>
              <span className="font-medium tabular-nums">
                {t("core.learn.courseProgressPct", { done: doneSections, total: totalSections, pct })}
              </span>
            </div>
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={cn("h-full rounded-full transition-all", pct >= 100 ? "bg-emerald-500" : "bg-primary")}
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )}
        {tree.roots.map((node) => (
          <FolderBlock
            key={node.id}
            node={node}
            currentSectionId={currentSectionId}
            completedSet={completedSet}
            onNavigate={onNavigate}
            readingProgress={readingProgress}
            onClearSection={onClearSection}
            activeRef={activeRef}
          />
        ))}
        {tree.rootDocuments.map((doc) => (
          <DocBlock
            key={doc.id}
            doc={doc}
            currentSectionId={currentSectionId}
            completedSet={completedSet}
            onNavigate={onNavigate}
            readingProgress={readingProgress}
            onClearSection={onClearSection}
            activeRef={activeRef}
          />
        ))}
      </nav>
    </TooltipProvider>
  )
}