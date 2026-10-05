#!/usr/bin/env bash
# 本地部署入口（一次性）：在 Git Bash 里运行 deploy.sh。
# 作用仅是把 pnpm 加进 PATH —— 服务器 Node 18 跑不了 Vite 8，前端必须在本地构建。
export PATH="$PATH:/c/Program Files/nodejs:/c/Users/lenovo/AppData/Local/pnpm"
cd /d/Desktop/Develop/School_Project/Aug26MetaPilot/core || exit 1
command -v node >/dev/null 2>&1 || { echo "找不到 node"; exit 1; }
command -v pnpm >/dev/null 2>&1 || { echo "找不到 pnpm"; exit 1; }
SSH_HOST=106.53.163.170 SSH_PORT=22 SSH_USER=root bash deploy/scripts/deploy.sh