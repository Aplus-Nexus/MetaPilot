#!/usr/bin/env bash
# ============================================================================
# MetaPilot 服务器初始化脚本
#
# 目标机器：OpenCloudOS 9.4（RHEL 系，dnf/yum）+ 宝塔面板 + nginx 1.28.3
#
# 幂等：可重复执行。已安装的包、已存在的用户与目录、已存在的站点配置
#       都不会被破坏或重复创建（目录只校正属主权限，文件写前自动备份）。
#
# 安全红线（这台机器上还跑着 17 个别人的站点）：
#   * 不安装 / 不重装 / 不升级 nginx —— 它由宝塔托管，装了会跟宝塔打架
#     （dnf 的 nginx 会往 /usr/sbin/nginx 与 /etc/nginx 落文件）
#   * 不动 /www/server/panel/ 下的任何东西
#   * 不碰 /www/server/panel/vhost/nginx/ 里的其它站点配置
#   * 不占用 8000 端口（同机 tests/qjy_backend 已在用）
#   * 不生成或硬编码访问口令（只生成随机的 AUTH_SECRET）
#
# 【前端为什么不在服务器上构建】
#   服务器 Node 是 v18.20.8，而 Vite 8 要求 ^20.19.0 || >=22.12.0，根本跑不起来；
#   可用内存也只剩约 1.1GB，构建必然失败。
#   所以前端在本地构建好 dist 再推上来（见 deploy.sh）。本脚本不装 Node/pnpm。
#
# 【证书为什么不在这里装】
#   本机证书链路由宝塔的 acme.sh 维护（/root/.acme.sh，已有 10 个域名在用）。
#   再装一套 certbot 会导致两个 CA 客户端各签各的、续期调度也要盯两份。
#   本脚本只**检查** acme.sh 是否存在，签发交给 issue-cert.sh。
#
# 用法：
#   sudo bash deploy/scripts/provision-server.sh
#   SITE_DOMAIN=example.com sudo -E bash deploy/scripts/provision-server.sh
# ============================================================================
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

require_root "$0"

log "站点域名：${SITE_DOMAIN}"
log "部署根目录：${DEPLOY_ROOT}"
log "运行用户：${SERVICE_USER}"
log "Nginx 二进制：${NGINX_BIN}"

# ---------------------------------------------------------------------------
# ① 基础工具
# ---------------------------------------------------------------------------
step "① 基础工具"
# 包装包管理器：已安装则跳过（幂等的关键）
# OpenCloudOS 9 是 RHEL 系，用 dnf（yum 在 9 里是 dnf 的软链）。
pkg_ensure() {
  local pkg="$1"
  if rpm -q "$pkg" >/dev/null 2>&1; then
    ok "已安装，跳过：${pkg}"
  else
    log "安装：${pkg}"
    dnf install -y -q "$pkg"
  fi
}
pkg_ensure curl
pkg_ensure ca-certificates
pkg_ensure rsync
pkg_ensure tar

# nginx 由宝塔托管，**绝不能**用包管理器碰它。
if [[ -x "$NGINX_BIN" ]]; then
  ok "Nginx 由宝塔托管，已就绪：$("$NGINX_BIN" -v 2>&1)"
else
  die "未找到 ${NGINX_BIN}。本脚本**不安装** nginx（避免与宝塔面板冲突）。
     请先在宝塔面板里安装 Nginx，再重跑本脚本。"
fi

# ---------------------------------------------------------------------------
# ② Python 3 + venv
# ---------------------------------------------------------------------------
step "② Python 3 / venv"
pkg_ensure python3
python3 -m venv --help >/dev/null 2>&1 \
  || die "python3 的 venv 模块不可用（需补 python3-pip-wheel 包），请先补齐"
ok "Python $(python3 -V 2>&1 | awk '{print $2}')"

# ---------------------------------------------------------------------------
# ③ 证书客户端（复用宝塔已有的 acme.sh）
# ---------------------------------------------------------------------------
step "③ 证书客户端（acme.sh）"
if [[ -x "$ACME_SH" ]]; then
  ok "acme.sh 已就绪：$("$ACME_SH" --version 2>&1 | head -1)"
else
  die "未找到 ${ACME_SH}。本脚本**不安装** CA 客户端。
     本机证书链路由宝塔的 acme.sh 维护，请先在宝塔面板里申请一次证书以装好它。"
fi

# ---------------------------------------------------------------------------
# ④ 目录与权限
# ---------------------------------------------------------------------------
step "④ 目录与权限"
# 服务用户复用 www（宝塔的所有站点都是 www:www）：
#   * nginx worker 也是 www，缓存目录/登录页的权限才能自洽
#   * 不额外建系统用户，减少一处需要长期维护的权限分叉
if id -u "$SERVICE_USER" >/dev/null 2>&1; then
  ok "用户已存在：${SERVICE_USER}"
else
  useradd --system --shell /sbin/nologin "$SERVICE_USER"
  ok "已创建系统用户：${SERVICE_USER}"
fi
getent group "$SERVICE_GROUP" >/dev/null || groupadd --system "$SERVICE_GROUP"

# 权限矩阵（路径 : 属主 : 权限）
#   shared 0750  —— 内含 .env（访问口令 + 签名密钥），只有服务用户可读
#   data   0750  —— 库与用户数据
#   app    0755  —— 代码只读即可
#   cache  0750  —— Nginx worker（www）要能写入缓存
#   *-webroot 0755 —— ACME 校验文件必须对匿名可读
declare -A DIRS=(
  ["${DEPLOY_ROOT}"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
  ["${APP_DIR}"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
  ["${DATA_DIR}"]="${SERVICE_USER}:${SERVICE_GROUP}:0750"
  ["${CONTENT_ROOT}"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
  ["${SHARED_DIR}"]="${SERVICE_USER}:${SERVICE_GROUP}:0750"
  ["${SHARED_DIR}/pycache"]="${SERVICE_USER}:${SERVICE_GROUP}:0750"
  ["${VENV_DIR}"]="${SERVICE_USER}:${SERVICE_GROUP}:0750"
  ["${CACHE_DIR}"]="${NGINX_USER}:${NGINX_USER}:0750"
  ["${ACME_WEBROOT}"]="${NGINX_USER}:${NGINX_USER}:0755"
  # 插件根：loader.py 用 parents[4] 定位，缺失会导致插件静默不加载
  ["${PLUGINS_EXT_REPO}"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
  ["${PLUGINS_CUSTOM_HOST}"]="${SERVICE_USER}:${SERVICE_GROUP}:0755"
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

# OpenCloudOS 默认开 SELinux。新建目录的上下文不对时，
# Nginx（www）会读不到文件，且报错只出现在 error_log 里。
# 有 restorecon 就修一遍，没有就跳过（不因此中断脚本）。
if command -v restorecon >/dev/null 2>&1 && [[ -d "${ACME_WEBROOT}" ]]; then
  restorecon -R "$ACME_WEBROOT" 2>/dev/null || true
fi

# ---------------------------------------------------------------------------
# ⑤ .env（口令与密钥）
# ---------------------------------------------------------------------------
step "⑤ .env"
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
# 端口 8123：8000 已被同机其它项目占用，本项目绝不碰。
BACKEND_HOST=127.0.0.1
BACKEND_PORT=${BACKEND_PORT}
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
# ⑥ Nginx 站点配置
# ---------------------------------------------------------------------------
step "⑥ Nginx 站点配置"
SITE_CONF="$(install_site_conf)"
maybe_install_compression_extra "$SITE_CONF"

# logrotate：宝塔自己的日志轮转不管我们这个文件名，单独配一份
install -m 0644 "${DEPLOY_SRC}/nginx/logrotate-metapilot.conf" "/etc/logrotate.d/metapilot"
sed -i "s|/www/wwwlogs/mp\.yunchengai\.site|${NGINX_LOG_DIR}/${SITE_DOMAIN}|g" \
       "/etc/logrotate.d/metapilot"
ok "logrotate 配置已安装"

# ---------------------------------------------------------------------------
# ⑦ 防火墙
# ---------------------------------------------------------------------------
step "⑦ 防火墙"
# 本机 firewalld 是 inactive —— 此时 --reload 会报错，
# 所以先判状态再决定要不要动。不因为「防火墙没开」就中断脚本。
if systemctl is-active --quiet firewalld 2>/dev/null; then
  firewall-cmd --permanent --add-service=http  >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-service=https >/dev/null 2>&1 || true
  firewall-cmd --reload >/dev/null 2>&1 || true
  ok "firewalld 运行中，已放行 80/443"
else
  ok "firewalld 未运行（inactive），无需放行端口"
  warn "若云厂商另配了安全组，请确认 80/443 已放行。"
fi

# ---------------------------------------------------------------------------
# ⑧ systemd 服务
# ---------------------------------------------------------------------------
step "⑧ systemd 服务"
# 宝塔的 sysv-generator nginx unit 不跟踪 master（Restart=no），崩溃后不会自愈。
# 安装原生 unit 到 /etc/systemd/system/nginx.service，优先级高于生成器产物。
install -m 0644 "${DEPLOY_SRC}/systemd/nginx.service" "/etc/systemd/system/nginx.service"
systemctl daemon-reload
systemctl enable nginx >/dev/null 2>&1 || true
ok "已安装 Nginx 原生自愈 unit"
mkdir -p "$(dirname "$SERVICE_FILE")"
render_template "${DEPLOY_SRC}/systemd/metapilot.service" "$SERVICE_FILE"
chmod 0644 "$SERVICE_FILE"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
ok "已安装并 enable ${SERVICE_FILE}（首次启动由 deploy.sh 完成）"

# 每日完整用户数据备份：安装脚本、unit 与 timer。timer 的 Persistent=true
# 保证服务器在 03:30 关机时，下一次开机补跑。
install -m 0755 "${DEPLOY_SRC}/scripts/backup-data.sh" "/usr/local/sbin/metapilot-backup-data"
install -m 0644 "${DEPLOY_SRC}/systemd/metapilot-backup.service" "/etc/systemd/system/metapilot-backup.service"
install -m 0644 "${DEPLOY_SRC}/systemd/metapilot-backup.timer" "/etc/systemd/system/metapilot-backup.timer"
systemctl daemon-reload
systemctl enable --now metapilot-backup.timer >/dev/null 2>&1 || true
ok "已启用每日数据备份 timer"

# ---------------------------------------------------------------------------
# ⑨ 校验并重载 Nginx
# ---------------------------------------------------------------------------
step "⑨ 校验并重载 Nginx"
reload_nginx

# ---------------------------------------------------------------------------
cat <<EOF

${_C_B}==================== 初始化完成 ====================${_C_0}

下一步：

  1. 设置访问口令（脚本刻意不代设，避免口令出现在任何脚本/日志里）：
       nano ${ENV_FILE}
       # 把 METAPILOT_SITE_PASSWORD=__CHANGE_ME__ 改成你自己的口令

  2. 签发 HTTPS 证书（用宝塔已有的 acme.sh）：
       bash deploy/scripts/issue-cert.sh

  3. 首次部署（同步代码 + 前端在本地构建后推送 + 导入课程内容）：
       SSH_HOST=106.53.163.170 SSH_PORT=22 SSH_USER=root bash deploy/scripts/deploy.sh

说明：
  - nginx 由宝塔托管，本脚本未安装/未修改 nginx。
  - ${NGINX_CONF_DIR}/ 下其它站点配置**未被触碰**，我们只写 ${SITE_DOMAIN}.conf 一个文件。
  - snippet 放在 ${NGINX_SNIPPET_DIR}/（**不在** vhost include 目录里）。
  - 宝塔面板（/www/server/panel/）未做任何改动。
  - 8000 端口（tests/qjy_backend）未受影响，本项目用 ${BACKEND_PORT}。
EOF