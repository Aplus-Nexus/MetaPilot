import { create } from "zustand"
import { useEffect } from "react"
import { api, type PluginInfo } from "@/lib/api"
import { usePluginRuntime } from "@/plugins/runtime"

interface PluginsState {
  plugins: PluginInfo[]
  loaded: boolean
  error: string | null
  refresh: () => Promise<void>
  /** 切换插件启用状态并同步本地缓存 */
  setEnabled: (id: string, enabled: boolean) => Promise<void>
  /** 查询插件是否启用（未加载时先加载） */
  isEnabled: (id: string) => boolean
}

let refreshInFlight: Promise<void> | null = null

export const usePluginsStore = create<PluginsState>((set, get) => ({
  plugins: [],
  loaded: false,
  error: null,

  refresh: () => {
    // App / AppLayout / 插件页在 StrictMode 与并发挂载时可能同时触发刷新。
    // 单飞保证整个页面生命周期只发一个 /api/plugins，而不是各自重复请求。
    if (refreshInFlight) return refreshInFlight
    set({ error: null })
    const task = (async () => {
      try {
        const plugins = await api.listPlugins()
        set({ plugins, loaded: true, error: null })
        // 第三方插件带前端 bundle（frontendUrl）且启用 → 运行时动态加载 UI，
        // frontend.js 执行后经 window.MetaPilotPluginRegistry 注册路由/导航
        for (const p of plugins) {
          if (p.frontendUrl && p.enabled) {
            usePluginRuntime.getState().load(p.id, p.frontendUrl).catch(() => {})
          }
        }
      } catch (e) {
        set({ loaded: false, error: e instanceof Error ? e.message : String(e) })
        throw e
      }
    })()
    refreshInFlight = task.finally(() => {
      refreshInFlight = null
    })
    return refreshInFlight
  },

  setEnabled: async (id, enabled) => {
    const updated = await api.setPluginEnabled(id, enabled)
    set({
      plugins: get().plugins.map((p) => (p.id === id ? updated : p)),
    })
  },

  isEnabled: (id) => {
    const found = get().plugins.find((p) => p.id === id)
    return found ? found.enabled : true // 未加载/未知插件默认视为启用
  },
}))

/** 确保插件列表已加载（在页面/组件中使用） */
export function ensurePluginsLoaded() {
  const { loaded, refresh } = usePluginsStore.getState()
  if (!loaded) {
    refresh().catch(() => {})
  }
}

/** React hook：订阅某插件是否启用（首次使用时触发加载）。 */
export function usePluginEnabled(id: string): boolean {
  const plugins = usePluginsStore((s) => s.plugins)
  useEffect(() => {
    ensurePluginsLoaded()
  }, [])
  const p = plugins.find((x) => x.id === id)
  return p ? p.enabled : true
}
