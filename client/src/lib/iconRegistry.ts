/** Lucide 动态图标白名单。
 *
 * 插件/文件夹元数据里的 icon 是运行时字符串。此前直接用
 * `import * as Lucide from "lucide-react"` 做索引，会让 Vite 把整个图标库
 * 打进首屏包。这里只保留官方元数据与常见插件图标，未命中的名称统一回退到
 * 调用方提供的图标，既保持动态能力又消除命名空间导入。
 */
import {
  BarChart3,
  BookMarked,
  BookOpen,
  BookOpenText,
  ChartNoAxesColumn,
  FileText,
  FolderTree,
  Globe,
  GraduationCap,
  HardDrive,
  Languages,
  LayoutGrid,
  Lightbulb,
  Link2,
  Palette,
  Puzzle,
  Workflow,
  type LucideIcon,
} from "lucide-react"

const ICONS: Record<string, LucideIcon> = {
  BarChart3,
  BookMarked,
  BookOpen,
  BookOpenText,
  ChartNoAxesColumn,
  FileText,
  FolderTree,
  Globe,
  GraduationCap,
  HardDrive,
  Languages,
  LayoutGrid,
  Lightbulb,
  Link2,
  Palette,
  Puzzle,
  Workflow,
}

/** 同步解析插件元数据中的图标名；未知名称使用 fallback。 */
export function resolveLucideIcon(name: string | undefined, fallback: LucideIcon): LucideIcon {
  if (!name) return fallback
  return ICONS[name] ?? fallback
}
