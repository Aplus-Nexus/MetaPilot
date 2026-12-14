import { lazy, useEffect } from "react"
import { Route, Routes, useLocation } from "react-router-dom"

import AppLayout from "@/components/layout/AppLayout"
import ErrorBoundary from "@/components/layout/ErrorBoundary"
const LibraryHome = lazy(() => import("@/pages/LibraryHome"))
const CanvasPage = lazy(() => import("@/pages/CanvasPage"))
const LearnPage = lazy(() => import("@/pages/LearnPage"))
const EditPage = lazy(() => import("@/pages/EditPage"))
const PluginsPage = lazy(() => import("@/pages/PluginsPage"))
const SettingsPage = lazy(() => import("@/pages/SettingsPage"))
const TutorialsPage = lazy(() => import("@/pages/TutorialsPage"))
const NotFound = lazy(() => import("@/pages/NotFound"))
import { allPluginRoutes, usePluginRuntimeFrontends } from "@/plugins/registry"
import { ensurePluginsLoaded } from "@/stores/plugins"

export default function App() {
  // 内置官方插件路由 + 第三方插件运行时动态注册的路由（frontend.js）
  const dynamic = usePluginRuntimeFrontends()
  const pluginRoutes = allPluginRoutes(dynamic)
  // 当前路径：作为路由级错误边界的重置键——切页后自动清除上一页的渲染错误
  const pathname = useLocation().pathname

  // 兜底：任何 URL 加载即拉取插件清单并加载 frontend.js（不依赖路由匹配）。
  // 深链接插件路由（如 /languages）在插件注册前无匹配 → AppLayout 不渲染，
  // 若仅在 AppLayout 的 useEffect 触发加载会死锁；此处保证插件尽快注册，
  // 注册后 App 重渲染使 Routes 重新匹配当前 location。
  useEffect(() => {
    ensurePluginsLoaded()
  }, [])

  return (
    <Routes>
      {/* 路由级错误边界：单页渲染异常只降级该页并给出重载入口，不连带整个应用壳 */}
      <Route
        element={
          <ErrorBoundary resetKeys={[pathname]}>
            <AppLayout />
          </ErrorBoundary>
        }
      >
        {/* 核心路由：文档库与系统页面 */}
        <Route path="/" element={<LibraryHome />} />
        <Route path="/tutorials" element={<TutorialsPage />} />
        <Route path="/plugins" element={<PluginsPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        {/* 图表画布（.mpf canvas 类型，官方核心）；软链接 .canvas 源文件在挂载内直接阅读 */}
        <Route path="/canvas/:cid" element={<CanvasPage />} />
        {/* 文档阅读/编辑（库-文件夹-文档-小节，官方核心能力）：
            课程等补丁类型在此基础上叠加插件能力（进度/判题/交互块），禁用插件时仍可阅读/编辑文档结构 */}
        <Route path="/learn/:cid/:sid" element={<LearnPage />} />
        <Route path="/edit/:cid" element={<EditPage />} />
        {/* 插件路由：内置 + 第三方运行时注册，自动收集 */}
        {pluginRoutes.map((r) => (
          <Route key={r.path} path={r.path} element={<r.Component />} />
        ))}
        {/* URL 无匹配（含已废弃旧链接、未启用插件的路由）→ 404 页，避免渲染空白 <main> */}
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  )
}
