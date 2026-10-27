import { useCallback, useEffect, useState } from "react"
import { Link, useNavigate, useSearchParams } from "react-router-dom"
import * as Lucide from "lucide-react"
import {
  BookOpen,
  Check,
  CheckSquare,
  Copy,
  ExternalLink,
  FileText,
  FolderInput,
  FolderTree,
  Grid3X3,
  LayoutGrid,
  List,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Search,
  Sparkles,
  Star,
  Trash2,
  Workflow,
  X,
} from "lucide-react"
import { toast } from "@/lib/toast"

import { useT } from "@/i18n"
import { api, type FolderKindMeta, type LibraryMeta, type SymlinkMount } from "@/lib/api"
import { cn } from "@/lib/utils"
import { useAppStore } from "@/stores/app"
import { usePluginsStore } from "@/stores/plugins"
import { allCollectionActions, builtinFrontends, usePluginRuntimeFrontends } from "@/plugins/registry"
import type { FolderRef } from "@/plugins/types"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { PageError } from "@/components/layout/AsyncState"
import { ImportDialog } from "@/components/library/ImportDialog"
import { LibraryManagerView } from "@/components/library/LibraryManagerView"
import { StartTab } from "@/components/library/StartTab"
import { MountBrowser } from "@/components/symlink/MountBrowser"
import {
  contextMenuItems,
  EntryContextMenu,
  MoveDialog,
  useBulkOps,
  type OpItem,
} from "@/components/library/entry-menu"
import { symlinkMounts } from "@/plugins/symlink/api"
import { useDialogs } from "@/components/ui/dialog-provider"

const KIND_ICON_FALLBACK = BookOpen

/** 集合类型图标动态解析：kind 元数据 icon（lucide 名），未知回退 BookOpen */
function kindIcon(meta?: FolderKindMeta) {
  if (!meta?.icon) return KIND_ICON_FALLBACK
  const Cmp = (Lucide as unknown as Record<string, unknown>)[meta.icon]
  return typeof Cmp === "function" ? (Cmp as typeof BookOpen) : KIND_ICON_FALLBACK
}

/** 插件操作图标动态解析：icon（lucide 名），未知返回 undefined（不渲染图标） */
function actionIcon(name?: string) {
  if (!name) return undefined
  const Cmp = (Lucide as unknown as Record<string, unknown>)[name]
  return typeof Cmp === "function" ? (Cmp as typeof BookOpen) : undefined
}

/** 集合类型打开路由：kind 元数据 openRoute（{id} 占位）；空 = 无独立页 */
function kindHref(meta: FolderKindMeta | undefined, id: string): string {
  return meta?.openRoute ? meta.openRoute.replace("{id}", id) : ""
}

export default function LibraryHome() {
  const { confirm, prompt } = useDialogs()
  const t = useT()
  const navigate = useNavigate()
  const plugins = usePluginsStore((s) => s.plugins)
  const dynamic = usePluginRuntimeFrontends()
  const [libraries, setLibraries] = useState<LibraryMeta[]>([])
  const [loading, setLoading] = useState(true)
  // 后端故障不能伪装成“暂无库”，否则用户无法判断是空数据还是连接失败。
  const [loadError, setLoadError] = useState<string | null>(null)
  const [kindMeta, setKindMeta] = useState<Record<string, FolderKindMeta>>({})
  const [search, setSearch] = useState("")
  // 深链接参数：/?mount=<id> 直接进入某个软链接挂载；/?folder=<id> 直接进入某个库内文件夹
  const [searchParams] = useSearchParams()
  const [view, setView] = useState<"grid" | "list">("grid")
  // 行菜单打开状态：打开期间强制三点按钮可见（Radix modal 会令 :hover 失效，display:none 的 trigger 会被定位到视口左上角）
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  // 显示模式：natural 自然卡片视图（普通库样式）/ manager 文件管理器视图（软链接样式），库与软链接统一
  const [mode, setMode] = useState<"natural" | "manager">("natural")
  // 右侧二级视图：start 开始页（仪表盘）/ library 库内容。开始页默认展示。
  const [view2, setView2] = useState<"start" | "library">("start")
  // 文件管理器视图要直接打开的顶层集合 id（从卡片点击带入，避免停在库根需再点一次）
  const [managerPathId, setManagerPathId] = useState<string | null>(null)
  // 批量选择模式（多选当前库的顶层集合执行删除/移动到/创建副本）
  const [selectionMode, setSelectionMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // 右键菜单
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; item: OpItem } | null>(null)
  const { currentLibraryId, setCurrentLibraryId, currentMountId, setCurrentMountId } = useAppStore()
  // 当前软链接（软链接视为库，在右侧直接浏览；不再跳独立文件浏览器页）
  const [mounts, setMounts] = useState<SymlinkMount[]>([])

  const refresh = useCallback(async () => {
    try {
      const list = await api.listLibraries()
      setLibraries(list)
      setLoadError(null)
      const { currentLibraryId: cur } = useAppStore.getState()
      if (!cur) setCurrentLibraryId(list[0]?.id ?? null)
      // 软链接挂载列表（右侧浏览当前挂载用）
      try {
        setMounts(await symlinkMounts())
      } catch {
        setMounts([])
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    }
  }, [setCurrentLibraryId])

  useEffect(() => {
    refresh().finally(() => setLoading(false))
    // 集合类型元数据（核心 + 插件声明），渲染图标/名称/打开路由，不写死 kind 映射
    api.listFolderKinds().then(setKindMeta).catch(() => {})
  }, [refresh])

  function retryLoad() {
    setLoading(true)
    void refresh().finally(() => setLoading(false))
  }

  // 深链接：/?mount=<id> 直接进入某个软链接挂载（AI 洞察规划结果、来源徽章等跳本机目录）。
  // 软链接已并入本页面浏览（不再有独立 /files 页），故用查询参数承载目标挂载。
  // mounts 就绪后再校验 id：无效 id 不切换，留在当前库视图。
  useEffect(() => {
    if (mounts.length === 0) return
    const mountId = searchParams.get("mount")
    if (!mountId) return
    if (!mounts.some((m) => m.id === mountId)) return
    setCurrentMountId(mountId)
    setMode("manager")
    // 深链接进来是要看具体内容的，右侧不能停在「开始」页
    setView2("library")
  }, [mounts, searchParams, setCurrentMountId])

  // 集合/文档统一操作（右键菜单与批量选择共用）：复制/移动/删除/重命名/打开
  const ops = useBulkOps({
    onDone: () => {
      exitSelection()
      return refresh()
    },
  })

  function enterSelection() {
    setSelected(new Set())
    setSelectionMode(true)
  }

  function exitSelection() {
    setSelectionMode(false)
    setSelected(new Set())
  }

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** 当前库顶层集合 → 统一操作对象（右键菜单/批量操作） */
  function colToItem(col: LibraryMeta["folders"][number]): OpItem {
    const isFolder = col.kind === "folder"
    const meta = kindMeta[col.kind]
    return {
      id: col.id,
      name: col.name,
      type: "top",
      kind: col.kind,
      href: isFolder ? undefined : kindHref(meta, col.id) || undefined,
      // 文档类集合提供「阅读」直达（后端摘要下发的首个小节）；纯目录/图表无
      readHref:
        !isFolder && col.kind !== "canvas" && col.firstSectionId
          ? `/learn/${col.id}/${col.firstSectionId}`
          : undefined,
      libraryId: current?.id ?? "",
    }
  }

  /** 卡片右键：构造菜单并弹出 */
  function handleCardContextMenu(e: React.MouseEvent, col: LibraryMeta["folders"][number]) {
    if (!current) return
    e.preventDefault()
    if (selectionMode) {
      toggleSelect(col.id)
      return
    }
    setCtxMenu({ x: e.clientX, y: e.clientY, item: colToItem(col) })
  }

  const currentMount = mounts.find((m) => m.id === currentMountId) ?? null

  /** 「开始」页点击集合卡片：先切到对应库与库视图，再按 kind 打开
   *  （纯目录进文件管理器、其它 kind 走 openRoute、无路由则留在库视图）。 */
  const openCollectionFromStart = useCallback(
    (folder: LibraryMeta["folders"][number], libraryId: string) => {
      setCurrentLibraryId(libraryId)
      setCurrentMountId(null)
      setView2("library")
      if (folder.kind === "folder") {
        setManagerPathId(folder.id)
        setMode("manager")
        return
      }
      const href = kindHref(kindMeta[folder.kind], folder.id)
      if (href) navigate(href)
    },
    [kindMeta, navigate, setCurrentLibraryId, setCurrentMountId],
  )

  function selectLibrary(id: string) {
    setCurrentMountId(null) // 切回库视角
    // 切库时清空待展开目录：否则切回上一个库时，
    // managerPathId 残留会把文件管理器视图莫名跳到旧文件夹
    setManagerPathId(null)
    setCurrentLibraryId(id)
    // 切库要同步切回库内容视图，否则右侧仍停在「开始」页，看不到刚选的库
    setView2("library")
  }

  // 「我的库」页分区扩展点（如软链接插件的挂载分区）：仅渲染已启用插件的分区
  const librarySections = [...builtinFrontends, ...Object.values(dynamic)].flatMap((p) => {
    const enabled = plugins.find((x) => x.id === p.id)?.enabled ?? true
    return enabled ? (p.librarySections ?? []) : []
  })

  // 集合创建/转换操作扩展点（如课程插件的「新建课程」/「转为课程」）：仅渲染已启用插件的操作
  const enabledPluginIds = new Set(plugins.filter((p) => p.enabled).map((p) => p.id))
  const collectionActions = allCollectionActions(dynamic).filter((a) => enabledPluginIds.has(a.pluginId))
  const createActions = collectionActions.filter((a) => Boolean(a.createLabel && a.onCreate))

  /** 某集合可执行的插件转换操作（如文档 → 课程） */
  function convertActionsFor(col: FolderRef) {
    return collectionActions.filter(
      (a) => a.convertLabel && a.onConvert && (!a.canConvert || a.canConvert(col)),
    )
  }

  async function handleDelete(id: string) {
    const ok = await confirm({
      title: t("core.library.deleteLibTitle"),
      description: t("core.library.deleteLibDesc"),
      confirmText: t("common.delete"),
      destructive: true,
    })
    if (!ok) return
    try {
      await api.deleteLibrary(id)
      toast.success(t("core.library.deletedLib"))
      await refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("common.failed"))
    }
  }

  /** 置顶 / 取消置顶（可多个） */
  async function togglePin(lib: LibraryMeta) {
    try {
      await api.updateLibrary(lib.id, {
        name: lib.name,
        description: lib.description,
        pinned: !lib.pinned,
      })
      toast.success(t(lib.pinned ? "core.library.unpinnedLib" : "core.library.pinnedLib"))
      await refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("common.failed"))
    }
  }

  /** 设为默认库（唯一）：AI 洞察等插件的默认保存目标 */
  async function setDefault(lib: LibraryMeta) {
    try {
      await api.setDefaultLibrary(lib.id)
      toast.success(t("core.library.defaultSet"))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("core.library.defaultFailed"))
    }
    refresh()
  }

  /** 取消默认库（与置顶相互独立，可单独取消） */
  async function clearDefault(lib: LibraryMeta) {
    try {
      await api.clearDefaultLibrary(lib.id)
      toast.success(t("core.library.defaultCleared"))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("core.library.defaultFailed"))
    }
    refresh()
  }

  /** 重命名库 */
  async function renameLib(lib: LibraryMeta) {
    const name = await prompt({
      title: t("core.library.renameLibTitle"),
      placeholder: t("core.library.namePlaceholder"),
      initialValue: lib.name,
    })
    if (name == null || !name.trim() || name.trim() === lib.name) return
    try {
      await api.updateLibrary(lib.id, { name: name.trim() })
      toast.success(t("core.library.renamedLib"))
      await refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("common.failed"))
    }
  }

  /** 在用户本机系统文件管理器中显示 vault 目录（当前库的数据目录） */
  async function revealVault() {
    try {
      await api.revealVault()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("core.library.revealFailed"))
    }
  }

  /** 在当前库中新建纯目录文件夹（kind=folder，无内容类型），用于组织文档。 */
  async function createFolderCollection() {
    if (!currentLibraryId) return
    const name = await prompt({
      title: t("core.library.newFolderTitle"),
      placeholder: t("core.library.newFolderPlaceholder"),
      initialValue: t("core.library.newFolderDefault"),
    })
    if (name == null) return
    if (!name.trim()) return
    try {
      await api.createFolder(currentLibraryId, { name: name.trim(), kind: "folder" })
      toast.success(t("core.library.createdFolder"))
      await refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("common.failed"))
    }
  }

  /** 在当前库中新建空白文档（kind=note，官方核心），创建后跳转文档编辑页。 */
  async function createNoteCollection() {
    if (!currentLibraryId) return
    const name = await prompt({
      title: t("core.library.newDocTitle"),
      placeholder: t("core.library.newDocPlaceholder"),
      initialValue: t("core.library.newDocDefault"),
    })
    if (name == null) return
    if (!name.trim()) return
    try {
      const col = await api.createFolder(currentLibraryId, {
        name: name.trim(),
        kind: "note",
        description: "",
        author: "",
        version: "1.0.0",
      })
      toast.success(t("core.library.createdDoc"))
      await refresh()
      navigate(`/edit/${col.id}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("common.failed"))
    }
  }

  /** 在当前库中新建空白图表（kind=canvas），创建后跳转画布。 */
  async function createCanvasCollection() {
    if (!currentLibraryId) return
    const name = await prompt({
      title: t("core.library.newCanvasTitle"),
      placeholder: t("core.library.newCanvasPlaceholder"),
      initialValue: t("core.library.newCanvasDefault"),
    })
    if (name == null) return
    if (!name.trim()) return
    try {
      const col = await api.createFolder(currentLibraryId, {
        name: name.trim(),
        kind: "canvas",
        description: "",
        author: "",
        version: "1.0.0",
      })
      toast.success(t("core.library.createdCanvas"))
      await refresh()
      navigate(`/canvas/${col.id}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("common.failed"))
    }
  }

  const current = libraries.find((l) => l.id === currentLibraryId)

  // 搜索过滤（仅库内文件夹）
  const filteredCollections = current
    ? current.folders.filter((c) => c.name.toLowerCase().includes(search.trim().toLowerCase()))
    : []

  // 批量选择模式下已选对象（供删除/移动到/创建副本）
  const selectedItems = current ? current.folders.filter((c) => selected.has(c.id)).map(colToItem) : []

  if (loadError && !loading) {
    return <PageError message={loadError} onRetry={retryLoad} />
  }


  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-5 sm:px-6 sm:py-6 lg:flex-row lg:gap-6">
      {/* 左侧：开始入口 + 库列表 + 软链接
          窄屏（< lg）：由固定 w-56 的侧栏改为顶部全宽区块（纵向堆叠），
          避免与右侧内容争抢 375px 宽度而产生横向滚动。 */}
      <aside className="w-full shrink-0 lg:w-56">
        {/* 「开始」作为左栏的第一项：选中时右侧显示开始页，
            否则显示对应库的内容。这样左栏始终是唯一的导航来源。 */}
        <button
          onClick={() => setView2("start")}
          className={cn(
            "mb-3 flex min-h-11 w-full items-center gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors",
            view2 === "start"
              ? "border-primary bg-primary/10 text-primary"
              : "hover:border-primary/40 hover:bg-accent/60",
          )}
        >
          <Sparkles className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{t("core.start.tab")}</span>
        </button>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="min-w-0 truncate text-sm font-semibold text-muted-foreground">{t("core.library.library")}</h2>
          <div className="flex shrink-0 items-center gap-1">
            <ImportDialog onImported={refresh} />
            <NewLibraryDialog onCreated={refresh} />
          </div>
        </div>
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : (
          <div className="space-y-1">
            {libraries.map((lib) => (
              <div
                key={lib.id}
                className={cn(
                  "group flex min-h-11 items-center gap-1 rounded-md px-2 py-1.5 transition-colors",
                  lib.id === currentLibraryId
                    ? "bg-accent font-medium text-accent-foreground"
                    : "hover:bg-accent/60",
                )}
              >
                <button
                  onClick={() => selectLibrary(lib.id)}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 text-left text-sm sm:min-h-0"
                >
                  <span className="truncate">{lib.name}</span>
                  {lib.pinned && <Pin className="size-3 shrink-0 text-primary" aria-label={t("core.library.pinned")} />}
                  {lib.isDefault && (
                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/15 px-1 py-px text-[10px] font-medium text-primary">
                      <Star className="size-2.5 fill-current" />
                      {t("core.library.defaultLib")}
                    </span>
                  )}
                </button>
                <span className="shrink-0 text-xs text-muted-foreground group-hover:hidden">
                  {lib.folderCount}
                </span>
                <DropdownMenu open={openMenuId === lib.id} onOpenChange={(o) => setOpenMenuId(o ? lib.id : null)}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className={cn(
                        "flex size-11 shrink-0 items-center justify-center rounded p-2 text-muted-foreground transition-opacity hover:bg-accent sm:size-auto",
                        // 触摸设备没有 hover：窄屏必须常显，否则库菜单永远点不到
                        openMenuId === lib.id
                          ? "opacity-100"
                          : "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 max-lg:opacity-100",
                      )}
                      aria-label={t("core.library.menuMore")}
                    >
                      <MoreHorizontal className="size-4" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => togglePin(lib)}>
                      {lib.pinned ? (
                        <PinOff className="text-muted-foreground" />
                      ) : (
                        <Pin className="text-muted-foreground" />
                      )}
                      {t(lib.pinned ? "core.library.unpin" : "core.library.pin")}
                    </DropdownMenuItem>
                    {lib.isDefault ? (
                      <DropdownMenuItem onClick={() => clearDefault(lib)}>
                        <Star className="fill-current text-muted-foreground" />
                        {t("core.library.unsetDefault")}
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem onClick={() => setDefault(lib)}>
                        <Star className="text-muted-foreground" />
                        {t("core.library.setDefault")}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onClick={() => renameLib(lib)}>
                      <FileText className="text-muted-foreground" />
                      {t("core.library.renameLib")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => revealVault()}>
                      <ExternalLink className="text-muted-foreground" />
                      {t("core.library.revealInExplorer")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onClick={() => handleDelete(lib.id)}>
                      <Trash2 />
                      {t("common.delete")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ))}
            {libraries.length === 0 && (
              <p className="px-2 text-sm text-muted-foreground">
                {t("core.library.emptyLibraries")}
              </p>
            )}
          </div>
        )}

        {/* 插件分区扩展点（如软链接插件的挂载分区）：核心不内嵌插件 UI，仅渲染插槽 */}
        {librarySections.map((s) => (
          <s.Component key={s.id} />
        ))}
      </aside>

      {/* 右侧：开始页 / 库内容（软链接视为库，直接在此浏览） */}
      <section className="min-w-0 flex-1">
        {view2 === "start" ? (
          <StartTab libraries={libraries} kindMeta={kindMeta} onOpenCollection={openCollectionFromStart} />
        ) : (
        <>
        {/* 显示模式切换：自然卡片视图 / 文件管理器视图（库与软链接共用同一套） */}
        <div className="mb-3 flex items-center justify-end">
          <div className="flex items-center rounded-md border">
            <button
              onClick={() => setMode("natural")}
              className={cn(
                "flex min-h-11 items-center gap-1 rounded-l-md px-3 py-1.5 text-xs sm:min-h-0",
                mode === "natural" ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              title={t("core.library.modeNatural")}
            >
              <LayoutGrid className="size-3.5" />
              {t("core.library.modeNatural")}
            </button>
            <button
              onClick={() => {
                // 手动切换到文件管理器视图时清空深链接目标，
                // 否则会回到上次点开的那次文件夹（而非当前库根）
                setManagerPathId(null)
                setMode("manager")
              }}
              className={cn(
                "flex min-h-11 items-center gap-1 rounded-r-md px-3 py-1.5 text-xs sm:min-h-0",
                mode === "manager" ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              title={t("core.library.modeManager")}
            >
              <FolderTree className="size-3.5" />
              {t("core.library.modeManager")}
            </button>
          </div>
        </div>
        {currentMount ? (
          <MountBrowser mount={currentMount} variant={mode === "manager" ? "manager" : "natural"} />
        ) : current && mode === "manager" ? (
          <LibraryManagerView libraryId={current.id} initialPathId={managerPathId} />
        ) : (
        <>
            {/* 库头：搜索 + 视图切换 */}
            <div className="mb-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h1 className="text-xl font-semibold break-words">{current?.name ?? t("nav.library")}</h1>
                  <p className="text-sm break-words text-muted-foreground">{current?.description}</p>
                </div>
                {current && (
                  // 窄屏按钮多：允许换行，否则整组会被挤出屏幕造成横向滚动
                  <div className="flex flex-wrap items-center gap-2">
                    {selectionMode ? (
                      <>
                        <Badge variant="secondary">{t("core.library.bulkSelectedCount", { count: selected.size })}</Badge>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setSelected(new Set(current.folders.map((c) => c.id)))}
                        >
                          <CheckSquare className="size-4" />
                          {t("core.library.selectAll")}
                        </Button>
                        <Button variant="outline" size="sm" disabled={selectedItems.length === 0} onClick={() => void ops.duplicate(selectedItems)}>
                          <Copy className="size-4" />
                          {t("core.library.duplicate")}
                        </Button>
                        <Button variant="outline" size="sm" disabled={selectedItems.length === 0} onClick={() => ops.move(selectedItems)}>
                          <FolderInput className="size-4" />
                          {t("core.library.move")}
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={selectedItems.length === 0}
                          onClick={() => void ops.remove(selectedItems)}
                        >
                          <Trash2 className="size-4" />
                          {t("core.library.deleteSelected")}
                        </Button>
                        <Button variant="ghost" size="icon" onClick={exitSelection} title={t("core.library.exitSelection")}>
                          <X className="size-4" />
                        </Button>
                      </>
                    ) : (
                      <>
                        <Badge variant="outline">{t("core.library.folderCount", { count: current.folderCount })}</Badge>
                        <Button variant="outline" size="sm" onClick={createFolderCollection}>
                          <FolderTree className="size-4" />
                          {t("core.library.newFolder")}
                        </Button>
                        <Button variant="outline" size="sm" onClick={createNoteCollection}>
                          <FileText className="size-4" />
                          {t("core.library.newDoc")}
                        </Button>
                        <Button variant="outline" size="sm" onClick={createCanvasCollection}>
                          <Workflow className="size-4" />
                          {t("core.library.newCanvas")}
                        </Button>
                        {/* 插件注入的新建按钮（如课程插件的「新建课程」）：仅启用对应插件时显示 */}
                        {createActions.map((a) => {
                          const Icon = actionIcon(a.createIcon)
                          return (
                            <Button
                              key={a.id}
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                a.onCreate?.({
                                  libraryId: current.id,
                                  refresh,
                                  navigate,
                                  prompt,
                                  confirm,
                                })
                              }
                            >
                              {Icon && <Icon className="size-4" />}
                              {t(a.createLabel ?? "")}
                            </Button>
                          )
                        })}
                        <Button variant="outline" size="sm" onClick={enterSelection}>
                          <CheckSquare className="size-4" />
                          {t("core.library.bulkSelect")}
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </div>
              {current && (
                <div className="flex items-center gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder={t("core.library.searchPlaceholder")}
                      className="pl-8"
                    />
                  </div>
                  <div className="flex shrink-0 items-center rounded-md border">
                    <button
                      onClick={() => setView("grid")}
                      className={cn(
                        "flex size-11 items-center justify-center rounded-l-md p-1.5 sm:size-auto",
                        view === "grid" ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                      title={t("core.library.gridView")}
                    >
                      <Grid3X3 className="size-4" />
                    </button>
                    <button
                      onClick={() => setView("list")}
                      className={cn(
                        "flex size-11 items-center justify-center rounded-r-md p-1.5 sm:size-auto",
                        view === "list" ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                      title={t("core.library.listView")}
                    >
                      <List className="size-4" />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {current ? (
              filteredCollections.length > 0 ? (
                view === "grid" ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
                    {filteredCollections.map((col) => {
                      const isFolder = col.kind === "folder"
                      const meta = kindMeta[col.kind]
                      const Icon = isFolder ? FolderTree : kindIcon(meta)
                      const href = isFolder ? "" : kindHref(meta, col.id)
                      const convertActions = convertActionsFor(col)
                      const checked = selectionMode && selected.has(col.id)
                      const card = (
                        <Card className={cn("h-full transition-shadow hover:shadow-md", checked && "border-primary ring-1 ring-primary")}>
                          <CardHeader>
                            <CardTitle className="flex items-center gap-2 text-base">
                              <Icon className="size-4 shrink-0 text-primary" />
                              <span className="min-w-0 flex-1 break-words leading-snug line-clamp-2">
                                {col.name}
                              </span>
                              {convertActions.length > 0 && (
                                <span className="ml-auto flex items-center gap-0.5">
                                  {convertActions.map((a) => {
                                    const CvtIcon = actionIcon(a.convertIcon)
                                    return (
                                      <span
                                        key={a.id}
                                        role="button"
                                        tabIndex={0}
                                        className="inline-flex min-h-11 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:text-primary focus-visible:outline-none sm:min-h-0 sm:h-6"
                                        onClick={(e) => {
                                          e.preventDefault()
                                          e.stopPropagation()
                                          a.onConvert?.(col, { libraryId: current.id, refresh, navigate, prompt, confirm })
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" || e.key === " ") {
                                            e.preventDefault()
                                            e.stopPropagation()
                                            a.onConvert?.(col, { libraryId: current.id, refresh, navigate, prompt, confirm })
                                          }
                                        }}
                                      >
                                        {CvtIcon && <CvtIcon className="size-3" />}
                                        {t(a.convertLabel ?? "")}
                                      </span>
                                    )
                                  })}
                                </span>
                              )}
                            </CardTitle>
                          </CardHeader>
                          <CardContent className="flex items-center justify-between text-sm text-muted-foreground">
                            <Badge variant="secondary">
                              {isFolder ? t("core.library.folder") : t(meta?.labelKey ?? "core.library.kindNote")}
                            </Badge>
                            <span>
                              {isFolder ? "" : t(meta?.unitLabelKey ?? "core.library.unitDoc")}
                            </span>
                          </CardContent>
                        </Card>
                      )
                      return (
                        <div
                          key={col.id}
                          onContextMenu={(e) => handleCardContextMenu(e, col)}
                          className="group relative"
                        >
                          {selectionMode && (
                            <span
                              role="checkbox"
                              aria-checked={checked}
                              tabIndex={0}
                              onClick={(e) => {
                                e.preventDefault()
                                e.stopPropagation()
                                toggleSelect(col.id)
                              }}
                              onKeyDown={(e) => {
                                if (e.key === " " || e.key === "Enter") {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  toggleSelect(col.id)
                                }
                              }}
                              className={cn(
                                "absolute left-2.5 top-2.5 z-20 flex size-7 cursor-pointer items-center justify-center rounded border bg-background/90 shadow-sm transition-colors sm:size-5",
                                checked
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : "border-border text-transparent group-hover:border-primary/60",
                              )}
                            >
                              <Check className="size-3.5" />
                            </span>
                          )}
                          {selectionMode ? (
                            <button type="button" onClick={() => toggleSelect(col.id)} className="block w-full cursor-pointer text-left">
                              {card}
                            </button>
                          ) : isFolder ? (
                            // 纯目录文件夹：进入文件管理器视图并直接展开该目录
                            <button
                              type="button"
                              onClick={() => {
                                setManagerPathId(col.id)
                                setMode("manager")
                              }}
                              className="block w-full text-left"
                            >
                              {card}
                            </button>
                          ) : href ? (
                            <Link to={href} className="block">
                              {card}
                            </Link>
                          ) : (
                            <div>{card}</div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {filteredCollections.map((col) => {
                      const isFolder = col.kind === "folder"
                      const meta = kindMeta[col.kind]
                      const Icon = isFolder ? FolderTree : kindIcon(meta)
                      const href = isFolder ? "" : kindHref(meta, col.id)
                      const convertActions = convertActionsFor(col)
                      const checked = selectionMode && selected.has(col.id)
                      const row = (
                        <div
                          className={cn(
                            "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-3 text-sm transition-colors hover:bg-accent/40 sm:flex-nowrap sm:px-4",
                            checked && "border-primary bg-primary/5",
                          )}
                        >
                          <Icon className="size-4 shrink-0 text-primary" />
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {col.name}
                          </span>
                          <Badge variant="secondary" className="shrink-0">
                            {isFolder ? t("core.library.folder") : t(meta?.labelKey ?? "core.library.kindNote")}
                          </Badge>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {isFolder ? "" : t(meta?.unitLabelKey ?? "core.library.unitDoc")}
                          </span>
                          {convertActions.length > 0 && (
                            <span className="flex shrink-0 flex-wrap items-center gap-0.5">
                              {convertActions.map((a) => {
                                const CvtIcon = actionIcon(a.convertIcon)
                                return (
                                  <span
                                    key={a.id}
                                    role="button"
                                    tabIndex={0}
                                    className="inline-flex min-h-11 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:text-primary focus-visible:outline-none sm:min-h-0 sm:h-6"
                                    onClick={(e) => {
                                      e.preventDefault()
                                      e.stopPropagation()
                                      a.onConvert?.(col, { libraryId: current.id, refresh, navigate, prompt, confirm })
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault()
                                        e.stopPropagation()
                                        a.onConvert?.(col, { libraryId: current.id, refresh, navigate, prompt, confirm })
                                      }
                                    }}
                                  >
                                    {CvtIcon && <CvtIcon className="size-3" />}
                                    {t(a.convertLabel ?? "")}
                                  </span>
                                )
                              })}
                            </span>
                          )}
                        </div>
                      )
                      return (
                        <div
                          key={col.id}
                          onContextMenu={(e) => handleCardContextMenu(e, col)}
                          className="group relative"
                        >
                          {selectionMode && (
                            <span
                              role="checkbox"
                              aria-checked={checked}
                              tabIndex={0}
                              onClick={(e) => {
                                e.preventDefault()
                                e.stopPropagation()
                                toggleSelect(col.id)
                              }}
                              onKeyDown={(e) => {
                                if (e.key === " " || e.key === "Enter") {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  toggleSelect(col.id)
                                }
                              }}
                              className={cn(
                                "absolute left-1.5 top-1/2 z-20 flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded border bg-background/90 shadow-sm transition-colors sm:size-5",
                                checked
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : "border-border text-transparent group-hover:border-primary/60",
                              )}
                            >
                              <Check className="size-3.5" />
                            </span>
                          )}
                          {selectionMode ? (
                            <button type="button" onClick={() => toggleSelect(col.id)} className="block w-full cursor-pointer text-left">
                              {row}
                            </button>
                          ) : isFolder ? (
                            // 纯目录文件夹：进入文件管理器视图并直接展开该目录
                            <button
                              type="button"
                              onClick={() => {
                                setManagerPathId(col.id)
                                setMode("manager")
                              }}
                              className="block w-full text-left"
                            >
                              {row}
                            </button>
                          ) : href ? (
                            <Link to={href} className="block">
                              {row}
                            </Link>
                          ) : (
                            <div>{row}</div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              ) : (
                <p className="text-sm text-muted-foreground">
                  {search ? t("core.library.noSearchResults") : t("core.library.emptyFolders")}
                </p>
              )
            ) : (
              <p className="text-sm text-muted-foreground">{t("core.library.selectPlaceholder")}</p>
            )}
          </>
        )}
        </>
        )}
      </section>

      {/* 右键菜单 + 移动到弹窗（作用于当前库的顶层集合卡片） */}
      {ctxMenu && (
        <EntryContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          title={ctxMenu.item.name}
          items={contextMenuItems(ctxMenu.item, ops, t)}
          onClose={() => setCtxMenu(null)}
        />
      )}
      <MoveDialog
        open={ops.moveTarget !== null}
        onClose={() => ops.setMoveTarget(null)}
        excludeLibraryIds={ops.moveTarget?.excludeLibraryIds ?? []}
        requireFolder={ops.moveTarget?.requireFolder ?? false}
        onSubmit={ops.submitMove}
      />
    </div>
  )
}

function NewLibraryDialog({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [open, setOpen] = useState(false)
  const t = useT()

  async function create() {
    if (!name.trim()) return
    try {
      await api.createLibrary(name.trim(), description.trim())
      toast.success(t("core.library.createdLib"))
      setName("")
      setDescription("")
      setOpen(false)
      onCreated()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("core.edit.createFailed"))
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Plus className="size-4" />
          {t("common.create")}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("core.library.newLibTitle")}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>{t("common.name")}</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("core.library.namePlaceholder")} />
          </div>
          <div className="space-y-1.5">
            <Label>{t("core.library.descriptionOptional")}</Label>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("core.library.descPlaceholder")} />
          </div>
        </div>
        <DialogFooter>
          <Button onClick={create} disabled={!name.trim()}>{t("common.create")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
