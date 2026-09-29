/** 统一警告 / 提示条组件（替代全站 4 套并存的 amber 手写样式）。
 *
 * 背景：警告态此前分散在 PluginGate / StorePanel / CoursePage /
 * PluginBlockPlaceholder / PluginsPage，各自写死 border-amber-200 +
 * bg-amber-50 + dark:border-amber-800/50 + dark:bg-amber-950/30
 * 等四组深浅不一的组合，同一语义视觉不一，且 PluginsPage 的
 * text-amber-600 漏了 dark 变体导致暗色下对比度不足。
 *
 * 本组件统一走 --warning / --warning-foreground token，随主题自动切换，
 * 并提供 inline / dashed 两个变体覆盖原有的两种用法。
 */
import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/** 警告条内层（假定父级为 .notice-*） */
export function Notice({
  children,
  className,
  icon,
}: {
  children: ReactNode
  className?: string
  icon?: ReactNode
}) {
  return (
    <div className={cn("notice", className)}>
      {icon}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

/** 实线警告条：一般性提示（依赖未启用、功能受限） */
export function NoticeInline({ children, className, icon }: { children: ReactNode; className?: string; icon?: ReactNode }) {
  return (
    <Notice className={className} icon={icon}>
      {children}
    </Notice>
  )
}

/** 虚线警告条：空缺/占位（无可用内容、待补齐） */
export function NoticeDashed({ children, className, icon }: { children: ReactNode; className?: string; icon?: ReactNode }) {
  return (
    <Notice className={cn("notice-dashed", className)} icon={icon}>
      {children}
    </Notice>
  )
}

/** 警告语义文字（替代裸 text-amber-600） */
export function NoticeText({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("text-warning-foreground", className)}>{children}</span>
}
