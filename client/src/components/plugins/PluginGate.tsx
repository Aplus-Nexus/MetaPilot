import { useEffect } from "react"
import { Link } from "react-router-dom"
import { Puzzle } from "lucide-react"
import { cn } from "@/lib/utils"

import { usePluginsStore, ensurePluginsLoaded } from "@/stores/plugins"
import { Button } from "@/components/ui/button"
import { useT } from "@/i18n"

interface Props {
  pluginId: string
  /** 提示文案中的功能名，例如「导入课程包」 */
  hint?: string
  children?: React.ReactNode
  /** 紧凑模式（用于卡片/区块内） */
  compact?: boolean
}

/**
 * 插件依赖门：插件被禁用时展示「需要启用 xx 插件」提示 + 去启用入口，
 * 启用后渲染 children。
 */
export function PluginGate({ pluginId, hint, children, compact }: Props) {
  const t = useT()
  const plugins = usePluginsStore((s) => s.plugins)
  const plugin = plugins.find((p) => p.id === pluginId)
  const enabled = plugin ? plugin.enabled : true

  useEffect(() => {
    ensurePluginsLoaded()
  }, [])

  if (enabled) {
    return <>{children}</>
  }

  return (
    <div
      className={cn(
        "notice flex-col items-center text-center",
        compact ? "gap-3 px-4 py-3" : "gap-3 px-6 py-8",
      )}
    >
      <Puzzle className="size-5 text-warning-foreground" />
      <div className="text-foreground">
        {t("sys.plugins.needEnablePrefix")}<span className="font-medium text-warning-foreground">{plugin?.name ?? pluginId}</span>
        {t("sys.plugins.needEnableSuffix")}{hint ? ` ${hint}` : t("sys.plugins.thisFeature")}
      </div>
      <Link to="/plugins">
        <Button size="sm" variant="outline">
          {t("sys.plugins.goEnable")}
        </Button>
      </Link>
    </div>
  )
}
