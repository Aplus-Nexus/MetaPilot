#!/usr/bin/env bash
# ============================================================================
# MetaPilot 部署脚本公共库
#
# 被 provision-server.sh / issue-cert.sh / deploy.sh / sync-content.sh 共同 source。
#
# 职责只有一个：把「所有脚本都要用到的路径与配置模板渲染」集中到一处，
# 避免每个脚本各写一份 sed，路径一改就漏改一处。
#
# 用法（调用方）：
#     source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"
# ============================================================================

# ==========================================================================
# 1. 可配置变量：想改部署行为，只改这一段（或用同名环境变量覆盖）
# ==========================================================================
SITE_DOMAIN="${SITE_DOMAIN:-mp.yunchengai.site}"
DEPLOY_ROOT="${DEPLOY_ROOT:-/www/wwwroot/metapilot}"     # 部署根目录

# --- 宝塔面板环境（OpenCloudOS 9 + 宝塔 nginx 1.28.3）---
# 这台机器上 nginx 由宝塔面板托管，**不是**系统包：
#   * 二进制 /www/server/nginx/sbin/nginx，配置根 /www/server/nginx/conf/
#   * /etc/nginx/ 不存在，往那里写等于写到虚无
#   * vhost 由主配置第 104 行 `include /www/server/panel/vhost/nginx/*.conf;` 加载
#   * worker 以 www:www 运行（uid 1000）
NGINX_BIN="${NGINX_BIN:-/www/server/nginx/sbin/nginx}"
NGINX_CONF_DIR="${NGINX_CONF_DIR:-/www/server/panel/vhost/nginx}"
NGINX_LOG_DIR="${NGINX_LOG_DIR:-/www/wwwlogs}"
NGINX_USER="${NGINX_USER:-www}"
# snippet 目录必须**在** vhost include 目录之外。
# /www/server/panel/vhost/nginx/*.conf 是全量 include 到 http{} 的，
# 若把只含 add_header / proxy_* 的片段放进那里，nginx -t 会直接失败。
NGINX_SNIPPET_DIR="${NGINX_SNIPPET_DIR:-/www/server/nginx/conf/metapilot}"

# 后端以 www 运行：nginx worker 也是 www，共享目录的属主/权限才能自洽。
# （与宝塔其它站点一致，避免出现「nginx 读得到、后端读不到」这类割裂权限）
SERVICE_USER="${SERVICE_USER:-www}"
SERVICE_GROUP="${SERVICE_GROUP:-www}"

SHARED_DIR="${DEPLOY_ROOT}/shared"                     # .env / venv / 登录页
APP_DIR="${DEPLOY_ROOT}/app"                           # rsync 进来的代码
DATA_DIR="${DEPLOY_ROOT}/data"                         # 用户数据（库/进度/资产）
CACHE_DIR="${DEPLOY_ROOT}/cache"                       # Nginx 代理缓存
ACME_WEBROOT="${SHARED_DIR}/acme-webroot"              # acme.sh webroot
LOGIN_HTML="${SHARED_DIR}/mp-login.html"               # 登录页
VENV_DIR="${SHARED_DIR}/venv"                          # Python 虚拟环境
ENV_FILE="${SHARED_DIR}/.env"                          # 环境变量（含口令与密钥）

# 插件宿主：backend/app/plugins/loader.py 用 __file__.parents[4] 定位这两个目录。
# 服务器上 app 在 ${DEPLOY_ROOT}/app，故 parents[4] == ${DEPLOY_ROOT}，
# 这两个目录**必须**落在部署根下，否则 ai_insight / symlink / themes 三个插件
# 会静默不加载（不报错、只是功能消失，极难排查）。
PLUGINS_EXT_REPO="${DEPLOY_ROOT}/backend-plugins-repo"  # 官方扩展插件仓库
PLUGINS_CUSTOM_HOST="${DEPLOY_ROOT}/plugins"           # 自定义插件宿主

FRONTEND_DIST="${APP_DIR}/client/dist"                 # 前端构建产物
BACKEND_SRC="${APP_DIR}/backend"                       # 后端源码
# 后端监听端口：**8000 已被同机其它项目占用**（tests/qjy_backend），绝不能动它。
BACKEND_PORT="${BACKEND_PORT:-8123}"
BACKEND_ORIGIN="${BACKEND_ORIGIN:-127.0.0.1:${BACKEND_PORT}}"

# --- 内容源（由 deploy.sh 从仓库 rsync 下来，sync-content.sh 再合并进 DATA_DIR）---
CONTENT_ROOT="${DEPLOY_ROOT}/content"                 # 内容暂存区
COURSES_SRC="${CONTENT_ROOT}/courses"                 # 课程包目录（11 个课程包）
SEED_DATA_SRC="${CONTENT_ROOT}/seed-data"             # 已有库（index.json / libraries / assets）

SERVICE_NAME="metapilot"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"

# --- 证书：本机用 acme.sh（宝塔自带），没有 certbot ---
ACME_HOME="${ACME_HOME:-/root/.acme.sh}"
ACME_SH="${ACME_SH:-${ACME_HOME}/acme.sh}"
# 证书安装位置：与宝塔其它站点保持一致的面板可见目录
CERT_DIR="${CERT_DIR:-/www/server/panel/vhost/cert/${SITE_DOMAIN}}"
CERT_FULLCHAIN="${CERT_DIR}/fullchain.pem"
CERT_PRIVKEY="${CERT_DIR}/privkey.pem"

# ==========================================================================
# 2. 仓库内路径（相对本文件定位，不依赖调用方的工作目录）
# ==========================================================================
_COMMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 允许外部覆盖 DEPLOY_SRC：远端执行时 deploy/ 已被推送到服务器，
# 路径与本地不同，调用方 export DEPLOY_SRC=... 即可。
DEPLOY_SRC="${DEPLOY_SRC:-$(cd "${_COMMON_DIR}/.." && pwd)}"   # core/deploy/
REPO_ROOT="${REPO_ROOT:-$(cd "${DEPLOY_SRC}/.." && pwd)}"     # core/（代码仓库根）

# 工作区根：core/ 与 courses/ 的共同父目录。
# deploy/ 与代码同仓库（core/deploy/），但**内容源** courses/ 在仓库之外，
# 故单独定位一个变量，避免把 REPO_ROOT 一律上溯一级而连代码路径一起弄错。
# 远端执行时用 WORKSPACE_ROOT 覆盖即可。
WORKSPACE_ROOT="${WORKSPACE_ROOT:-$(cd "${REPO_ROOT}/.." && pwd)}"

# ==========================================================================
# 3. 日志函数
# ==========================================================================
if [[ -t 1 ]]; then
  _C_B=$'\033[1m'; _C_R=$'\033[31m'; _C_G=$'\033[32m'
  _C_Y=$'\033[33m'; _C_BL=$'\033[34m'; _C_0=$'\033[0m'
else
  _C_B=""; _C_R=""; _C_G=""; _C_Y=""; _C_BL=""; _C_0=""
fi
log()  { printf "${_C_BL}[MetaPilot]${_C_0} %s\n" "$*"; }
ok()   { printf "${_C_G}  ✓${_C_0} %s\n" "$*"; }
warn() { printf "${_C_Y}  !${_C_0} %s\n" "$*"; }
die()  { printf "${_C_R}[失败]${_C_0} %s\n" "$*" >&2; exit 1; }
step() { printf "\n${_C_B}── %s ──${_C_0}\n" "$*"; }

require_root() {
  [[ "$(id -u)" -eq 0 ]] || die "请以 root 执行：sudo bash $1"
}

# ==========================================================================
# 4. 配置模板渲染
# ==========================================================================
# 把 __XXX__ 占位符替换成真实路径。
# 所有 Nginx / systemd 模板都走这里，保证「一处定义、处处一致」。
render_template() {
  local src="$1" dst="$2"
  [[ -f "$src" ]] || die "找不到模板文件：${src}"

  sed \
    -e "s|__SITE_DOMAIN__|${SITE_DOMAIN}|g" \
    -e "s|__DEPLOY_ROOT__|${DEPLOY_ROOT}|g" \
    -e "s|__SHARED_DIR__|${SHARED_DIR}|g" \
    -e "s|__WEBROOT__|${ACME_WEBROOT}|g" \
    -e "s|__LOGIN_HTML__|${LOGIN_HTML}|g" \
    -e "s|__CACHE_DIR__|${CACHE_DIR}|g" \
    -e "s|__LOG_DIR__|${NGINX_LOG_DIR}|g" \
    -e "s|__SNIPPET_DIR__|${NGINX_SNIPPET_DIR}|g" \
    -e "s|__BACKEND_UPSTREAM_NAME__|metapilot_backend|g" \
    -e "s|__BACKEND_UPSTREAM__|${BACKEND_ORIGIN}|g" \
    -e "s|__BACKEND_PORT__|${BACKEND_PORT}|g" \
    -e "s|__CERT_DIR__|${CERT_DIR}|g" \
    -e "s|__SERVICE_USER__|${SERVICE_USER}|g" \
    -e "s|__SERVICE_GROUP__|${SERVICE_GROUP}|g" \
    "$src" > "$dst"
}

# 证书是否已签发并安装到位
has_cert() {
  [[ -f "$CERT_FULLCHAIN" && -f "$CERT_PRIVKEY" ]]
}

# ---------------------------------------------------------------------------
# install_site_conf
#   证书已存在 → 装完整配置（含 443 / 鉴权 / 缓存）
#   证书不存在 → 装引导配置（仅 80），否则 nginx -t 会因证书文件缺失而失败，
#                 进而导致 ACME 校验路径根本起不来（签证书需要 80 可用）。
#   幂等：重复执行只会覆盖我们自己的这一个文件，且写前自动备份。
# ---------------------------------------------------------------------------
install_site_conf() {
  local src site_conf

  # 【红线】snippet 绝不能落在 vhost include 目录里。
  # /www/server/panel/vhost/nginx/*.conf 会被全量 include 进 http{}，
  # 而 snippet 里全是裸的 add_header / proxy_* 指令（没有 server 包裹），
  # 放进去 nginx -t 会直接报 "\"add_header\" directive is not allowed here"。
  # 这是一个只在部署时才会暴露、且会连累同机全部站点报错的坑，必须挡住。
  case "${NGINX_SNIPPET_DIR}/" in
    "${NGINX_CONF_DIR}/"*)
      die "NGINX_SNIPPET_DIR (${NGINX_SNIPPET_DIR}) 位于 vhost include 目录 (${NGINX_CONF_DIR}) 内，会导致 nginx -t 失败"
      ;;
  esac

  site_conf="${NGINX_CONF_DIR}/${SITE_DOMAIN}.conf"

  mkdir -p "$NGINX_CONF_DIR" "$NGINX_SNIPPET_DIR"

  # snippets 必须先就位，站点配置里会 include 它们
  install -m 0644 "${DEPLOY_SRC}/nginx/snippets/mp-security-headers.conf" \
                   "${NGINX_SNIPPET_DIR}/mp-security-headers.conf"
  install -m 0644 "${DEPLOY_SRC}/nginx/snippets/mp-proxy-common.conf" \
                   "${NGINX_SNIPPET_DIR}/mp-proxy-common.conf"

  if has_cert; then
    src="${DEPLOY_SRC}/nginx/mp.yunchengai.site.conf"
    log "安装完整站点配置（含 443，证书 ${CERT_DIR}）"
  else
    src="${DEPLOY_SRC}/nginx/mp.yunchengai.site.bootstrap.conf"
    warn "尚未签发证书，安装引导配置（仅 80）"
  fi

  # 只覆盖我们自己命名的那一个文件，绝不碰同目录下其它站点
  if [[ -f "$site_conf" ]]; then
    cp -a "$site_conf" "${site_conf}.bak.$(date +%Y%m%d%H%M%S)"
  fi

  render_template "$src" "$site_conf"
  chmod 0644 "$site_conf"

  # 登录页：nginx worker 以 www 运行，shared 属主也是 www，可直接读
  if [[ -f "${DEPLOY_SRC}/nginx/mp-login.html" ]]; then
    install -m 0644 "${DEPLOY_SRC}/nginx/mp-login.html" "$LOGIN_HTML"
    chown "${SERVICE_USER}:${SERVICE_GROUP}" "$LOGIN_HTML" 2>/dev/null || true
  fi

  echo "$site_conf"
}

# ---------------------------------------------------------------------------
# maybe_install_compression_extra
#   brotli / gzip_static 是编译期可选模块，缺失时写进配置会让 nginx -t 直接失败。
#   所以先探测 nginx -V 再决定要不要 include。
# ---------------------------------------------------------------------------
maybe_install_compression_extra() {
  local site_conf="$1" extra_conf
  extra_conf="${NGINX_SNIPPET_DIR}/mp-compression-extra.conf"

  if ! "$NGINX_BIN" -V 2>&1 | grep -q -- '--with-http_brotli_module'; then
    warn "Nginx 未编译 brotli / gzip_static 模块，跳过扩展压缩（不影响功能）"
    return 0
  fi
  install -m 0644 "${DEPLOY_SRC}/nginx/snippets/mp-compression-extra.conf" "$extra_conf"
  grep -q 'mp-compression-extra.conf' "$site_conf" && return 0

  # 插到模板里的锚点行上，**不要**按「第一个 }」的位置猜 ——
  # 第一个 } 是 upstream 块的结尾，模板一改就会错位，
  # 把 http{} 级别的指令插到错误位置，nginx -t 会以很难懂的方式失败。
  local anchor='# __COMPRESSION_ANCHOR__'
  grep -qF "$anchor" "$site_conf" \
    || die "站点配置里找不到压缩锚点行（${anchor}），无法安全插入 brotli 配置"
  sed -i "s|^${anchor}\$|include ${extra_conf};|" "$site_conf"
  ok "已启用 brotli / gzip_static"
}

# ---------------------------------------------------------------------------
# reload_nginx
#   永远「先 -t 再 reload」：配置有错时不动正在跑的 Nginx，
#   否则一次手滑就会把同机所有站点一起搞挂（这台机器上还跑着 17 个别人的站点）。
#
#   二进制路径写死为宝塔的 /www/server/nginx/sbin/nginx —— 系统里没有
#   /usr/sbin/nginx，直接调 `nginx` 有可能命中错误的可执行文件。
# ---------------------------------------------------------------------------
reload_nginx() {
  if "$NGINX_BIN" -t; then
    # 宝塔的 nginx.pid 在部分故障恢复场景下可能为空；`nginx -s reload`
    # 此时只能报 invalid PID。systemd 已可靠跟踪 MainPID，直接向该进程发 HUP。
    local main_pid
    main_pid="$(systemctl show nginx -p MainPID --value 2>/dev/null || true)"
    if [[ "$main_pid" =~ ^[0-9]+$ && "$main_pid" -gt 0 ]]; then
      /bin/kill -HUP "$main_pid"
    else
      "$NGINX_BIN" -s reload
    fi
    ok "Nginx 已重载"
  else
    die "Nginx 配置校验失败，原配置保持不变（原因见上方 nginx -t 输出）"
  fi
}

# ---------------------------------------------------------------------------
# clear_nginx_cache
#   【新内容立即可见 · 腿②】见 README「缓存策略」。
#   部署后必须清空 /api 磁盘缓存，否则新发布的数据最长 7 天才对外可见。
#   （腿① 是浏览器侧的 Clear-Site-Data，由后端写操作触发，清不掉服务端缓存。）
# ---------------------------------------------------------------------------
clear_nginx_cache() {
  if [[ -d "${CACHE_DIR}/api" ]]; then
    local n
    n="$(find "${CACHE_DIR}/api" -type f 2>/dev/null | wc -l)"
    rm -rf "${CACHE_DIR:?}/api"/* 2>/dev/null || true
    ok "已清空 Nginx /api 缓存（${n} 个文件）—— 新内容立即可见"
  else
    mkdir -p "${CACHE_DIR}/api"
    # 属主必须是 nginx worker 用户：宝塔以 www 运行，缓存目录要由它写入
    chown "${NGINX_USER}:${NGINX_USER}" "${CACHE_DIR}/api" 2>/dev/null || true
    chmod 0750 "${CACHE_DIR}/api"
    ok "Nginx 缓存目录已就绪（当前为空）"
  fi
}

# ---------------------------------------------------------------------------
# gen_secret —— 生成随机 AUTH_SECRET
#   本库**从不**生成或硬编码访问口令：口令必须由人自己设定并写进 .env。
# ==========================================================================
gen_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    head -c 32 /dev/urandom | base64 | tr -d '\n'
  fi
}
