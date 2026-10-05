#!/usr/bin/env bash
# ============================================================================
# MetaPilot 服务器初始化脚本
#
# 幂等：可重复执行。已安装的包、已存在的用户与目录、已存在的站点配置
#       都不会被破坏或重复创建（目录只校正属主权限，文件写前自动备份）。
#
# 安全红线：
#   * 绝不覆盖 /etc/nginx/ 下其它站点的配置（我们只写 conf.d/<域名>.conf 一个文件）
#   * 绝不操作宝塔面板（/www/server/panel）及其站点配置
#   * 绝不生成或硬编码访问口令（只生成随机的 AUTH_SECRET）
#
# 用法：
#   sudo bash deploy/scripts/provision-server.sh
#   SITE_DOMAIN=example.com sudo -E bash deploy/scripts/provision-server.sh
# ============================================================================
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

# ========================= 本脚本专属开关 =========================
NODE_MAJOR="${NODE_MAJOR:-20}"        # Node.js 大版本（前端构建需要）
INSTALL_NODE="${INSTALL_NODE:-auto}"  # auto=已装则跳过 / force=强制装
# ====================================================================

require_root "$0"

log "站点域名：${SITE_DOMAIN}"
log "部署根目录：${DEPLOY_ROOT}"
log "运行用户：${SERVICE_USER}"

# ---------------------------------------------------------------------------
# ① 基础工具
# ---------------------------------------------------------------------------
step "① 基础工具"
# 包装 apt-get：已安装则跳过（幂等的关键）
apt_ensure() {
  local pkg="$1"
  if dpkg -s "$pkg" >/dev/null 2>&1; then
    ok "已安装，跳过：${pkg}"
  else
    log "安装：${pkg}"
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$pkg"
  fi
}
apt_ensure curl
apt_ensure ca-certificates
apt_ensure gnupg
apt_ensure rsync
apt_ensure nginx

# ---------------------------------------------------------------------------
# ② Python 3 + venv + pip
# ---------------------------------------------------------------------------
step "② Python 3 / venv / pip"
apt_ensure python3
apt_ensure python3-venv
apt_ensure python3-pip
# 精简镜像上编译 numpy / faiss 等需要编译工具链
apt_ensure build-essential
ok "Python $(python3 -V 2>&1 | awk '{print $2}')"

# ---------------------------------------------------------------------------
# ③ Node.js + pnpm
# ---------------------------------------------------------------------------
step "③ Node.js ${NODE_MAJOR} + pnpm"
if [[ "$INSTALL_NODE" == "force" ]] || ! command -v node >/dev/null 2>&1 \
   || ! node -v | grep -qE "^v${NODE_MAJOR}\."; then
  log "安装 Node.js ${NODE_MAJOR}.x（NodeSource）"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs
else
  ok "Node.js 已就绪：$(node -v)"
fi
# pnpm 走 corepack，避免 npm 全局安装带来的权限与版本漂移
if command -v corepack >/dev/null 2>&1; then corepack enable pnpm 2>/dev/null || true; fi
if ! command -v pnpm >/dev/null 2>&1; then
  log "安装 pnpm"
  npm install -g pnpm@latest >/dev/null
fi
ok "pnpm：$(pnpm -v 2>/dev/null || echo '未就绪')"

# ---------------------------------------------------------------------------
# ④ certbot
# ---------------------------------------------------------------------------
step "④ certbot"
apt_ensure certbot
# 本项目用 webroot 模式，nginx plugin 装不上也不影响
apt_ensure python3-certbot-nginx || warn "python3-certbot-nginx 安装失败（本项目用 webroot 模式，可忽略）"
ok "$(certbot --version 2>&1 | head -1)"

# ---------------------------------------------------------------------------
# ⑤ 服务用户与目录
# ---------------------------------------------------------------------------
step "⑤ 服务用户与目录"
if id -u "$SERVICE_USER" >/dev/null 2>&1; then
  ok "用户已存在：${SERVICE_USER}"
else
  # 系统用户 + nologin：即使被攻破也不能拿到交互式 shell
  useradd --system --create-home --home-dir "${DEPLOY_ROOT}" \
          --shell /usr/sbin/nologin "$SERVICE_USER"
  ok "已创建系统用户：${SERVICE_USER}"
fi
getent group "$SERVICE_GROUP" >/dev/null || groupadd --system "$SERVICE_GROUP"

# 权限矩阵（路径 : 属主 : 权限）
#   shared 0700 —— 内含 .env（访问口令 + 签名密钥），必须只有服务用户能读
#   data   0750 —— 库与用户数据
#   app    0755 —— 代码只读即可
#   cache  0750 —— Nginx worker 写入缓存的目录
declare -A DIRS=(
  ["${DEPLOY_ROOT}"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
  ["${APP_DIR}"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
  ["${APP_DIR}/client"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
  ["${BACKEND_SRC}"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
  ["${DATA_DIR}"]="${SERVICE_USER}:${SERVICE_GROUP}:0750"
  ["${SHARED_DIR}"]="${SERVICE_USER}:${SERVICE_GROUP}:0700"
  ["${SHARED_DIR}/pycache"]="${SERVICE_USER}:${SERVICE_GROUP}:0700"
  ["${VENV_DIR}"]="${SERVICE_USER}:${SERVICE_GROUP}:0750"
  ["${CACHE_DIR}"]="${NGINX_USER}:${NGINX_USER}:0750"
  ["${ACME_WEBROOT}"]="${NGINX_USER}:${NGINX_USER}:0755"
  ["${NGINX_LOG_DIR}"]="${NGINX_USER}:${NGINX_USER}:0750"
  ["${NGINX_SNIPPET_DIR}"]="root:root:0755"
)
for d in "${!DIRS[@]}"; do
  spec="${DIRS[$d]}"; owner="${spec%%:*}"; rest="${spec#*:}"
  grp="${rest%%:*}"; mode="${rest#*:}"
  if [[ -d "$d" ]]; then
    # 目录已存在：只校正属主与权限，绝不删除内容（幂等的关键）
    chown "$owner:$grp" "$d"; chmod "$mode" "$d"
  else
    mkdir -p "$d"; chown "$owner:$grp" "$d"; chmod "$mode" "$d"
    ok "已创建 ${d}"
  fi
done

# ---------------------------------------------------------------------------
# ⑥ .env（口令与密钥）
# ---------------------------------------------------------------------------
step "⑥ .env"
if [[ -f "$ENV_FILE" ]]; then
  # 关键：已存在就**原样保留**。重跑脚本绝不能把运维改过的访问口令打回占位符，
  # 否则用户精心设置的口令会在某次例行初始化后突然失效。
  ok ".env 已存在，原样保留（口令与密钥不会因重跑脚本而失效）"
else
  cat > "$ENV_FILE" <<EOF
# ==========================================================================
# MetaPilot 服务端环境变量
# 含敏感信息，权限 0600、属主 ${SERVICE_USER}。切勿提交到 git。
# 修改后：systemctl restart metapilot
# ==========================================================================

# --- 鉴权 ---
# 站点访问口令（用户在登录页输入的那个）。
# 初始化脚本**不会**替你设置口令 —— 它只生成下面的随机签名密钥。
# 请务必自己改成强口令！
METAPILOT_SITE_PASSWORD=__CHANGE_ME__

# 会话签名密钥：已登录会话靠它防伪造。本脚本随机生成，请勿泄露。
# 泄露后的处置：改这一行 → systemctl restart metapilot，所有会话立即失效。
METAPILOT_AUTH_SECRET=$(gen_secret)

# --- 路径 ---
METAPILOT_ENV_FILE=${SHARED_DIR}/.env
METAPILOT_DATA_DIR=${DATA_DIR}
METAPILOT_FRONTEND_DIST=${FRONTEND_DIST}

# --- 服务 ---
BACKEND_HOST=127.0.0.1
BACKEND_PORT=8000
# 服务器上不自动拉起本地向量模型（会下载数 GB 资源并拖慢启动）
EMBEDDING_AUTO_START=false

# --- 可选：AI 网关（留空即关闭）---
# MINIMAX_API_KEY=
# MINIMAX_BASE_URL=https://api.minimaxi.com/v1
# MINIMAX_MODEL=MiniMax-M3
EOF
  ok "已生成 ${ENV_FILE}"
fi
# 无论新建还是已存在，都确保权限收紧
chown "${SERVICE_USER}:${SERVICE_GROUP}" "$ENV_FILE"
chmod 0600 "$ENV_FILE"

# 若口令仍是占位符，提醒但不阻断（首次部署时用户可能还没想好口令）
if grep -q '^METAPILOT_SITE_PASSWORD=__CHANGE_ME__$' "$ENV_FILE"; then
  warn "访问口令仍是占位符 __CHANGE_ME__，请手工设置后再对外开放：nano ${ENV_FILE}"
fi

# ---------------------------------------------------------------------------
# ⑦ Nginx 站点配置
# ---------------------------------------------------------------------------
step "⑦ Nginx 站点配置"
SITE_CONF="$(install_site_conf)"
maybe_install_compression_extra "$SITE_CONF"

# logrotate
install -m 0644 "${DEPLOY_SRC}/nginx/logrotate-metapilot.conf" "/etc/logrotate.d/metapilot"
sed -i "s|/www/wwwlogs/mp\.yunchengai\.site|${NGINX_LOG_DIR}/${SITE_DOMAIN}|g" \
       "/etc/logrotate.d/metapilot"
ok "logrotate 配置已安装"

# ---------------------------------------------------------------------------
# ⑧ 防火墙
# ---------------------------------------------------------------------------
step "⑧ 防火墙"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 80/tcp  comment 'MetaPilot HTTP (ACME + HTTPS 跳转)' >/dev/null
  ufw allow 443/tcp comment 'MetaPilot HTTPS' >/dev/null
  ok "ufw 已放行 80/443"
elif command -v firewall-cmd >/dev/null 2>&1; then
  firewall-cmd --permanent --add-service=http  >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-service=https >/dev/null 2>&1 || true
  firewall-cmd --reload >/dev/null 2>&1 || true
  ok "firewalld 已放行 80/443"
else
  warn "未检测到 ufw/firewalld。若云服务器另配了安全组，请手工放行 80/443。"
fi

# ---------------------------------------------------------------------------
# ⑨ systemd 服务
# ---------------------------------------------------------------------------
step "⑨ systemd 服务"
mkdir -p "$(dirname "$SERVICE_FILE")"
render_template "${DEPLOY_SRC}/systemd/metapilot.service" "$SERVICE_FILE"
chmod 0644 "$SERVICE_FILE"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
ok "已安装并 enable ${SERVICE_FILE}（首次启动由 deploy.sh 完成）"

# ---------------------------------------------------------------------------
# ⑩ 校验并重载 Nginx
# ---------------------------------------------------------------------------
step "⑩ 校验并重载 Nginx"
reload_nginx

# ---------------------------------------------------------------------------
cat <<EOF

${_C_B}==================== 初始化完成 ====================${_C_0}

下一步：

 1. 设置访问口令（脚本刻意不代设，避免口令出现在任何脚本/日志里）：
      nano ${ENV_FILE}
      # 把 METAPILOT_SITE_PASSWORD=__CHANGE_ME__ 改成你自己的口令

 2. 签发 HTTPS 证书：
      bash deploy/scripts/issue-cert.sh

 3. 首次部署（同步代码 + 构建前端 + 导入课程内容）：
      bash deploy/scripts/deploy.sh

说明：
 - /etc/nginx/ 下其它站点配置**未被触碰**，我们只写 ${NGINX_CONF_DIR}/${SITE_DOMAIN}.conf。
 - 宝塔面板未做任何改动。
EOF
