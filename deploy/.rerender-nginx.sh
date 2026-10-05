#!/usr/bin/env bash
set -e
DOMAIN=mp.yunchengai.site
CONF=/www/server/panel/vhost/nginx/${DOMAIN}.conf
SNIP=/www/server/nginx/conf/metapilot
DEPLOY=/www/wwwroot/metapilot/deploy
sed -e "s|__SITE_DOMAIN__|${DOMAIN}|g" \
    -e "s|__SHARED_DIR__|/www/wwwroot/metapilot/shared|g" \
    -e "s|__WEBROOT__|/www/wwwroot/metapilot/shared/acme-webroot|g" \
    -e "s|__CACHE_DIR__|/www/wwwroot/metapilot/cache|g" \
    -e "s|__LOG_DIR__|/www/wwwlogs|g" \
    -e "s|__SNIPPET_DIR__|${SNIP}|g" \
    -e "s|__BACKEND_UPSTREAM_NAME__|mp_backend|g" \
    -e "s|__BACKEND_UPSTREAM__|127.0.0.1:8123|g" \
    -e "s|__CERT_DIR__|/www/server/panel/vhost/cert/${DOMAIN}|g" \
    "${DEPLOY}/nginx/${DOMAIN}.conf" > "${CONF}"
echo "=== nginx -t ==="
/www/server/nginx/sbin/nginx -t 2>&1
echo "=== reload ==="
/www/server/nginx/sbin/nginx -s reload && echo RELOADED