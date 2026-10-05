#!/usr/bin/env bash
# ============================================================================
# MetaPilot 部署脚本
#
# 【两种运行模式】
#
#  ① 本地模式（默认，从仓库目录执行）—— 日常开发用这个：
#       SSH_HOST=106.53.163.170 SSH_PORT=22 SSH_USER=root bash deploy/scripts/deploy.sh
#     流程：本机推送代码 → SSH 到服务器执行构建 / 内容合并 / 重启。
#
#  ② 服务器模式（源码已在服务器上时用）：
#       bash deploy/scripts/deploy.sh --server-only
#     流程：跳过推送，直接在服务器本机执行后续步骤。适合 CI runner 就在机器上的场景。
#
# 【幂等】
# 重复执行安全：推送只覆盖 app/ 下的代码，绝不触碰 data/ 与 shared/
# （访问口令、虚拟环境、用户数据都在那儿）。
#
# 【步骤】
#   1. 推送代码（core/ → app/）+ deploy/ + courses/ + 已有库种子
#   2. Python 虚拟环境与后端依赖
#   3. 构建前端（pnpm install --frozen-lockfile && pnpm run build）
#   4. 停服务 → 合并内容（已有库 + 课程包）→ 起服务
#   5. 健康检查；失败则回滚代码并报错退出
#   6. 清空 Nginx /api 缓存，让新内容立即可见
# ============================================================================
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

# ========================= 连接参数 =========================
# SSH_PORT 固定默认 22。~/.ssh/config 里若存在别的端口（跳板机），
# 这里**刻意不读取** —— 避免误连到别人的机器。端口只在显式指定时生效。
SSH_HOST="${SSH_HOST:-106.53.163.170}"
SSH_PORT="${SSH_PORT:-22}"
SSH_USER="${SSH_USER:-root}"
# ============================================================

SERVER_ONLY=0
SKIP_CONTENT=0
for arg in "$@"; do
  case "$arg" in
    --server-only)  SERVER_ONLY=1 ;;
    --skip-content) SKIP_CONTENT=1 ;;
    -h|--help)
      sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^#\{1,\} \{0,1\}//'
      exit 0 ;;
    *) die "未知参数：${arg}（可用：--server-only / --skip-content / -h）" ;;
  esac
done

# 远端执行时，deploy/ 位于服务器的 ${DEPLOY_ROOT}/deploy
REMOTE_DEPLOY_SRC="${DEPLOY_ROOT}/deploy"
if [[ "$SERVER_ONLY" -eq 1 ]]; then
  DEPLOY_SRC_LOCAL="$DEPLOY_SRC"
else
  DEPLOY_SRC_LOCAL="$REMOTE_DEPLOY_SRC"
fi

log "目标服务器：$([[ $SERVER_ONLY -eq 1 ]] && echo '（本机 / 服务器模式）' || echo "${SSH_USER}@${SSH_HOST}:${SSH_PORT}")"
log "部署根目录：${DEPLOY_ROOT}"
log "脚本来源：${DEPLOY_SRC_LOCAL}"

# ---------------------------------------------------------------------------
# 远端执行封装
#   run_bash <<'EOF' ... EOF     在远端执行一段 bash 脚本
#   run_cmd "命令..."             在远端执行单条命令
#
# 【为什么要在每段脚本前拼一段变量声明？】
# ssh **不会**转发本地的普通环境变量（除非服务端配了 AcceptEnv），
# 所以像 DEPLOY_ROOT、APP_DIR 这些值必须显式写进传给远端的脚本文本里，
# 否则远端 bash 会因为变量为空而把目录建到错误位置，甚至把数据写进根目录。
# run_bash 统一在脚本前面拼这段声明，调用方就不用每个 heredoc 都抄一遍。
# ---------------------------------------------------------------------------
SSH_OPTS=(-p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=30)

# 需要传给远端的路径变量（远端执行时 DEPLOY_SRC 指向服务器上的副本）
REMOTE_ENV_PREAMBLE="set -euo pipefail
DEPLOY_SRC='${DEPLOY_SRC_LOCAL}'
export DEPLOY_SRC
export DEPLOY_ROOT='${DEPLOY_ROOT}'
export SERVICE_USER='${SERVICE_USER}'
export SERVICE_GROUP='${SERVICE_GROUP}'
export APP_DIR='${APP_DIR}'
export DATA_DIR='${DATA_DIR}'
export SHARED_DIR='${SHARED_DIR}'
export VENV_DIR='${VENV_DIR}'
export CACHE_DIR='${CACHE_DIR}'
export ACME_WEBROOT='${ACME_WEBROOT}'
export LOGIN_HTML='${LOGIN_HTML}'
export BACKEND_SRC='${BACKEND_SRC}'
export FRONTEND_DIST='${FRONTEND_DIST}'
export COURSES_SRC='${COURSES_SRC}'
export SEED_DATA_SRC='${SEED_DATA_SRC}'
export NGINX_LOG_DIR='${NGINX_LOG_DIR}'
export SITE_DOMAIN='${SITE_DOMAIN}'"

if [[ "$SERVER_ONLY" -eq 1 ]]; then
  run_bash() { { printf '%s\n' "$REMOTE_ENV_PREAMBLE"; cat; } | bash -s; }
  run_cmd()  { "$@"; }
else
  run_bash() { { printf '%s\n' "$REMOTE_ENV_PREAMBLE"; cat; } | ssh "${SSH_OPTS[@]}" "${SSH_USER}@${SSH_HOST}" 'bash -s'; }
  run_cmd()  { ssh "${SSH_OPTS[@]}" "${SSH_USER}@${SSH_HOST}" "$@"; }
fi


# ===========================================================================
# 步骤 1：推送代码与内容源
# ===========================================================================
# 排除清单：这些东西既占空间又不该上服务器
EXCLUDES=(
  --exclude='.git/' --exclude='.github/' --exclude='.idea/' --exclude='.vscode/' --exclude='.reasonix/'
  --exclude='node_modules/'
  --exclude='__pycache__/' --exclude='*.pyc' --exclude='.pytest_cache/' --exclude='.mypy_cache/'
  --exclude='*.log' --exclude='.env' --exclude='.env.*'
  --exclude='dist/' --exclude='build/'          # 构建产物在服务器上现生成
  --exclude='electron/'                          # 桌面打包用不上
  --exclude='backend/data/'                      # 本机个人运行状态与个人数据，绝不上线
  --exclude='*.spec'
  --exclude='.pytest_cache/'
)

# push_tree <本地源目录> <远端目标目录> <是否删除多余文件 0|1>
push_tree() {
  local src="$1" dst="$2" do_delete="${3:-0}"

  if [[ "$SERVER_ONLY" -eq 1 ]]; then
    warn "[服务器模式] 跳过推送 ${src} → ${dst}（假定源码已在 ${dst}）"
    return 0
  fi
  [[ -d "$src" ]] || die "源目录不存在：${src}"

  if command -v rsync >/dev/null 2>&1; then
    local extra=()
    [[ "$do_delete" == "1" ]] && extra=(--delete)
    log "推送 ${src} → ${dst}（rsync）"
    # --delete 只删「远端有、本地没有且未被 exclude 保护」的文件。
    # 我们**不用** --delete-excluded，所以 data/、.env 等永远受保护。
    rsync -az --stats "${extra[@]}" "${EXCLUDES[@]}" \
      -e "ssh -p ${SSH_PORT} -o BatchMode=yes" \
      "${src%/}/" "${SSH_USER}@${SSH_HOST}:${dst}/"
  else
    # rsync 不可用时的兜底（Windows 的 Git Bash 常常不带 rsync）：
    # tar over ssh。语义上不删除远端多余文件（覆盖式更新）。
    # 构建产物目录在推送前已显式删除，所以不会残留旧构建。
    warn "本机无 rsync，改用 tar over ssh（不删除远端多余文件）"
    log "推送 ${src} → ${dst}（tar）"
    tar -czf - -C "${src%/}" . \
      | ssh "${SSH_OPTS[@]}" "${SSH_USER}@${SSH_HOST}" \
          "mkdir -p '${dst}' && tar -xzf - -C '${dst}'"
  fi
  ok "已推送 ${src}"
}

step "步骤 1/6：推送代码与内容源"

# 1.1 先清远端构建产物，避免 tar 模式下残留旧的 dist / node_modules
run_cmd "rm -rf '${APP_DIR}/client/dist' '${APP_DIR}/client/node_modules'"

# 1.2 主仓库代码（core/：React 前端 + FastAPI 后端 + 本部署脚本）
#     REPO_ROOT 本身就是 core/（deploy/ 在 core/deploy/ 之下），不要再上溯一级。
push_tree "${REPO_ROOT}" "$APP_DIR" 1

# 1.3 部署脚本自身（远端执行后续步骤时要用）
push_tree "${DEPLOY_SRC}" "$REMOTE_DEPLOY_SRC" 0

# 1.4 课程包（11 个目录，与 core/ 平级 → 位于 WORKSPACE_ROOT/courses，单独推）
push_tree "${WORKSPACE_ROOT}/courses" "$COURSES_SRC" 1

# 1.5 已有库种子：只取内容。本机 backend/data 里的 progress/answers/stats
#     等个人使用状态与个人数据绝不上线（见 sync_content.py 的 SEED_KEEP_TOP）。
push_tree "${REPO_ROOT}/backend/data" "$SEED_DATA_SRC" 1

# 备份当前版本，供步骤 5 回滚
run_bash <<'REMOTE_BACKUP'
set -euo pipefail
source "${DEPLOY_SRC}/scripts/_common.sh"
TS="$(date +%Y%m%d%H%M%S)"
BK="${DEPLOY_ROOT}/shared/rollback/${TS}"
mkdir -p "${DEPLOY_ROOT}/shared/rollback"
# 只备份后端源码与前端产物（体量可控）；data/ 由 sync-content.sh 单独备份
[[ -d "${APP_DIR}/backend" ]]    && cp -a "${APP_DIR}/backend"    "${BK}/backend"
[[ -d "${APP_DIR}/client/dist" ]] && cp -a "${APP_DIR}/client/dist" "${BK}/dist"
echo "$TS" > "${DEPLOY_ROOT}/shared/rollback/LATEST"
chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$BK" 2>/dev/null || true
echo "  ✓ 已备份上一版本到 ${BK}"
REMOTE_BACKUP

# ===========================================================================
# 步骤 2：Python 虚拟环境与后端依赖
# ===========================================================================
step "步骤 2/6：Python 虚拟环境与后端依赖"
run_bash <<'INNER'
set -euo pipefail
source "${DEPLOY_SRC}/scripts/_common.sh"
# 后端是**纯 Python 源码部署**，不打包成 wheel：
# 依赖少、启动快、报错直接指向真实源码行号，比装一层 wheel 更适合这种单应用部署。
[[ -d "$VENV_DIR" ]] || python3 -m venv "$VENV_DIR"
"$VENV_DIR/bin/pip" install -q --upgrade pip
# requirements.txt 里已固定的版本由 pip 处理；未固定的要求用 >=，交给 pip 解析。
# pip 对已满足的依赖会直接跳过，所以这一步本身是幂等的。
"$VENV_DIR/bin/pip" install -q -r "${BACKEND_SRC}/requirements.txt"
ok "Python 依赖就绪（$("$VENV_DIR/bin/python" -V)）"
INNER

# ===========================================================================
# 步骤 3：构建前端
# ===========================================================================
step "步骤 3/6：构建前端"
run_bash <<'INNER'
set -euo pipefail
source "${DEPLOY_SRC}/scripts/_common.sh"
cd "${APP_DIR}/client"

# --frozen-lockfile：lockfile 与 package.json 不一致时**直接失败**，
# 避免服务器上装出一棵与本地不同的依赖树 —— 这是构建不可复现的头号原因。
pnpm install --frozen-lockfile

# VITE_BACKEND_URL 只影响 vite **dev server** 的代理目标。
# 生产构建里前端一律走**同源相对路径** /api，由 Nginx 反代到后端，
# 所以这里不需要、也不应该把后端地址烤进 bundle（烤进去等于把内网拓扑公开）。
pnpm run build

[[ -f "${APP_DIR}/client/dist/index.html" ]] || { echo "构建产物缺少 index.html，构建失败"; exit 1; }
chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "${APP_DIR}/client/dist" 2>/dev/null || true
ok "前端构建完成（$(du -sh "${APP_DIR}/client/dist" | cut -f1)）"
INNER

# ===========================================================================
# 步骤 4：合并内容（停服务状态下做）
# ===========================================================================
step "步骤 4/6：合并内容（已有库 + 课程包）"
if [[ "$SKIP_CONTENT" -eq 1 ]]; then
  warn "已指定 --skip-content，跳过内容合并"
else
  run_bash <<'INNER'
set -euo pipefail
source "${DEPLOY_SRC}/scripts/_common.sh"
# 刻意**先停服务再合并**：内容合并会写 index.json 与 libraries/*.mpf，
# 若与运行中的后端并发写，后端内存里的库缓存会被覆盖，
# 用户正在进行的操作可能落到旧版本上（典型的丢失更新）。
# 站点只中断这几秒，比丢用户数据划算得多。
systemctl stop metapilot 2>/dev/null || true
if ! bash "${DEPLOY_SRC}/scripts/sync-content.sh"; then
  echo "  ! 内容合并失败，先把服务拉起来（哪怕内容是旧的），避免站点直接躺平"
  systemctl start metapilot 2>/dev/null || true
  exit 1
fi
INNER
fi

# ===========================================================================
# 步骤 5：启动服务 + 健康检查（失败自动回滚）
# ===========================================================================
step "步骤 5/6：启动服务并做健康检查"
run_bash <<'INNER'
set -euo pipefail
source "${DEPLOY_SRC}/scripts/_common.sh"

systemctl restart metapilot
ok "服务已重启，等待就绪…"

# 最多等 60 秒，每 2 秒探一次。
# 直接打 127.0.0.1:8000 而不是走 Nginx：探针不需要会话 Cookie，
# 绕开鉴权网关才能纯粹地检验「后端本身是否健康」（走 Nginx 只会拿到 401/登录页，
# 无论后端死活都是那个结果，探针就失去了意义）。
health=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:8000/api/health" >/dev/null 2>&1; then
    health=1; break
  fi
  sleep 2
done

if [[ "$health" -eq 1 ]]; then
  ok "健康检查通过：$(curl -fsS --max-time 3 'http://127.0.0.1:8000/api/health')"
  exit 0
fi

# ---------------- 回滚 ----------------
warn "健康检查失败，开始回滚"
TS="$(cat "${DEPLOY_ROOT}/shared/rollback/LATEST" 2>/dev/null || echo '')"
BK="${DEPLOY_ROOT}/shared/rollback/${TS}"
if [[ -n "$TS" && -d "${BK}/backend" ]]; then
  rm -rf "${APP_DIR}/backend"; cp -a "${BK}/backend" "${APP_DIR}/backend"
  if [[ -d "${BK}/dist" ]]; then
    rm -rf "${APP_DIR}/client/dist"; cp -a "${BK}/dist" "${APP_DIR}/client/dist"
  fi
  systemctl restart metapilot || true
  warn "已回滚到版本 ${TS}"
else
  warn "没有可用的历史版本可回滚"
fi
warn "后端日志（最后 30 行）："
journalctl -u metapilot -n 30 --no-pager 2>/dev/null || true
exit 1
INNER

# ===========================================================================
# 步骤 6：清理 Nginx 缓存，让新内容立即可见
# ===========================================================================
step "步骤 6/6：清理 Nginx /api 缓存"
run_bash <<'INNER'
set -euo pipefail
source "${DEPLOY_SRC}/scripts/_common.sh"
clear_nginx_cache
# 顺手确认登录页在位：缺了它，401 会变成 Nginx 默认错误页，用户完全不知道要输口令
[[ -f "$LOGIN_HTML" ]] || warn "登录页缺失：${LOGIN_HTML}"
INNER

log ""
log "==================== 部署完成 ===================="
cat <<EOF
 站点：https://${SITE_DOMAIN}/

 建议立刻验证：
   1) 打开站点 → 应出现口令登录页
   2) 输入 ${ENV_FILE} 里的 METAPILOT_SITE_PASSWORD → 应进入应用
   3) 库里应能看到「官方课程包」以及原有的各课程库

 排查入口：
   journalctl -u metapilot -f                     后端实时日志
   tail -f ${NGINX_LOG_DIR}/${SITE_DOMAIN}.error.log
EOF
