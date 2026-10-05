#!/usr/bin/env bash
# ============================================================================
# MetaPilot 证书签发 / 续期脚本（acme.sh webroot 模式）
#
# 【为什么用 acme.sh 而不是 certbot？】
# 这台机器是 OpenCloudOS 9 + 宝塔面板，证书链路由宝塔的 acme.sh 维护
# （/root/.acme.sh，已有 10 个域名在用，cron 每 6 小时跑一次 --cron）。
# 系统里**没有** certbot。为了这一个站点再装一套 CA 客户端，会多出：
#   * 一套独立的账户/续期调度（两个客户端各签各的，容易出现证书来源不一致）
#   * 一套独立的续期 cron（都得盯着，漏一个就过期）
# 复用已有的 acme.sh 是唯一合理选择。
#
# 【为什么必须 webroot 而不是 dns/api？】
# 本站在 Nginx 上跑自定义鉴权网关（auth_request）。很多 CA 客户端的
# 「自动改配置」插件的工作方式是：自动改写你的 Nginx 配置 → 签发 → 再改回来。
# 对普通站点很方便，对我们是灾难：
#   1) 改写期间进程被打断，站点配置可能停在「半改状态」；
#   2) 改写会与 proxy_cache / auth_request / 自定义日志产生意外交互；
#   3) 续期时同样要改配置，每 60 天赌一次运气。
# webroot 模式只往一个目录丢校验文件，对配置零侵入 —— 这才是自定义网关站点的正解。
#
# 【为什么强制 --server letsencrypt？】
# acme.sh v3 的 DEFAULT_CA 默认是 ZeroSSL，而 ZeroSSL 需要邮箱注册、
# 还要单独同意条款，多一个失败点（且注册接口不稳）。显式指定 Let's Encrypt
# 可跳过注册流程、直接签发，与本机其它站点的证书来源保持一致。
#
# 幂等：
#   - 已签发且剩余有效期充足 → 跳过
#   - 已签发且临近过期       → --renew 续期
#   - 未签发                 → 走签发流程
#
# 用法：
#   sudo bash deploy/scripts/issue-cert.sh
#   RENEW_FORCE=1 sudo -E bash deploy/scripts/issue-cert.sh   # 强制走一次续期演练
# ============================================================================
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

# ========================= 本脚本专属开关 =========================
RENEW_FORCE="${RENEW_FORCE:-0}"                          # 1 = 强制执行一次续期演练
RENEW_BEFORE_DAYS="${RENEW_BEFORE_DAYS:-30}"             # 剩余天数低于此值才真正续期
ACME_CA="${ACME_CA:-letsencrypt}"                        # 强制 LE，绕开 ZeroSSL 注册
# ====================================================================

require_root "$0"

log "域名：${SITE_DOMAIN}"
log "webroot：${ACME_WEBROOT}"
log "证书目录：${CERT_DIR}"
log "CA：${ACME_CA}"

# ---------------------------------------------------------------------------
# ① 前置检查
# ---------------------------------------------------------------------------
step "① 前置检查"
[[ -x "$ACME_SH" ]] || die "未找到 acme.sh（${ACME_SH}）。本机证书由宝塔的 acme.sh 维护，请先确认它存在。"
ok "acme.sh：$("$ACME_SH" --version 2>&1 | head -1)"

mkdir -p "$ACME_WEBROOT"
# 校验文件由 acme.sh（root）写入，但 Nginx（www）需要能读取。
# 这里用 0755 而不是 chown www:root —— 校验请求必须匿名可读，
# 目录权限给到「其它用户可进入 + 可读」即可，不需要写权限。
chmod 0755 "$ACME_WEBROOT"
ok "webroot 就绪：${ACME_WEBROOT}"

mkdir -p "$(dirname "$CERT_DIR")"
chmod 0755 "$(dirname "$CERT_DIR")"

if ! "$NGINX_BIN" -t >/dev/null 2>&1; then
  die "nginx -t 未通过，无法进行 ACME 校验。请先看：${NGINX_BIN} -t"
fi
ok "nginx -t 通过"

# 80 端口配置必须存在且包含 ACME 直出规则，否则校验必然失败
SITE_CONF="${NGINX_CONF_DIR}/${SITE_DOMAIN}.conf"
[[ -f "$SITE_CONF" ]] || die "未找到站点配置 ${SITE_CONF}，请先执行 provision-server.sh"
if ! grep -q 'acme-challenge' "$SITE_CONF"; then
  die "站点配置里没有 .well-known/acme-challenge 的直出规则，签发必然失败。
     请确认 provision-server.sh 已正确安装 ${SITE_CONF}"
fi
ok "站点配置含 ACME 直出规则"

# ---------------------------------------------------------------------------
# ② 本地自测：模拟一次校验请求
# ---------------------------------------------------------------------------
# 这一步能在消耗 Let's Encrypt 的速率配额**之前**发现问题
# （失败签发会计入 5 次/小时 的失败次数限制，用光了要等一小时）。
step "② ACME 校验路径本地自测"
TEST_TOKEN="metapilot-preflight-$$"
mkdir -p "${ACME_WEBROOT}/.well-known/acme-challenge"
echo "preflight-ok" > "${ACME_WEBROOT}/.well-known/acme-challenge/${TEST_TOKEN}"
# SELinux（OpenCloudOS 默认开启）会给新建目录打错上下文，
# 导致 Nginx（www）读不到校验文件。存在 restorecon 就先修一遍。
command -v restorecon >/dev/null 2>&1 && restorecon -R "$ACME_WEBROOT" 2>/dev/null || true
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
       - nginx -t 未通过
       - ${SITE_CONF} 里的 ACME 规则被 auth_request 或正则 location 抢走
       - SELinux 上下文不对（OpenCloudOS 需 restorecon -Rv ${ACME_WEBROOT}）"
fi

# ---------------------------------------------------------------------------
# ③ 签发 / 续期
# ---------------------------------------------------------------------------
step "③ 签发 / 续期"

# 安装/更新证书到面板可见目录。
#   --key-file / --fullchain-file : 复制一份出来供 Nginx 引用
#   --cert-file                  : 叶子证书（面板展示用）
#   --ca-file                    : CA 链，供 ssl_trusted_certificate 做 OCSP stapling
#   --reloadcmd                  : 换完证书自动 reload（renew 时同样会执行）
# 放在签发流程的**最后**统一做，避免续期分支漏掉「复制到面板目录」这一步。
install_cert_files() {
  mkdir -p "$CERT_DIR"
  chmod 0755 "$CERT_DIR"
  "$ACME_SH" --install-cert -d "$SITE_DOMAIN" --ecc \
    --cert-file      "${CERT_DIR}/cert.pem" \
    --key-file       "${CERT_PRIVKEY}" \
    --fullchain-file "${CERT_FULLCHAIN}" \
    --ca-file        "${CERT_DIR}/chain.pem" \
    --reloadcmd      "${NGINX_BIN} -s reload"
  # 权限与宝塔其它站点保持一致：证书可读、私钥仅 root 可读
  chmod 0755 "$CERT_DIR"
  chmod 0644 "${CERT_FULLCHAIN}" "${CERT_DIR}/cert.pem" "${CERT_DIR}/chain.pem"
  chmod 0600 "$CERT_PRIVKEY"
}

if has_cert; then
  EXPIRY="$(openssl x509 -enddate -noout -in "$CERT_FULLCHAIN" 2>/dev/null | cut -d= -f2 || true)"
  ok "证书已存在，到期时间：${EXPIRY:-未知}"

  if [[ "$RENEW_FORCE" == "1" ]]; then
    log "RENEW_FORCE=1，执行强制续期（--force，会真正消耗一次签发额度）"
    "$ACME_SH" --renew -d "$SITE_DOMAIN" --ecc --force --server "$ACME_CA"
    install_cert_files
    ok "强制续期完成"
  else
    DAYS_LEFT="$(openssl x509 -checkend $((RENEW_BEFORE_DAYS * 86400)) -noout \
                  -in "$CERT_FULLCHAIN" >/dev/null 2>&1 && echo 0 || echo 1)"
    if [[ "$DAYS_LEFT" == "0" ]]; then
      log "剩余有效期不足 ${RENEW_BEFORE_DAYS} 天，执行续期"
      "$ACME_SH" --renew -d "$SITE_DOMAIN" --ecc --server "$ACME_CA"
      install_cert_files
      ok "续期完成"
    else
      ok "证书有效期充足，跳过续期（acme.sh 定时任务会自动处理）"
      # 即便跳过签发，也要把 --reloadcmd 重新登记一次：
      # 将来 cron 自动续期时要靠它 reload nginx，新证书才会生效。
      install_cert_files >/dev/null 2>&1 || warn "续期钩子登记失败，请手工执行：${NGINX_BIN} -s reload"
      log "想验证续期链路是否通畅：sudo RENEW_FORCE=1 bash $0"
    fi
  fi
else
  log "未检测到证书，执行首次签发（acme.sh webroot 模式，CA=${ACME_CA}）"
  # --server letsencrypt : 显式指定 CA，绕开 ZeroSSL 的邮箱注册流程
  # --webroot            : 校验文件写到 ACME_WEBROOT，由 Nginx 的 ^~ 规则直出
  # --keylength ec-256   : 与本机其它站点一致（<域名>_ecc 目录）
  "$ACME_SH" --issue --server "$ACME_CA" \
    -d "$SITE_DOMAIN" \
    --keylength ec-256 \
    --webroot "$ACME_WEBROOT" \
    --dnssleep 0

  install_cert_files
  has_cert || die "签发流程结束但仍未找到证书文件。请检查：${ACME_HOME}/${SITE_DOMAIN}_ecc/ 与 ${CERT_DIR}/"
  ok "证书签发成功"
fi

# ---------------------------------------------------------------------------
# ④ 切换到完整站点配置（含 443）
# ---------------------------------------------------------------------------
step "④ 启用 HTTPS 站点配置"
# 之前 provision-server.sh 装的是「仅 80」的引导配置（因为那时还没证书，
# 引用不存在的证书文件会让 nginx -t 失败，进而连 ACME 都起不来）。
# 现在证书有了，切换成完整配置，鉴权网关与缓存策略同时生效。
SITE_CONF="$(install_site_conf)"
maybe_install_compression_extra "$SITE_CONF"
reload_nginx

# ---------------------------------------------------------------------------
# ⑤ 配置自动续期
# ---------------------------------------------------------------------------
step "⑤ 配置自动续期"
# 本机 crontab 已有 acme.sh 的定时任务（每天 4 次）。
# --installcronjob 是幂等的：已存在则原样保留，不存在才写入。
if crontab -l 2>/dev/null | grep -q 'acme.sh.*--cron'; then
  ok "检测到已有的 acme.sh 定时任务，无需新增："
  crontab -l 2>/dev/null | grep 'acme.sh.*--cron' | sed 's/^/      /'
else
  "$ACME_SH" --installcronjob --home "$ACME_HOME" >/dev/null 2>&1 || true
  ok "已安装 acme.sh 自动续期定时任务"
  crontab -l 2>/dev/null | grep 'acme.sh.*--cron' | sed 's/^/      /' || true
fi

# ---------------------------------------------------------------------------
# ⑥ 验证
# ---------------------------------------------------------------------------
step "⑥ 验证"
# 直接打后端端口验证后端本身；
# 走 Nginx 的 443 验证 TLS + 鉴权网关。
HEALTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
  "http://127.0.0.1:${BACKEND_PORT}/api/health" 2>/dev/null || echo 000)"
if [[ "$HEALTH_CODE" == "200" ]]; then
  ok "后端直连正常（127.0.0.1:${BACKEND_PORT} → 200）"
else
  warn "后端直连返回 ${HEALTH_CODE}。若尚未部署，返回 000 属正常，先跑 deploy.sh 再复验。"
fi

HTTPS_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 \
  --resolve "${SITE_DOMAIN}:443:127.0.0.1" \
  "https://${SITE_DOMAIN}/api/health" 2>/dev/null || echo 000)"
if [[ "$HTTPS_CODE" == "200" || "$HTTPS_CODE" == "401" ]]; then
  ok "HTTPS 可达（200 = 鉴权已放行；401 = 鉴权网关正常拦截，符合预期）"
else
  warn "HTTPS 自检未拿到 200/401（实际 ${HTTPS_CODE}）。若后端尚未启动，返回 000 是正常的。"
fi

cat <<EOF

${_C_B}==================== 证书就绪 ====================${_C_0}

  证书：${CERT_FULLCHAIN}
  续期：acme.sh 自动（cron 已存在，剩余 ${RENEW_BEFORE_DAYS} 天内触发）
  换证书后 reload：${NGINX_BIN} -s reload

  常用命令：
    查看证书：openssl x509 -noout -dates -in ${CERT_FULLCHAIN}
    手动续期：${ACME_SH} --renew -d ${SITE_DOMAIN} --ecc --force
    续期演练：sudo RENEW_FORCE=1 bash deploy/scripts/issue-cert.sh
    手动重载：${NGINX_BIN} -s reload

  【注意】不要把证书换回 /etc/letsencrypt/ 之类的其它路径：
  本机 ssl_certificate 固定指向 ${CERT_DIR}/，换路径必须同步改配置并 reload。
EOF