/** 404 兜底页：URL 无匹配路由时展示（此前会渲染完全空白的 <main>）。
 *
 * 典型来源：已废弃的旧链接（如已下线的 /files）、拼错的路径、
 * 或由「未启用的插件」提供的路由（此时插件清单页给出指路）。
 */
import { Link, useLocation } from "react-router-dom"
import { Compass } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useT } from "@/i18n"

export default function NotFound() {
  const t = useT()
  const location = useLocation()

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-center">
      <div className="flex size-12 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        <Compass className="size-6" />
      </div>
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">{t("common.notFound")}</h1>
        <p className="max-w-md text-sm text-muted-foreground">{t("common.notFoundDesc")}</p>
      </div>
      <p className="max-w-xl rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs break-all text-muted-foreground">
        {location.pathname}
      </p>
      <div className="flex items-center gap-2">
        <Button asChild>
          <Link to="/">{t("common.backToLibrary")}</Link>
        </Button>
        <Button variant="outline" asChild>
          <Link to="/plugins">{t("nav.plugins")}</Link>
        </Button>
      </div>
    </div>
  )
}
