#!/usr/bin/env bash
# 完整备份 MetaPilot 用户数据（库、资产、进度、答案、考试、统计、插件配置）。
# 由 systemd timer 每日调用；也可手工执行。
#
# 一致性：先获取与运行中进程相同的 flock 文件锁，再 tar。各文件本身还有
# 唯一临时文件 + fsync 原子替换兜底，因此失败/中断不会产生半写备份。
set -euo pipefail

DEPLOY_ROOT="${DEPLOY_ROOT:-/www/wwwroot/metapilot}"
DATA_DIR="${DATA_DIR:-${DEPLOY_ROOT}/data}"
BACKUP_DIR="${BACKUP_DIR:-${DEPLOY_ROOT}/shared/backups/data}"
KEEP_DAILY="${KEEP_DAILY:-7}"
KEEP_WEEKLY="${KEEP_WEEKLY:-4}"

command -v flock >/dev/null || { echo "flock 不可用" >&2; exit 2; }
command -v tar >/dev/null || { echo "tar 不可用" >&2; exit 2; }
command -v sha256sum >/dev/null || { echo "sha256sum 不可用" >&2; exit 2; }
[ -d "$DATA_DIR" ] || { echo "数据目录不存在: $DATA_DIR" >&2; exit 2; }
mkdir -p "$BACKUP_DIR"

# 防止同一时刻两个备份任务重叠；拿不到锁说明已有任务在跑。
exec 7>"$BACKUP_DIR/.backup.lock"
flock -n 7 || { echo "已有备份任务在运行" >&2; exit 75; }

# 与 Python 端 StorageLock 完全一致的文件锁。按固定顺序获取，避免与写进程
# 形成交叉等待。写进程只会短暂持锁，因此这里等待而不是直接放弃。
exec 8>"${DATA_DIR}/.storage-write.lock"
exec 9>"${DATA_DIR}/.progress.json.lock"
exec 10>"${DATA_DIR}/.answers.json.lock"
exec 11>"${DATA_DIR}/.stats.json.lock"
exec 12>"${DATA_DIR}/.exam_attempts.json.lock"
exec 13>"${DATA_DIR}/.ai_usage.json.lock"
flock -x 8
flock -x 9
flock -x 10
flock -x 11
flock -x 12
flock -x 13

STAMP="$(date +%Y%m%d-%H%M%S)"
NAME="metapilot-data-${STAMP}.tar.gz"
TARGET="${BACKUP_DIR}/${NAME}"
TMP="${TARGET}.partial"

cleanup() {
  rm -f "$TMP"
}
trap cleanup EXIT

# data/ 当前仅约几十 MB；整目录快照能覆盖将来新增文件，避免漏掉某类用户数据。
tar -C "$DATA_DIR" -czf "$TMP"   --exclude='*.tmp'   --exclude='.storage-write.lock'   --exclude='.progress.json.lock'   --exclude='.answers.json.lock'   --exclude='.stats.json.lock'   --exclude='.exam_attempts.json.lock'   --exclude='.ai_usage.json.lock'   .

gzip -t "$TMP"
mv "$TMP" "$TARGET"
sha256sum "$TARGET" > "${TARGET}.sha256"
chmod 0600 "$TARGET" "${TARGET}.sha256"

# 周日额外保留一份周备份（硬链接不复制数据块，失败则退回复制）。
if [ "$(date +%u)" = "7" ]; then
  WEEKLY="${BACKUP_DIR}/metapilot-data-weekly-${STAMP}.tar.gz"
  ln "$TARGET" "$WEEKLY" 2>/dev/null || cp -p "$TARGET" "$WEEKLY"
  sha256sum "$WEEKLY" > "${WEEKLY}.sha256"
  chmod 0600 "$WEEKLY" "${WEEKLY}.sha256"
fi

prune_daily() {
  local keep="$1"
  local files=()
  shopt -s nullglob
  files=( "${BACKUP_DIR}/metapilot-data-"*.tar.gz )
  shopt -u nullglob
  local daily=()
  local file
  for file in "${files[@]}"; do
    case "$(basename "$file")" in
      metapilot-data-weekly-*) continue ;;
    esac
    daily+=("$file")
  done
  if [ "${#daily[@]}" -le "$keep" ]; then
    return
  fi
  # 文件名含 ISO 时间戳，字典序即时间序；删除最旧的超额文件。
  local sorted=()
  while IFS= read -r file; do sorted+=("$file"); done < <(printf '%s
' "${daily[@]}" | sort)
  local remove_count=$(( ${#sorted[@]} - keep ))
  local i
  for ((i=0; i<remove_count; i++)); do
    rm -f "${sorted[$i]}" "${sorted[$i]}.sha256"
  done
}

prune_daily "$KEEP_DAILY"
# 周备份文件名前缀会被上面的 glob 同时命中；单独清理时排除普通日备份。
shopt -s nullglob
WEEKLY_FILES=( "${BACKUP_DIR}/metapilot-data-weekly-"*.tar.gz )
shopt -u nullglob
if [ "${#WEEKLY_FILES[@]}" -gt "$KEEP_WEEKLY" ]; then
  while IFS= read -r file; do
    WEEKLY_OVERFLOW+=("$file")
  done < <(printf '%s
' "${WEEKLY_FILES[@]}" | sort | head -n -"$KEEP_WEEKLY")
  for file in "${WEEKLY_OVERFLOW[@]}"; do
    rm -f "$file" "${file}.sha256"
  done
fi

SIZE="$(du -h "$TARGET" | cut -f1)"
echo "BACKUP_OK ${TARGET} ${SIZE} sha256=$(cut -d' ' -f1 "${TARGET}.sha256")"
