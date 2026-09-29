/** 全局错误边界：任一页面渲染抛错时兜底，避免整站白屏。
 *
 * 定位：包在 <App /> 外层（main.tsx），覆盖路由、插件 bundle 注册与整棵组件树。
 * 分级：
 * - 应用级（无 resetKeys）：显示通用兜底页 + 重载按钮，让用户能自行恢复；
 * - 区块级（传入 resetKeys，如某个块渲染器）：仅该区域降级为提示，其余页面照常。
 *
 * 设计约束：错误对象可能含插件抛出的任意值，取文案时必须兜底，绝不让兜底逻辑自身再抛错。
 */
import { Component, type ErrorInfo, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { useT } from "@/i18n"

interface Props {
  children: ReactNode
  /** 变化时重置错误状态（如切换路由/文档 id），用于区块级边界自动恢复 */
  resetKeys?: unknown[]
  /** 区块级兜底：渲染在原地的小提示，而非整页 */
  compact?: boolean
}

interface State {
  error: Error | null
}

/** 从任意 thrown 值里取出可展示的短文案（绝不抛错） */
function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === "string" && err) return err
  return ""
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidUpdate(prev: Props) {
    // 依赖变化（如跳到另一篇文档）时清除上一个错误，避免一次失败锁死后续浏览
    if (!this.state.error) return
    const prevKeys = prev.resetKeys ?? []
    const nextKeys = this.props.resetKeys ?? []
    if (nextKeys.length !== prevKeys.length) return
    const changed = nextKeys.some((k, i) => !Object.is(k, prevKeys[i]))
    if (changed) this.setState({ error: null })
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 保留控制台线索（打包后用户报障时开发者可复现），但不弹窗打扰用户
    console.error("[MetaPilot] 渲染异常已被错误边界捕获：", error, info.componentStack)
  }

  private reload = () => {
    window.location.reload()
  }

  private backHome = () => {
    if (window.location.pathname !== "/") window.location.assign("/")
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    return <Fallback error={error} compact={this.props.compact} onReload={this.reload} onHome={this.backHome} />
  }
}

/** 兜底 UI。渲染在 ErrorBoundary 之外以便复用 useT（词条未注册时 t 回退返回 key）。 */
function Fallback({
  error,
  compact,
  onReload,
  onHome,
}: {
  error: Error
  compact?: boolean
  onReload: () => void
  onHome: () => void
}) {
  const t = useT()
  const detail = errorMessage(error)

  if (compact) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-muted-foreground">
        <span>{t("common.renderFailed")}</span>
        <Button size="sm" variant="outline" onClick={onReload}>
          {t("common.reload")}
        </Button>
      </div>
    )
  }

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-center">
      <div className="flex size-12 items-center justify-center rounded-xl bg-destructive/10 text-lg font-semibold text-destructive">
        !
      </div>
      <h1 className="text-lg font-semibold">{t("common.pageCrashed")}</h1>
      <p className="max-w-md text-sm text-muted-foreground">{t("common.pageCrashedDesc")}</p>
      {detail && (
        <p className="max-w-xl rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs break-all text-muted-foreground">
          {detail}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button onClick={onReload}>{t("common.reload")}</Button>
        <Button variant="outline" onClick={onHome}>
          {t("nav.library")}
        </Button>
      </div>
    </div>
  )
}
