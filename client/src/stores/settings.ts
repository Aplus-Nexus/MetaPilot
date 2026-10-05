import { create } from "zustand"
import { persist } from "zustand/middleware"

/** 阅读页正文字号档位（像素值，写在 :root 供 markdown-body 用）。
 *  选择它而不是裸 px/rem：用户选项明确，且方便把字号与可访问性偏好对齐。 */
export const READER_FONT_SIZE_OPTIONS = [14, 16, 18, 20] as const
export type ReaderFontSize = (typeof READER_FONT_SIZE_OPTIONS)[number]

interface SettingsState {
  /** 打开依赖已禁用插件的文档时，是否弹出警告气泡 */
  showPluginWarnings: boolean
  /** 插件未启用导致的操作报错，是否弹出错误气泡 */
  showPluginErrors: boolean
  /** 是否标记插件提供的组件/内容来源（官方核心不标记） */
  showComponentSource: boolean
  /** 阅读页正文字号档位（像素），写入 <html> 的 --reader-font-size。
   *  默认 16：与浏览器正文同号；用户偏好在阅读页工具条调节。 */
  readerFontSize: ReaderFontSize
  setShowPluginWarnings: (v: boolean) => void
  setShowPluginErrors: (v: boolean) => void
  setShowComponentSource: (v: boolean) => void
  setReaderFontSize: (v: ReaderFontSize) => void
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      showPluginWarnings: true,
      showPluginErrors: true,
      showComponentSource: true,
      readerFontSize: 16,
      setShowPluginWarnings: (v) => set({ showPluginWarnings: v }),
      setShowPluginErrors: (v) => set({ showPluginErrors: v }),
      setShowComponentSource: (v) => set({ showComponentSource: v }),
      setReaderFontSize: (v) => set({ readerFontSize: v }),
    }),
    { name: "metapilot-settings" },
  ),
)
