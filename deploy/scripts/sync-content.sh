#!/usr/bin/env bash
# ============================================================================
# MetaPilot 内容合并脚本（把「已有库」与「课程包」一起上线）
#
# 两处内容源，**两者都要**：
#   A. 已有库   —— 仓库 core/backend/data（index.json + libraries/*.mpf + assets/）
#                  部署时由 deploy.sh 同步到 ${SEED_DATA_SRC}
#   B. 课程包   —— 仓库 courses/ 下 11 个课程包目录
#                  部署时由 deploy.sh 同步到 ${COURSES_SRC}
#
# 合并逻辑全部在 sync_content.py 里，复用项目自己的 CourseImporter，
# 绝不自造一套拼 JSON 的实现（资产落位规则很微妙，重写必然踩坑）。
#
# 幂等：库按名字复用（不重复建库），课程包按 manifest.id 作为 packageId
#       替换既有集合（不重复建同名文件夹），导入后清理旧集合的孤儿资产目录。
#
# 用法：
#   sudo bash deploy/scripts/sync-content.sh
#   DRY_RUN=1 sudo -E bash deploy/scripts/sync-content.sh    # 只报告不落盘
# ============================================================================
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

# ========================= 本脚本专属开关 =========================
DRY_RUN="${DRY_RUN:-0}"                     # 1 = 只报告不落盘
LIBRARY_NAME="${LIBRARY_NAME:-官方课程包}"  # 课程包统一导入的目标库名

# 内容合并会多次读写同一份 .mpf；并发部署绝不能同时进入。
# deploy.sh 会在停服务前先持有该锁并设置 CONTENT_SYNC_LOCK_HELD=1。
if [[ "${CONTENT_SYNC_LOCK_HELD:-0}" != "1" ]]; then
  mkdir -p "${DEPLOY_ROOT}/shared"
  exec 9>"${DEPLOY_ROOT}/shared/content-sync.lock"
  flock -n 9 || die "另一个内容同步/部署正在运行，请等待其完成"
fi
# ====================================================================

[[ -x "${VENV_DIR}/bin/python" ]] || die "虚拟环境不存在：${VENV_DIR}/bin/python
请先执行 provision-server.sh 创建 venv，或直接运行 deploy.sh（会自动创建）。"

[[ -d "$BACKEND_SRC" ]] || die "后端源码不存在：${BACKEND_SRC}"

DRY_FLAG=()
[[ "$DRY_RUN" == "1" ]] && DRY_FLAG=(--dry-run) && warn "DRY-RUN 模式：不会写入任何数据"

# 备份：内容合并会改 index.json 与 libraries/，先留一份回退点
BACKUP_DIR="${DEPLOY_ROOT}/shared/backups/content-$(date +%Y%m%d%H%M%S)"
if [[ -f "${DATA_DIR}/index.json" && "$DRY_RUN" != "1" ]]; then
  mkdir -p "$BACKUP_DIR"
  cp -a "${DATA_DIR}/index.json" "$BACKUP_DIR/" 2>/dev/null || true
  [[ -d "${DATA_DIR}/libraries" ]] && cp -a "${DATA_DIR}/libraries" "$BACKUP_DIR/" || true
  log "已备份现有库到 ${BACKUP_DIR}"
fi

log "后端源码：${BACKEND_SRC}"
log "数据目录：${DATA_DIR}"
log "已有库来源：${SEED_DATA_SRC}"
log "课程包来源：${COURSES_SRC}"

# ---------------------------------------------------------------------------
# 执行合并
# ---------------------------------------------------------------------------
# 用服务用户身份跑：数据目录属主是它，用 root 跑会产生 root 属主的文件，
# 之后服务进程反而没有写权限。
run_as_service() {
  [[ "$(id -u)" -eq 0 ]] || { "$@"; return; }
  if command -v setpriv >/dev/null 2>&1; then
    setpriv --reuid="$SERVICE_USER" --regid="$SERVICE_GROUP" --init-groups --inh-caps=-all -- "$@"
  elif command -v runuser >/dev/null 2>&1; then
    # setpriv 属于 util-linux，精简镜像上可能没装；runuser 是 shadow-utils 自带的
    runuser -u "$SERVICE_USER" -- "$@"
  else
    warn "setpriv 与 runuser 均不可用，将以当前用户执行（可能产生 root 属主文件）"
    "$@"
  fi
}

set +e
run_as_service "${VENV_DIR}/bin/python" "${DEPLOY_SRC}/scripts/sync_content.py" \
  --backend-src "$BACKEND_SRC" \
  --data-dir "$DATA_DIR" \
  --seed-dir "$SEED_DATA_SRC" \
  --courses-dir "$COURSES_SRC" \
  --library-name "$LIBRARY_NAME" \
  "${DRY_FLAG[@]}"
RC=$?
set -e

# 修正属主：脚本可能新建了文件，统一交还给服务用户
if [[ "$DRY_RUN" != "1" && "$(id -u)" -eq 0 ]]; then
  chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$DATA_DIR"
fi

if [[ $RC -ne 0 ]]; then
  die "内容合并失败（退出码 ${RC}）。
     若因数据损坏导致，可从备份恢复：
       cp -a ${BACKUP_DIR}/index.json ${DATA_DIR}/
       cp -a ${BACKUP_DIR}/libraries  ${DATA_DIR}/"
fi

# ---------------------------------------------------------------------------
# 关于「11 个课程包里只有 9 个能导入」
# ---------------------------------------------------------------------------
# courses/ 下有 11 个子目录，但其中：
#   - __pycache__ / _shared_scripts  不是课程包（无 manifest.json）
#   - demo-features / digital-image-processing 也没有 manifest.json
# 这两个的内容**已经以「库」的形式存在于 core/backend/data**
# （index.json 里的「演示功能库」「专业核心课 / 数字图像处理」），
# 由本脚本的 A 段（合并已有库）负责上线。
# 因此「两者都要」是完整满足的：9 个课程包走 B 段导入，
# 另外 2 个随已有库走 A 段上线，内容不会丢。
# 脚本会明确报告每个被跳过的目录及原因，不做任何静默处理。
# ---------------------------------------------------------------------------

ok "内容合并完成"
log "提示：内容变了属于「后端数据变更」，请确保部署后已清空 Nginx /api 缓存（deploy.sh 第 6 步）"
