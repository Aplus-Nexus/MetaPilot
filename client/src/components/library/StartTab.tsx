import { useCallback, useEffect, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import {
  BookOpen,
  CheckCircle2,
  Clock,
  Flame,
  Library,
  Sparkles,
  Target,
  TrendingUp,
} from "lucide-react"

import { useT } from "@/i18n"
import { api, type FolderKindMeta, type LibraryMeta, type Progress, type StatsSummary } from "@/lib/api"
import { cn } from "@/lib/utils"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { EmptyHint, PageLoading } from "@/components/layout/AsyncState"
import { allProgress, statsSummary } from "@/plugins/course/api"
import { usePluginEnabled } from "@/stores/plugins"

/* ------------------------------------------------------------------ *
 * 问候语：按真实时段分组 + 当日确定性轮换
 *
 * 为什么用「当日种子」而不是 Math.random()：
 *  - 同一天多次刷新/切库回来，同一句话不会跳变（避免用户觉得界面在乱动）；
 *  - 换天后自动换一句，仍然有「每天不一样」的个性化感。
 *  用日期字符串做种子的简易哈希，保证同一天结果稳定。
 * ------------------------------------------------------------------ */

type Greeting = { key: string; icon: typeof Sparkles }

function slotOf(d: Date): "dawn" | "morning" | "noon" | "afternoon" | "evening" | "night" {
  const h = d.getHours()
  if (h < 5) return "night"
  if (h < 9) return "dawn"
  if (h < 11) return "morning"
  if (h < 14) return "noon"
  if (h < 18) return "afternoon"
  if (h < 23) return "evening"
  return "night"
}

const SLOTS: Record<ReturnType<typeof slotOf>, Greeting[]> = {
  dawn: [
    { key: "core.start.greet.dawn.1", icon: Sparkles },
    { key: "core.start.greet.dawn.2", icon: Sparkles },
    { key: "core.start.greet.dawn.3", icon: Target },
  ],
  morning: [
    { key: "core.start.greet.morning.1", icon: Sparkles },
    { key: "core.start.greet.morning.2", icon: TrendingUp },
    { key: "core.start.greet.morning.3", icon: BookOpen },
  ],
  noon: [
    { key: "core.start.greet.noon.1", icon: Sparkles },
    { key: "core.start.greet.noon.2", icon: Clock },
  ],
  afternoon: [
    { key: "core.start.greet.afternoon.1", icon: Sparkles },
    { key: "core.start.greet.afternoon.2", icon: Target },
    { key: "core.start.greet.afternoon.3", icon: TrendingUp },
  ],
  evening: [
    { key: "core.start.greet.evening.1", icon: Sparkles },
    { key: "core.start.greet.evening.2", icon: BookOpen },
    { key: "core.start.greet.evening.3", icon: Flame },
  ],
  night: [
    { key: "core.start.greet.night.1", icon: Sparkles },
    { key: "core.start.greet.night.2", icon: BookOpen },
  ],
}

function hashSeed(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h)
}

function pickGreeting(d: Date): Greeting {
  const slot = slotOf(d)
  const pool = SLOTS[slot]
  // 只用「日期 + 时段」做种子：同一天同一时段固定一句，跨天或跨时段才换
  const seedStr = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}:${slot}`
  return pool[hashSeed(seedStr) % pool.length]
}

/* ------------------------------------------------------------------ *
 * 数据聚合
 * ------------------------------------------------------------------ */

type CollectionRef = {
  /** 库摘要里的集合轻量信息（id/name/kind/firstSectionId），无需完整 Folder。 */
  folder: LibraryMeta["folders"][number]
  libraryId: string
}

/** 课程进度百分比：已完成小节 / 全部小节。
 *  需要先拿到该集合的全部小节 id——库摘要里没有，所以按需拉取 getFolder。 */
function useCourseProgressMap(collections: CollectionRef[], enabled: boolean) {
  const [done, setDone] = useState<Record<string, { total: number; completed: number }>>({})
  const [progressMap, setProgressMap] = useState<Record<string, Progress>>({})

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void allProgress()
      .then((m) => {
        if (!cancelled) setProgressMap(m ?? {})
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled || collections.length === 0) return
    let cancelled = false
    void Promise.all(
      collections.map(async (c) => {
        try {
          const f = await api.getFolder(c.folder.id)
          const total = f.documents.reduce((n, d) => n + d.sections.length, 0)
          const completed = (progressMap[c.folder.id]?.completedSections ?? []).filter((id) =>
            f.documents.some((d) => d.sections.some((s) => s.id === id)),
          ).length
          return [c.folder.id, { total, completed }] as const
        } catch {
          return [c.folder.id, { total: 0, completed: 0 }] as const
        }
      }),
    ).then((pairs) => {
      if (cancelled) return
      setDone(Object.fromEntries(pairs))
    })
    return () => {
      cancelled = true
    }
  }, [collections, progressMap, enabled])

  return { done, progressMap }
}

/** 连续学习天数：从 daily 时间序列往前数连续有记录的天数。 */
function streakOf(daily: { date: string; seconds: number }[]): number {
  if (daily.length === 0) return 0
  const days = new Set(daily.filter((d) => d.seconds > 0).map((d) => d.date))
  const cursor = new Date()
  // 今天还没有学习记录时，连续天数应从昨天开始计算；否则用户在当天
  // 尚未打开课程时会看到 0，把昨天刚完成的连续记录误判为中断。
  const todayKey = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}-${String(
    cursor.getDate(),
  ).padStart(2, "0")}`
  if (!days.has(todayKey)) cursor.setDate(cursor.getDate() - 1)
  let n = 0
  for (;;) {
    const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}-${String(
      cursor.getDate(),
    ).padStart(2, "0")}`
    if (days.has(key)) {
      n++
      cursor.setDate(cursor.getDate() - 1)
    } else {
      break
    }
  }
  return n
}

function fmtDuration(sec: number): string {
  if (sec <= 0) return "0m"
  const h = Math.floor(sec / 3600)
  const m = Math.round((sec % 3600) / 60)
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

/* ------------------------------------------------------------------ *
 * 主组件
 * ------------------------------------------------------------------ */

export function StartTab({
  libraries,
  kindMeta,
  onOpenCollection,
}: {
  libraries: LibraryMeta[]
  kindMeta: Record<string, FolderKindMeta>
  /** 点击集合卡片：交给父级按 kind 分发到对应路由。 */
  onOpenCollection: (folder: LibraryMeta["folders"][number], libraryId: string) => void
}) {
  const t = useT()
  const courseEnabled = usePluginEnabled("course")
  const [summary, setSummary] = useState<StatsSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [summaryError, setSummaryError] = useState<string | null>(null)

  const loadSummary = useCallback(async () => {
    if (!courseEnabled) {
      setSummaryError(null)
      setLoading(false)
      return
    }
    setLoading(true)
    setSummaryError(null)
    try {
      setSummary(await statsSummary("month"))
    } catch (e) {
      setSummary(null)
      setSummaryError(e instanceof Error ? e.message : t("common.loadFailed"))
    } finally {
      setLoading(false)
    }
  }, [courseEnabled, t])

  useEffect(() => {
    void loadSummary()
  }, [loadSummary])

  // 全部库里的集合（用于「最近学习」与下方内容浏览）
  const allCollections = useMemo<CollectionRef[]>(
    () => libraries.flatMap((lib) => lib.folders.map((f) => ({ folder: f, libraryId: lib.id }))),
    [libraries],
  )
  const { done, progressMap } = useCourseProgressMap(allCollections, courseEnabled)

  const greeting = useMemo(() => pickGreeting(new Date()), [])

  // 最近学习：按 updatedAt 倒序，取有 lastPosition 的前 4 个
  const recent = useMemo(() => {
    return allCollections
      .filter((c) => {
        const p = progressMap[c.folder.id]
        return p?.lastPosition?.sectionId
      })
      .sort(
        (a, b) =>
          new Date(progressMap[b.folder.id].updatedAt ?? 0).getTime() -
          new Date(progressMap[a.folder.id].updatedAt ?? 0).getTime(),
      )
      .slice(0, 4)
  }, [allCollections, progressMap])

  // 指标：全部来自真实接口，不做推测
  const metrics = useMemo(() => {
    const monthSec = summary?.totalSeconds ?? 0
    const todaySec = summary?.daily.find((d) => d.date === new Date().toISOString().slice(0, 10))?.seconds ?? 0
    const active = allCollections.filter((c) => {
      const d = done[c.folder.id]
      return d && d.total > 0 && d.completed > 0 && d.completed < d.total
    }).length
    const finished = allCollections.filter((c) => {
      const d = done[c.folder.id]
      return d && d.total > 0 && d.completed >= d.total
    }).length
    const doneSections = Object.values(done).reduce((n, d) => n + d.completed, 0)
    const statsValue = (value: string) => (summaryError ? "—" : value)
    return [
      { key: "core.start.metric.today", value: statsValue(fmtDuration(todaySec)), icon: Clock },
      { key: "core.start.metric.month", value: statsValue(fmtDuration(monthSec)), icon: TrendingUp },
      { key: "core.start.metric.streak", value: statsValue(String(streakOf(summary?.daily ?? []))), icon: Flame },
      { key: "core.start.metric.active", value: String(active), icon: Target },
      { key: "core.start.metric.finished", value: String(finished), icon: CheckCircle2 },
      { key: "core.start.metric.sections", value: String(doneSections), icon: BookOpen },
    ]
  }, [summary, summaryError, done, allCollections])

  if (loading) return <PageLoading />

  return (
    <div className="space-y-8">
      {/* ---------- 问候 + 指标 ---------- */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
              <greeting.icon className="size-6 shrink-0 text-primary" />
              <span className="break-words">{t(greeting.key)}</span>
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">{t("core.start.subtitle")}</p>
          </div>
          {recent[0] && (
            <Button asChild size="sm" className="h-11 shrink-0 sm:h-8">
              <Link to={`/learn/${recent[0].folder.id}/${progressMap[recent[0].folder.id]?.lastPosition?.sectionId}`}>
                {t("core.start.continue")}
              </Link>
            </Button>
          )}
        </div>

        {/* 学习指标：最窄屏纵向堆叠一行一格（数字/标签都短，堆叠可读性最好），
            随可用宽度逐级变成 2 / 3 / 6 列 */}
        {summaryError && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm">
            <p className="min-w-0 text-destructive">{t("common.loadFailed")}：{summaryError}</p>
            <Button variant="outline" size="sm" onClick={() => void loadSummary()}>
              {t("common.retry")}
            </Button>
          </div>
        )}
        <div className="grid grid-cols-1 gap-3 min-[380px]:grid-cols-2 sm:grid-cols-3 lg:grid-cols-6">
          {metrics.map((m) => (
            <Card key={m.key} className="gap-0 py-3">
              <CardContent className="px-3.5">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <m.icon className="size-3.5" />
                  <span className="truncate">{t(m.key)}</span>
                </div>
                <p className="mt-1.5 text-lg font-semibold tabular-nums">{m.value}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      </section>

      {/* ---------- 最近学习 ---------- */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium text-muted-foreground">{t("core.start.recentTitle")}</h2>
        </div>
        {recent.length === 0 ? (
          <EmptyHint title={t("core.start.recentEmpty")} />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {recent.map((c) => {
              const p = progressMap[c.folder.id]
              const d = done[c.folder.id]
              const pct = d && d.total > 0 ? Math.round((d.completed / d.total) * 100) : 0
              const meta = kindMeta[c.folder.kind]
              return (
                <Link
                  key={c.folder.id}
                  to={`/learn/${c.folder.id}/${p?.lastPosition?.sectionId}`}
                  // min-w-0：grid/flex item 默认 min-width:auto，会被内容的
                  // min-content 宽度顶开轨道。课程名较长时卡片会横向溢出、
                  // 右侧被裁掉且页面无法横向滚动（390px 视口实测溢出 23px）。
                  className="block min-w-0"
                >
                  <Card className="h-full transition-shadow hover:shadow-md">
                    <CardHeader className="pb-2">
                      <CardTitle className="flex items-center gap-2 text-sm">
                        <BookOpen className="size-4 shrink-0 text-primary" />
                        <span className="min-w-0 flex-1 truncate">{c.folder.name}</span>
                        {pct >= 100 && <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2">
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant="secondary">{t(meta?.labelKey ?? "core.library.kindNote")}</Badge>
                        {d && d.total > 0 && (
                          <span className="tabular-nums">
                            {t("core.start.sectionProgress", { done: d.completed, total: d.total })}
                          </span>
                        )}
                        <span className="ml-auto tabular-nums">{pct}%</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={cn(
                            "h-full rounded-full transition-all",
                            pct >= 100 ? "bg-emerald-500" : "bg-primary",
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </CardContent>
                  </Card>
                </Link>
              )
            })}
          </div>
        )}
      </section>

      {/* ---------- 全部内容（自然卡片） ---------- */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium text-muted-foreground">{t("core.start.allTitle")}</h2>
          <span className="text-xs text-muted-foreground">
            {t("core.library.folderCount", { count: allCollections.length })}
          </span>
        </div>
        {allCollections.length === 0 ? (
          <EmptyHint title={t("core.start.allEmpty")} />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {allCollections.map((c) => {
              const meta = kindMeta[c.folder.kind]
              const d = done[c.folder.id]
              const pct = d && d.total > 0 ? Math.round((d.completed / d.total) * 100) : null
              return (
                <Card
                  key={`${c.libraryId}:${c.folder.id}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenCollection(c.folder, c.libraryId)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault()
                      onOpenCollection(c.folder, c.libraryId)
                    }
                  }}
                  // min-w-0：同上，grid item 默认 min-width:auto 会被内容顶开轨道
                  className="h-full min-w-0 cursor-pointer transition-shadow hover:shadow-md"
                >
                  <CardHeader className="pb-2">
                    <CardTitle className="flex items-center gap-2 text-sm">
                      <Library className="size-4 shrink-0 text-primary" />
                      <span className="line-clamp-2 min-w-0 flex-1 break-words leading-snug">
                        {c.folder.name}
                      </span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant="secondary">{t(meta?.labelKey ?? "core.library.kindNote")}</Badge>
                      {pct !== null && <span className="ml-auto tabular-nums">{pct}%</span>}
                    </div>
                    {pct !== null && (
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={cn(
                            "h-full rounded-full transition-all",
                            pct >= 100 ? "bg-emerald-500" : "bg-primary",
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    )}
                  </CardContent>
                </Card>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
