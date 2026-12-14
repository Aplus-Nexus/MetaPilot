"""FastAPI 应用装配。

MetaPilot 核心 = 文档库阅读器：库-文档集-文档-小节 的浏览与 Markdown 阅读、
Markdown 笔记导入、插件管理。课程/学习/知识库等能力由外部插件仓库（backend-plugins-repo）下的插件提供。
"""
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

from .config import DATA_DIR, settings
from .version import VERSION as APP_VERSION
from .http_middleware import ContentCacheMiddleware, SiteAuthMiddleware
from .services.ai_config import AIConfig
from .services.ai_gateway import AIGateway
from .services.local_servers import LocalServersManager
from .services.ollama import OllamaClient
from .services.site_auth import AuthManager
from .storage.store import LibraryStore
from .api import ai_chat, ai_settings, auth as auth_router, bulk, documents, kinds, libraries, mpf, notes, ollama, plugin_store, plugins, stats_core
from .api import settings as settings_router
from .plugins.base import manager
from .plugins.loader import load_plugins
from .services.importer import CourseImporter
from .services.mpf import register_core_mpf_types
from .services.stats_core import init_stats_core
from .stats_widgets import register_core_widgets


@asynccontextmanager
async def lifespan(app: FastAPI):
    # 本地向量服务随后端启动后台自动加载（不阻塞启动）：
    # 若服务进程已存活（如上次后端退出后遗留）则直接复用，退出重进不再重新加载。
    gw: AIGateway = app.state.ai_gateway
    if settings.embedding_auto_start and gw.config.embedding_provider == "local_transformers":
        try:
            res = app.state.local_servers.start("embedding", wait_ready=False)
            print(f"[main] embedding 服务: {res.get('message', res)}")
        except Exception as e:
            print(f"[main] 自动启动 embedding 服务失败: {e}")
    yield


app = FastAPI(title="MetaPilot", version=APP_VERSION, lifespan=lifespan)

# 中间件顺序（Starlette 中「后 add 的在最外层」）：
#   CORS（最外，保证 401/304 也带 CORS 头，前端 fetch 不会因缺头报 CORS 错）
#     └─ ContentCache（ETag / Cache-Control / 写后 Clear-Site-Data）
#         └─ SiteAuth（/api/** 内容接口统一 401）
# 鉴权放在路由解析之前：插件经 app.include_router 自行注册路由，路由级依赖覆盖不到它们。
app.add_middleware(SiteAuthMiddleware)
app.add_middleware(ContentCacheMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# 站点访问鉴权（未设置 METAPILOT_SITE_PASSWORD 时 authRequired=false，全部放行）
app.state.auth = AuthManager()

app.state.store = LibraryStore(DATA_DIR)

# 统一 AI 网关（核心 1.1.1）：所有插件经此中转调用 AI，密钥与地址不出核心
app.state.ai_gateway = AIGateway(DATA_DIR, AIConfig())
# 统一本地模型服务管理（向量 / 对话 / 重排，下载与启停）
app.state.local_servers = LocalServersManager(app.state.ai_gateway.config)
# 本机 ollama 集成（脱敏插件 / AI 洞察 ollama 模式共用；地址与模型取自 AI 配置）
app.state.ollama = OllamaClient(config=app.state.ai_gateway.config)

ASSETS_DIR = Path(DATA_DIR) / "assets" / "courses"
ASSETS_DIR.mkdir(parents=True, exist_ok=True)
app.state.importer = CourseImporter(app.state.store, ASSETS_DIR)

# 官方核心统计：访问记录 + 统计页 core 组件
init_stats_core(DATA_DIR, app.state.store)
register_core_widgets()
# 官方核心 .mpf 解析：doc / canvas 类型
register_core_mpf_types()

# 鉴权四件套自身不需要鉴权（否则无法登录）；其余内容接口统一挂 require_auth。
# 中间件已做全量兜底，这里再挂一层依赖是「双保险」：即便有人调整中间件顺序，
# 核心路由仍会先过鉴权，且行为（401 + JSON detail）在 OpenAPI 里也可见。
_auth_deps = [Depends(auth_router.require_auth)]

# 鉴权路由（/api/auth/*）豁免，其余内容接口默认鉴权
app.include_router(auth_router.router)
app.include_router(libraries.router, dependencies=_auth_deps)
app.include_router(documents.router, dependencies=_auth_deps)
app.include_router(bulk.router, dependencies=_auth_deps)
app.include_router(notes.router, dependencies=_auth_deps)
app.include_router(plugins.router, dependencies=_auth_deps)
app.include_router(plugin_store.router, dependencies=_auth_deps)
app.include_router(stats_core.router, dependencies=_auth_deps)
app.include_router(settings_router.router, dependencies=_auth_deps)
app.include_router(mpf.router, dependencies=_auth_deps)
app.include_router(kinds.router, dependencies=_auth_deps)
app.include_router(ai_settings.router, dependencies=_auth_deps)
app.include_router(ai_chat.router, dependencies=_auth_deps)
app.include_router(ollama.router, dependencies=_auth_deps)

# 插件系统：扫描 PLUGINS_DIR（源码默认工作区平级 backend-plugins-repo，可被 METAPILOT_PLUGINS_DIR 覆盖）
# 物理目录加载全部插件并挂载路由。
# 路由始终挂载；被禁用的插件由 requires_plugin 依赖在请求时返回 503 + 启用提示。
app.state.plugins = load_plugins(DATA_DIR)
for info in manager.list():
    plugin = manager.get(info["id"])
    if plugin is not None:
        plugin.register(app)


@app.get("/api/health")
def health():
    # contentVersion：对 index.json + libraries/*.mpf + assets/ 的 (路径, mtime, size) 稳定哈希。
    # 部署侧用它观察内容版本是否已随新课程/新资产变化（新增内容 → 版本号必变）。
    try:
        content_version = app.state.store.content_version()
    except OSError:
        # 探针不能因为磁盘瞬时异常整体 500，否则网关会把后端误判为不可用
        content_version = ""
    payload = {
        "ok": True,
        "version": APP_VERSION,
        "contentVersion": content_version,
    }
    # /api/health 对未授权者匿名开放（网关与探针需要），因此**不能**在这里
    # 泄露服务器绝对路径 —— 站点一旦上线，dataDir 会把磁盘布局与账号名
    # 一起暴露给公网。本地开发/桌面打包时鉴权本就没开，保持原有返回不变。
    if not app.state.auth.auth_required:
        payload["dataDir"] = str(DATA_DIR)
    return payload


@app.get("/api/ready")
def ready():
    """低频就绪探针：验证真实存储能力，但不执行全量内容哈希扫描。"""
    checks = app.state.store.storage_readiness()
    plugin_count = len(manager.list())
    checks["pluginsLoaded"] = plugin_count
    ok = bool(
        checks["dataDirWritable"]
        and checks["librariesDirReadable"]
        and checks["indexReadable"]
        and plugin_count > 0
    )
    payload = {"ok": ok, "checks": checks}
    return JSONResponse(payload, status_code=200 if ok else 503)


# ---------------- 桌面打包：托管前端构建产物（SPA） ----------------
# 前端 dist 目录由 Electron 通过 METAPILOT_FRONTEND_DIST 传入（打包后随应用资源目录携带）。
# 页面与 /api 同源，前端相对路径请求无需代理；未匹配 /api 的路径回退 index.html。
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

FRONTEND_DIST = os.environ.get("METAPILOT_FRONTEND_DIST", "").strip()
if FRONTEND_DIST and Path(FRONTEND_DIST).is_dir():
    class SPAStaticFiles(StaticFiles):
        """SPA 静态托管：文件存在则返回文件，否则回退 index.html。

        实现要点（两处都必须处理，缺一不可）：
        1. Starlette 的 StaticFiles.get_response 对缺失路径是
           **raise HTTPException(404)** 而非 return 一个 404 响应，
           覆写后判断 `response.status_code == 404` 永远不成立。
        2. 构造时传了 html=True，StaticFiles 内部会用 404.html /
           目录 index.html 回退；未命中时可能直接返回 index.html
           （200）而不抛异常。
        故这里先按前缀分流 API 请求，再对前端路由显式回退 index.html。
        """

        async def get_response(self, path: str, scope):
            # /api 路径必须在调用基类**之前**判定：构造时传了 html=True，
            # StaticFiles 内部会对未命中路径回退 index.html 并返回 200，
            # 既不抛异常、也无法靠状态码识别。若先调基类再判断，
            # 前端接口 404 会被当成 200 的 HTML 页面，破坏 fetch 的错误处理。
            # 注意：Starlette 传入的 path 在 Windows 上是 **反斜杠**
            # （实测 '/api/missing' → 'api\\missing'），用 'api/' 前缀判断
            # 在 Windows 上会永不成立，接口 404 便会被当成页面回退成 HTML。
            # 故两种分隔符都要匹配。
            is_api = path.startswith("api/") or path.startswith("api\\")
            if is_api:
                try:
                    return await StaticFiles.get_response(self, path, scope)
                except StarletteHTTPException:
                    return JSONResponse({"detail": "Not Found"}, status_code=404)
            # 其余是前端路由：命中则返回文件，未命中则回退 index.html
            try:
                return await StaticFiles.get_response(self, path, scope)
            except StarletteHTTPException as exc:
                if exc.status_code != 404:
                    raise
            try:
                return await StaticFiles.get_response(self, "index.html", scope)
            except StarletteHTTPException:
                # index.html 本身缺失说明构建产物不完整，如实报错
                raise HTTPException(status_code=404, detail="Not Found")

    app.mount("/", SPAStaticFiles(directory=FRONTEND_DIST, html=True), name="frontend")
    print(f"[main] 托管前端构建产物: {FRONTEND_DIST}")
