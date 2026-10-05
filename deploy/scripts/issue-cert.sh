#!/usr/bin/env bash
# ============================================================================
# MetaPilot 证书签发 / 续期脚本（certbot webroot 模式）
#
# 【为什么必须用 webroot 而不是 --nginx？】
# 本站在 Nginx 上跑自定义鉴权网关（auth_request），且站点配置里有 proxy_cache、
# 自定义日志路径等一大堆手工配置。certbot 的 nginx plugin 的工作方式是：
#     自动改写你的 Nginx 配置 → 签发 → 再改回来。
# 对普通站点这很方便，但对我们是灾难：
#   1) 改写期间如果进程被打断，站点配置可能停在「半改状态」；
#   2) 改写会与 proxy_cache_path / auth_request 等配置产生意外交互；
#   3) 续期时同样要改配置，每 60 天赌一次运气。
# webroot 模式只往一个目录里丢校验文件，对配置零侵入 —— 这才是自定义网关站点的正解。
#
# 幂等：
#   - 已签发且未临近过期 → 直接 renew（certbot 自己会判断是否需要真正续期）
#   - 已签发且剩余天数充足 → 跳过，并可选用 --dry-run 验证续期链路
#   - 未签发 → 走签发流程
#
# 用法：
#   sudo bash deploy/scripts/issue-cert.sh
#   CERTBOT_EMAIL=ops@example.com sudo -E bash deploy/scripts/issue-cert.sh
#   RENEW_FORCE=1 sudo -E bash deploy/scripts/issue-cert.sh   # 强制走一次 dry-run 续期演练
# ============================================================================
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

# ========================= 本脚本专属开关 =========================
# Let's Encrypt 账户邮箱：用于到期提醒与账号恢复，签发时必填。
# 不要留空：留空会导致交互式提问，在自动化脚本里必然卡死。
CERTBOT_EMAIL="${CERTBOT_EMAIL:-admin@${SITE_DOMAIN}}"
RENEW_FORCE="${RENEW_FORCE:-0}"          # 1 = 强制执行一次 --dry-run 续期演练
RENEW_BEFORE_DAYS="${RENEW_BEFORE_DAYS:-30}"   # 剩余天数低于此值才真正续期
# ====================================================================

require_root "$0"
command -v certbot >/dev/null 2>&1 || die "未找到 certbot，请先执行 provision-server.sh"

log "域名：${SITE_DOMAIN}"
log "webroot：${ACME_WEBROOT}"
log "证书邮箱：${CERTBOT_EMAIL}"

# ---------------------------------------------------------------------------
# ① 前置检查：webroot 目录 + nginx 已在服务
# ---------------------------------------------------------------------------
step "① 前置检查"
mkdir -p "$ACME_WEBROOT"
# 校验文件由 certbot（root）写入，但 Nginx（www）需要能读取。
# 这里用 0755 而不是 chown www:root —— 校验请求必须匿名可读，
# 目录权限给到「其它用户可进入 + 可读」即可，不需要写权限。
chmod 0755 "$ACME_WEBROOT"
ok "webroot 就绪：${ACME_WEBROOT}"

if ! systemctl is-active --quiet nginx; then
  warn "nginx 未在运行，尝试启动"
  systemctl start nginx
  sleep 1
fi
systemctl is-active --quiet nginx || die "nginx 启动失败，无法进行 ACME 校验"
ok "nginx 运行中"

# 80 端口配置必须存在且包含 ACME 直出规则，否则校验必然失败
SITE_CONF="${NGINX_CONF_DIR}/${SITE_DOMAIN}.conf"
[[ -f "$SITE_CONF" ]] || die "未找到站点配置 ${SITE_CONF}，请先执行 provision-server.sh"
if ! grep -q 'acme-challenge' "$SITE_CONF"; then
  die "站点配置里没有 .well-known/acme-challenge 的直出规则，签发必然失败。
     请确认 provision-server.sh 已正确安装 ${SITE_CONF}"
fi
ok "站点配置含 ACME 直出规则"

# 本地自测：模拟一次校验请求，确认 Nginx 真能把文件吐出来。
# 这一步能在消耗 Let's Encrypt 的速率配额**之前**发现问题
# （失败签发会计入 5 次/小时 的失败次数限制，用光了要等一小时）。
TEST_TOKEN="metapilot-preflight-$$"
mkdir -p "${ACME_WEBROOT}/.well-known/acme-challenge"
echo "preflight-ok" > "${ACME_WEBROOT}/.well-known/acme-challenge/${TEST_TOKEN}"
# nginx 允许配置里通过 server_name 之外的 Host 命中默认 server，这里显式带 Host 更准
sleep 0.5
LOCAL_CODE="$(curl -s -o /dev/null -w '%{http_code}' \
  -H "Host: ${SITE_DOMAIN}" \
  "http://127.0.0.1/.well-known/acme-challenge/${TEST_TOKEN}" || echo 000)"
rm -f "${ACME_WEBROOT}/.well-known/acme-challenge/${TEST_TOKEN}"
if [[ "$LOCAL_CODE" == "200" ]]; then
  ok "ACME 校验路径本地自测通过（HTTP 200）"
else
  die "ACME 校验路径本地自测失败（HTTP ${LOCAL_CODE}，期望 200）。
     常见原因：
       - nginx -t 未通过（看 nginx -t 输出）
       - ${SITE_CONF} 里的 ACME 规则被 auth_request 或正则 location 抢走
       - SELinux 上下文不对（CentOS 系需 restorecon -Rv ${ACME_WEBROOT}）"
fi

# ---------------------------------------------------------------------------
# ② 签发 / 续期
# ---------------------------------------------------------------------------
step "② 签发 / 续期"

renew_only() {
  # certbot renew 会自己判断是否需要续期（剩余 30 天内才真正换证书）。
  # --deploy-hook 保证续期成功后自动重载 Nginx，新证书立刻生效。
  certbot renew --cert-name "$SITE_DOMAIN" --deploy-hook "systemctl reload nginx"
}

if has_cert; then
  EXPIRY="$(openssl x509 -enddate -noout -in "${CERT_LIVE}/fullchain.pem" 2>/dev/null | cut -d= -f2 || true)"
  ok "证书已存在，到期时间：${EXPIRY:-未知}"

  if [[ "$RENEW_FORCE" == "1" ]]; then
    log "RENEW_FORCE=1，执行续期演练（--dry-run，不消耗正式额度）"
    certbot renew --cert-name "$SITE_DOMAIN" --dry-run
    ok "续期演练通过，说明 30 天后真实续期也不会失败"
  else
    # 剩余天数不足时才主动续期
    DAYS_LEFT="$(openssl x509 -checkend $((RENEW_BEFORE_DAYS * 86400)) -noout \
                  -in "${CERT_LIVE}/fullchain.pem" >/dev/null 2>&1 && echo 0 || echo 1)"
    if [[ "$DAYS_LEFT" == "0" ]]; then
      log "剩余有效期不足 ${RENEW_BEFORE_DAYS} 天，执行续期"
      renew_only
      ok "续期完成"
    else
      ok "证书有效期充足，跳过续期（定时任务会自动处理）"
      log "想验证续期链路是否通畅：sudo RENEW_FORCE=1 bash $0"
    fi
  fi
else
  log "未检测到证书，执行首次签发（webroot 模式）"
  # --agree-tos / --non-interactive ：无人值守
  # --email            ：到期提醒
  # --keep-until-expiring ：已存在同名证书时不报错，便于重复执行
  # --deploy-hook      ：续期后自动 reload Nginx
  # --keep-client-data ：保留已有账户信息，避免重复注册账号
  certbot certonly \
    --webroot \
    --webroot-path "$ACME_WEBROOT" \
    --domain "$SITE_DOMAIN" \
    --email "$CERTBOT_EMAIL" \
    --agree-tos \
    --non-interactive \
    --keep-client-data \
    --keep-until-expiring \
    --deploy-hook "systemctl reload nginx"

  has_cert || die "签发流程结束但仍未找到证书文件，请查看 certbot 日志：/var/log/letsencrypt/letsencrypt.log"
  ok "证书签发成功"
fi

# ---------------------------------------------------------------------------
# ③ 切换到完整站点配置（含 443）
# ---------------------------------------------------------------------------
step "③ 启用 HTTPS 站点配置"
# 之前 provision-server.sh 装的是「仅 80」的引导配置（因为那时还没证书，
# 引用不存在的证书文件会让 nginx -t 失败，进而连 ACME 都起不来）。
# 现在证书有了，切换成完整配置，鉴权网关与缓存策略同时生效。
SITE_CONF="$(install_site_conf)"
maybe_install_compression_extra "$SITE_CONF"
reload_nginx

# ---------------------------------------------------------------------------
# ④ certbot 自动续期定时任务
# ---------------------------------------------------------------------------
step "④ 配置自动续期"
# Debian/Ubuntu 自带的 certbot.timer 本来就干这事，但显式 enable 一次更保险
# （部分精简镜像不带这个 unit，此时退回下面的 cron 方案）。
if systemctl list-unit-files certbot.timer >/dev/null 2>&1 \
   && systemctl list-unit-files certbot.timer | grep -q '^certbot.timer'; then
  systemctl enable --now certbot.timer 2>/dev/null \
    && ok "已启用 certbot.timer（每日两次检查，续期后自动 reload nginx）" \
    || warn "certbot.timer 启用失败，改用 cron 方案"
  systemctl list-timers certbot.timer --no-pager 2>/dev/null | head -3 || true
fi

# cron 兜底：timer 不可用时也能续期
if ! systemctl is-enabled certbot.timer >/dev/null 2>&1; then
  log "写入 cron 兜底续期任务（每天 03:17 执行）"
  # 用 certbot 自带的 cron 条目，避免手写出错
  CRON_FILE="/etc/cron.d/certbot-metapilot"
  cat > "$CRON_FILE" <<'EOF'
# MetaPilot Let's Encrypt 自动续期（cron 兜底方案）
# certbot 只会真正续期「剩余有效期不足 30 天」的证书，其余情况直接跳过。
# 选 03:17 这个非整点时间，避开各机器上挤在一起的定时任务高峰。
SHELL=/bin/sh
PATH=/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * * root certbot renew --quiet --deploy-hook "systemctl reload nginx"
EOF
  chmod 0644 "$CRON_FILE"
  ok "cron 兜底任务已写入 ${CRON_FILE}"
fi

# ---------------------------------------------------------------------------
# ⑤ 验证
# ---------------------------------------------------------------------------
step "⑤ 验证"
if curl -sS -o /dev/null -w '%{http_code}' \
     --resolve "${SITE_DOMAIN}:443:127.0.0.1" \
     --cacert "${CERT_LIVE}/chain.pem" \
     "https://${SITE_DOMAIN}/api/health" 2>/dev/null | grep -qE '^(200|401)$'; then
  ok "HTTPS 可达（200 = 鉴权已放行；401 = 鉴权网关正常拦截，符合预期）"
else
  warn "HTTPS 自检未拿到 200/401。若后端尚未启动，返回 502 是正常的，先跑 deploy.sh 再复验。"
fi

cat <<EOF

${_C_B}==================== 证书就绪 ====================${_C_0}

 证书：${CERT_LIVE}/fullchain.pem
 续期：certbot 自动（剩余 30 天内触发）

 常用命令：
   查看证书：certbot certificates
   手动续期：certbot renew --dry-run
   强制续期：certbot renew --force-renewal --cert-name ${SITE_DOMAIN}
   续期后：   systemctl reload nginx

 若要换证书（不是 Let's Encrypt）：
   替换 /etc/letsencrypt/live/${SITE_DOMAIN}/ 下的 fullchain.pem 与 privkey.pem，
   然后 systemctl reload nginx。（细节见 README「更换证书」）
EOF
