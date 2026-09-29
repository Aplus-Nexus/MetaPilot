/** 页面级「加载中 / 加载失败 / 资源不存在」三态。
 *
 * 背景：多个详情页（编辑/阅读/课程/图表）此前都是 `if (!col) return 加载中`，
 * 而 load() 无 try/catch——后端返回 404/500 或网络失败时 col 永远为 null，
 * 用户看到永久不消失的骨架屏，以为还在加载。
 *
 * 本组件把三态收敛到一处：区分「仍在加载」「加载失败（可重试）」「资源不存在（返回列表）」，
 * 保证任何失败路径都有明确出口，不再出现无出口的等待态。
 */
import { useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { FileQuestion, RefreshCw } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useT } from "@/i18n"

/** 全屏加载态（首次加载，无错误信息） */
export function PageLoading({ label }: { label?: string }) {
  const t = useT()
  return (
    <div className="flex min-h-[40vh] items-center justify-center px-6 py-10">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <RefreshCw className="size-3.5 animate-spin" />
        <span>{label ?? t("common.loading")}</span>
      </div>
    </div>
  )
}

/** 加载失败态：展示原因并给出「重试」+「回到我的库」出口 */
export function PageError({
  message,
  onRetry,
  backHref = "/",
  backLabel,
}: {
  message?: string
  onRetry?: () => void
  backHref?: string
  backLabel?: string
}) {
  const t = useT()
  return (
    <div className="flex min-h-[40vh] flex-col items-center justify-center gap-4 px-6 py-10 text-center">
      <div className="flex size-11 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
        <FileQuestion className="size-5" />
      </div>
      <div className="space-y-1">
        <h1 className="text-base font-semibold">{t("common.loadFailed")}</h1>
        <p className="max-w-md text-sm text-muted-foreground">{t("common.loadFailedDesc")}</p>
      </div>
      {message && (
        <p className="max-w-xl rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs break-all text-muted-foreground">
          {message}
        </p>
      )}
      <div className="flex items-center gap-2">
        {onRetry && (
          <Button onClick={onRetry}>
            <RefreshCw className="size-4" />
            {t("common.retry")}
          </Button>
        )}
        <Button variant="outline" asChild>
          <Link to={backHref}>{backLabel ?? t("common.backToLibrary")}</Link>
        </Button>
      </div>
    </div>
  )
}

/** 资源不存在态：URL 里的 id 无效（已删除 / 链接过期） */
export function PageNotFound({ backHref = "/" }: { backHref?: string }) {
  const t = useT()
  return (
    <div className="flex min-h-[40vh] flex-col items-center justify-center gap-4 px-6 py-10 text-center">
      <div className="flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        <FileQuestion className="size-5" />
      </div>
      <div className="space-y-1">
        <h1 className="text-base font-semibold">{t("core.resourceMissing")}</h1>
        <p className="max-w-md text-sm text-muted-foreground">{t("core.resourceMissingDesc")}</p>
      </div>
      <Button variant="outline" asChild>
        <Link to={backHref}>{t("common.backToLibrary")}</Link>
      </Button>
    </div>
  )
}

/** 详情页统一三态控制器：
 *  - loading → PageLoading
 *  - error   → PageError（可重试）
 *  - notFound→ PageNotFound
 *  - ready   → children(col)
 *
 * 消除各页面重复的 `if (!col) return 加载中` 与静默 catch。
 */
export function AsyncResource<T>({
  data,
  error,
  loading,
  notFoundWhen,
  onRetry,
  backHref,
  children,
}: {
  data: T | null | undefined
  error?: string | null
  loading?: boolean
  /** 额外判定「已加载但无效」的情况（如 sid 找不到对应小节） */
  notFoundWhen?: boolean
  onRetry?: () => void
  backHref?: string
  children: (data: T) => ReactNode
}) {
  if (error) return <PageError message={error} onRetry={onRetry} backHref={backHref} />
  if (loading) return <PageLoading />
  if (data == null || notFoundWhen) return <PageNotFound backHref={backHref} />
  return <>{children(data)}</>
}

/** 区块级「暂无数据」空态（区别于加载失败）：列表/图表无内容时使用 */
export function EmptyHint({ title, hint, icon }: { title?: string; hint?: string; icon?: ReactNode }) {
  const t = useT()
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-6 py-10 text-center">
      {icon && <div className="text-muted-foreground/70">{icon}</div>}
      <p className="text-sm font-medium">{title ?? t("common.empty")}</p>
      {hint && <p className="max-w-md text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

/** 带重试的异步按钮加载态 hook 包装：避免各页重复写 useState + try/catch/finally */
export function useAsyncAction() {
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}
