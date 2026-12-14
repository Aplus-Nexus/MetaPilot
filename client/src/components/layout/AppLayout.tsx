import { Link, NavLink, Outlet, useLocation } from "react-router-dom"
import { Suspense, useEffect, useState } from "react"
import { BookOpen, BookOpenText, Globe, Library, Menu, Puzzle, Settings2, type LucideIcon } from "lucide-react"
import { resolveLucideIcon } from "@/lib/iconRegistry"

import { cn } from "@/lib/utils"
import { useT, useLangs, useI18nStore } from "@/i18n"
import { useThemeStore } from "@/stores/theme"
import { usePluginsStore, ensurePluginsLoaded } from "@/stores/plugins"
import { useSettingsStore } from "@/stores/settings"
import { allPluginNavItems, usePluginRuntimeFrontends } from "@/plugins/registry"
import ThemeToggle from "@/components/layout/ThemeToggle"
import CopyPageButton from "@/components/layout/CopyPageButton"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"
import { Check } from "lucide-react"

interface NavItem {
  to: string
  /** i18n key（渲染时经 t() 取词条） */
  label: string
  icon: LucideIcon
}

/** 插件导航图标：lucide 组件或字符串名（第三方 bundle 声明），字符串动态解析，未知回退 Puzzle */
function resolveIcon(icon: LucideIcon | string): LucideIcon {
  if (typeof icon !== "string") return icon
  return resolveLucideIcon(icon, Puzzle)
}

// 核心导航：文档库、使用教程（前置）与系统页（后置）；插件导航（统计/知识库等）由注册表贡献并居中
const leadingNav: NavItem[] = [
  { to: "/", label: "nav.library", icon: Library },
  { to: "/tutorials", label: "nav.tutorials", icon: BookOpenText },
]
const trailingNav: NavItem[] = [
  { to: "/plugins", label: "nav.plugins", icon: Puzzle },
  { to: "/settings", label: "nav.settings", icon: Settings2 },
]

function RouteLoading() {
  const t = useT()
  return (
    <div className="mx-auto flex w-full max-w-7xl items-center justify-center px-4 py-16 text-sm text-muted-foreground">
      {t("common.loading")}
    </div>
  )
}

export default function AppLayout() {
  const plugins = usePluginsStore((s) => s.plugins)
  const dynamic = usePluginRuntimeFrontends()
  const t = useT()
  const langs = useLangs()
  const lang = useI18nStore((s) => s.lang)
  const setLang = useI18nStore((s) => s.setLang)
  const [langOpen, setLangOpen] = useState(false)
  // 窄屏抽屉导航开关（≥ lg 用顶栏横向导航，抽屉不渲染内容）
  const [menuOpen, setMenuOpen] = useState(false)
  const location = useLocation()

  // 应用启动即预拉取主题清单（「主题」插件启用时），让已选主题尽快生效
  useEffect(() => {
    useThemeStore.getState().fetchThemes()
  }, [])

  // 确保插件清单已加载，插件导航按启用状态过滤
  useEffect(() => {
    ensurePluginsLoaded()
  }, [])

  // 路由变化后自动收起移动端抽屉：否则点完导航抽屉仍盖在正文上，
  // 且遮罩会吞掉返回手势（Radix Dialog 不监听 popstate）。
  useEffect(() => {
    setMenuOpen(false)
  }, [location.pathname])

  // 阅读字号偏好 → 同步到 <html> 的 CSS 变量，给 markdown-body 用。
  // 用 CSS 变量而不是直接 fontSize：避免 React 在每次切换时重排整页，
  // 也避免在用户没有「阅读中」时也让全局 16px 字体都变（settings 改动应该只影响正文）。
  const readerFontSize = useSettingsStore((s) => s.readerFontSize)
  useEffect(() => {
    const px = `${readerFontSize}px`
    document.documentElement.style.setProperty("--reader-font-size", px)
  }, [readerFontSize])

  const pluginEnabled = (id: string) => {
    const p = plugins.find((x) => x.id === id)
    return p ? p.enabled : true // 未加载/未知插件默认视为启用
  }

  const navItems: NavItem[] = [
    ...leadingNav,
    ...allPluginNavItems(dynamic)
      .filter((n) => pluginEnabled(n.pluginId))
      .map((n) => ({ ...n, icon: resolveIcon(n.icon) })),
    ...trailingNav,
  ]

  const activeClass = (isActive: boolean) =>
    cn(
      "flex items-center gap-3 rounded-md px-3 py-2 text-base transition-colors lg:gap-2 lg:py-1.5 lg:text-sm",
      isActive
        ? "bg-accent text-accent-foreground font-medium"
        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
    )

  return (
    <div className="app-shell flex min-h-screen flex-col">
      <header data-reader-hide className="app-header sticky top-0 z-40 border-b bg-background/95 backdrop-blur">
        <div className="flex h-14 items-center gap-2 px-4 sm:gap-6 sm:px-6">
          {/* 窄屏：抽屉导航入口。置于品牌左侧，符合「汉堡在左」的移动端惯例 */}
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" className="size-11 shrink-0 lg:hidden" title={t("nav.menu")}>
                <Menu className="size-5" />
                <span className="sr-only">{t("nav.menu")}</span>
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="w-[min(20rem,86vw)] gap-0 p-0">
              <SheetHeader className="border-b">
                <SheetTitle className="text-sm">{t("nav.menuTitle")}</SheetTitle>
              </SheetHeader>
              {/* 竖排导航 + 语言 + 主题：抽屉内所有交互元素 ≥44px 触达 */}
              <ScrollArea className="min-h-0 flex-1">
                <nav className="space-y-1 p-3">
                  {navItems.map((item) => (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.to === "/"}
                      className={({ isActive }) => cn(activeClass(isActive), "min-h-11 lg:min-h-0")}
                    >
                      <item.icon className="size-5 shrink-0 lg:size-4" />
                      {t(item.label)}
                    </NavLink>
                  ))}
                </nav>
                <div className="border-t p-3">
                  <p className="mb-2 px-3 text-xs font-medium text-muted-foreground">
                    {t("common.language")}
                  </p>
                  <div className="space-y-1">
                    {langs.map((l) => (
                      <button
                        key={l.value}
                        type="button"
                        onClick={() => setLang(l.value)}
                        className={cn(
                          "flex min-h-11 w-full items-center gap-2 rounded-md px-3 py-2 text-left text-base transition-colors",
                          lang === l.value
                            ? "bg-accent font-medium text-accent-foreground"
                            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate">{l.native}</span>
                        {lang === l.value && <Check className="size-4 shrink-0 text-primary" />}
                      </button>
                    ))}
                  </div>
                </div>
              </ScrollArea>
              <div className="safe-bottom-inset flex shrink-0 items-center justify-between gap-3 border-t px-4 py-2">
                <span className="text-sm text-muted-foreground">{t("nav.appearance")}</span>
                <ThemeToggle />
              </div>
            </SheetContent>
          </Sheet>

          <Link to="/" className="flex min-h-11 min-w-0 items-center gap-2 font-semibold tracking-tight lg:min-h-0">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <BookOpen className="size-4" />
            </span>
            <span className="truncate">MetaPilot</span>
          </Link>
          {/* 宽屏：现有横向导航（≥ lg 才显示） */}
          <nav className="hidden items-center gap-1 lg:flex">
            {navItems.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === "/"}
                className={({ isActive }) => activeClass(isActive)}
              >
                <item.icon className="size-4" />
                {t(item.label)}
              </NavLink>
            ))}
          </nav>
          {/* 宽屏：复制整页 / 语言 / 主题。窄屏一律收进抽屉，避免挤爆标题行 */}
          <div className="ml-auto hidden items-center gap-1 lg:flex">
            <CopyPageButton />
            <DropdownMenu open={langOpen} onOpenChange={setLangOpen}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="size-9" title={t("common.language")}>
                  <Globe className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {langs.map((l) => (
                  <DropdownMenuItem key={l.value} onClick={() => setLang(l.value)}>
                    <span className="flex-1">{l.native}</span>
                    {lang === l.value && <Check className="size-4 text-primary" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <ThemeToggle />
          </div>
        </div>
      </header>
      <main className="flex-1">
        <Suspense fallback={<RouteLoading />}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  )
}
