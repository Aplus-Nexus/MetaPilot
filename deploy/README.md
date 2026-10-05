# MetaPilot 生产部署指南

> 目标站点：**https://mp.yunchengai.site**
> 部署根目录：`/www/wwwroot/metapilot`　　服务器：`106.53.163.170:22`

本目录（`core/deploy/`）是**生产部署的全部产物**：Nginx 站点配置、登录页、systemd 服务、部署与运维脚本。
本目录**不包含**任何真实口令或密钥 —— 口令由你本人写进服务器的 `.env`，脚本只负责生成随机的签名密钥。

## 目标机器的真实环境（与通用文档的差异，动手前务必读）

| 项 | 本机实际情况 |
|---|---|
| 系统 | **OpenCloudOS 9.4**（RHEL 系，包管理器是 `dnf`，**不是 apt**） |
| Nginx | **宝塔面板托管**，`/www/server/nginx/sbin/nginx`，1.28.3 |
| Nginx 配置根 | `/www/server/nginx/conf/`（**`/etc/nginx/` 不存在**，往那写等于写到虚无） |
| vhost 加载方式 | 主配置第 104 行 `include /www/server/panel/vhost/nginx/*.conf;` |
| Nginx 运行用户 | `www:www`（uid 1000） |
| 证书方案 | **宝塔用 acme.sh**（`/root/.acme.sh`，已装，10 个域名在用）。**没有 certbot** |
| Python | 3.11.6，venv 可用 |
| Node | **v18.20.8 —— 太旧**，Vite 8 要求 `^20.19.0 \|\| >=22.12.0` |
| 可用内存 | 约 **1.1GB**（机器上还跑着别的项目） |
| 后端端口 | **8123**（8000 已被同机 `tests/qjy_backend` 占用，**绝不能动**） |
| 已有站点 | 17 个别人的站点，vhost 目录里一个都不能碰 |

由上表推出的两个关键决策：

1. **前端不在服务器上构建**。Node 18 跑不起 Vite 8，内存也只有 1.1GB。
   `deploy.sh` 改为**在本地构建 `dist` 再推送**。副作用是好事：tsc 错误在推送前就被拦下。
2. **复用 acme.sh，不装 certbot**。两个 CA 客户端各签各的、续期调度要盯两份，纯属自找麻烦。

---

## 目录

- [一、快速开始（首次上线）](#一快速开始首次上线)
- [二、目录结构](#二目录结构)
- [三、日常运维](#三日常运维)
- [四、缓存策略](#四缓存策略)
- [五、更换访问密码](#五更换访问密码)
- [六、更换证书](#六更换证书)
- [七、常见故障排查](#七常见故障排查)
- [八、安全设计说明](#八安全设计说明)
- [九、已知限制与未实测项](#九已知限制与未实测项)

---

## 一、快速开始（首次上线）

> ①~③ 在**服务器上**以 root 执行；`deploy/` 目录已随代码推送到 `/www/wwwroot/metapilot/deploy`。
> ④ 在**本机**执行（因为前端要在本地构建）。

```bash
# ===== 服务器上（root）=====
cd /www/wwwroot/metapilot

# ① 初始化服务器：装依赖、建目录、生成 .env、装 Nginx 引导配置
sudo bash deploy/scripts/provision-server.sh

# ② 设置访问密码（脚本刻意不代设，避免密码出现在任何脚本/日志里）
sudo nano /www/wwwroot/metapilot/shared/.env
#    把 METAPILOT_SITE_PASSWORD=__CHANGE_ME__ 改成你自己的强密码

# ③ 签发 HTTPS 证书（用宝塔已有的 acme.sh，webroot 模式）
sudo bash deploy/scripts/issue-cert.sh
```

```bash
# ===== 本机（开发机）=====
# ④ 首次部署：本地构建前端 → 推送 → 导内容 → 健康检查 → 清缓存
cd core
SSH_HOST=106.53.163.170 SSH_PORT=22 SSH_USER=root bash deploy/scripts/deploy.sh

# ⑤ 打开 https://mp.yunchengai.site/ 验收
```

### 从本机重新部署（改了代码之后）

`deploy.sh` 默认是**本地模式**：在开发机上执行，它**在本地构建前端**，把代码与
`dist` 一起推到服务器，然后在远端完成依赖安装、内容合并与重启。

```bash
# Windows（Git Bash 或 WSL）
cd core
SSH_HOST=106.53.163.170 SSH_PORT=22 SSH_USER=root bash deploy/scripts/deploy.sh
```

> **本地构建的前置条件**：开发机需 Node `^20.19.0 || >=22.12.0` + pnpm。
> 脚本会先检查版本，不满足时给出可读报错而不是让 Vite 抛一堆堆栈。
>
> **端口说明**：脚本默认 `SSH_PORT=22`，**刻意不读取 `~/.ssh/config`**。
> 你的 `~/.ssh/config` 里有一个 10540 端口的跳板机配置，那是别人的机器，
> 一旦被读取就会把部署推上去。所有 SSH 连接都显式带 `-p` 参数。
>
> **rsync 说明**：Windows 的 Git Bash 常不带 rsync，脚本会自动降级为 `tar over ssh`
> （覆盖式更新，不删除远端多余文件 —— `dist` 在推送前已显式删除，不受影响）。

### 执行顺序（为什么是这个顺序）

| 顺序 | 步骤 | 在哪跑 | 脚本 | 为什么必须在这个位置 |
|---|---|---|---|---|
| 1 | 装系统依赖、建目录、生成 `.env` | 服务器 | `provision-server.sh` | 后面每一步都依赖目录与 `.env` |
| 2 | 设访问密码 | 服务器 | 手工改 `.env` | 必须在启服务之前，否则站点裸奔 |
| 3 | 签发证书 | 服务器 | `issue-cert.sh` | 需要 Nginx 先能跑起 80 端口的 ACME 路径 |
| 4 | 构建前端 / 推代码 / 导内容 / 重启 / 清缓存 | **本机** | `deploy.sh` | 依赖 1~3 全部就绪 |

**关键点 1：证书必须先于首次部署。**
`provision-server.sh` 检测到证书不存在时，只安装**仅 80 端口的引导配置**
（`mp.yunchengai.site.bootstrap.conf`）；此时 443 不存在、鉴权网关不生效。
如果直接跑 `deploy.sh` 就开站，站点会在 HTTP 无鉴权状态下对外暴露。
`issue-cert.sh` 签发成功后会**自动**把引导配置换成完整配置。

**关键点 2：`provision-server.sh` 不会安装 nginx。**
本机 nginx 由宝塔托管，用 `dnf install nginx` 会往 `/usr/sbin/nginx` 与
`/etc/nginx` 落文件，与宝塔那套打架，还可能让 `systemctl` 管错进程。
脚本只检查 `${NGINX_BIN}` 是否存在，不存在就报错退出。

---

## 二、目录结构

### 2.1 仓库内（`core/deploy/`，与代码同仓库同版本）

```
<工作区>/
├── core/                             ← 代码仓库根
│   ├── client/                       ← React 前端
│   ├── backend/                      ← FastAPI 后端
│   └── deploy/                       ← ★ 本目录（随代码一起版本化）
└── courses/                          ← 11 个课程包（在仓库之外，内容源）
```

```
core/deploy/
├── README.md                              ← 本文件
├── nginx/
│   ├── mp.yunchengai.site.conf            ← 完整站点配置（含 443 / 鉴权网关 / 缓存）
│   ├── mp.yunchengai.site.bootstrap.conf  ← 仅 80 的引导配置（签证书前用）
│   ├── mp-login.html                      ← 自包含登录页（内联 CSS/JS）
│   ├── logrotate-metapilot.conf           ← 日志轮转
│   └── snippets/
│       ├── mp-security-headers.conf       ← 安全响应头片段
│       ├── mp-proxy-common.conf           ← 反代公共 Header/超时片段
│       └── mp-compression-extra.conf      ← brotli/gzip_static（模块存在时才启用）
├── systemd/metapilot.service              ← systemd 单元（模板，含 __占位符__）
└── scripts/
    ├── _common.sh                         ← 公共库：路径变量 + 模板渲染
    ├── provision-server.sh                ← 服务器初始化（幂等）
    ├── issue-cert.sh                      ← 证书签发/续期（幂等，webroot 模式）
    ├── deploy.sh                          ← 部署主脚本（幂等）
    ├── sync-content.sh                    ← 内容合并入口
    └── sync_content.py                    ← 内容合并实现（复用 CourseImporter）
```

> **路径变量**（见 `scripts/_common.sh`）：`REPO_ROOT` = `core/`，
> `WORKSPACE_ROOT` = `core/` 的父目录（`courses/` 在那里），`DEPLOY_SRC` = `core/deploy/`。
> 三个变量都可用同名环境变量覆盖。

### 2.2 服务器上（`/www/wwwroot/metapilot`）

```
/www/wwwroot/metapilot/
├── app/                       ← rsync 来的代码（core/ 的内容）
│   ├── client/                ← React 前端；client/dist 是构建产物
│   └── backend/               ← FastAPI 后端源码（纯源码部署）
├── content/                   ← 内容暂存区（deploy.sh 每次重新同步）
│   ├── courses/               ← 11 个课程包目录
│   └── seed-data/             ← 已有库种子（index.json / libraries / assets）
├── data/                      ← ★ 用户数据（库、课程资产、学习进度）
│   ├── index.json
│   ├── libraries/{id}.mpf
│   └── assets/courses/{集合id}/interactives/...
├── shared/                    ← 敏感与运行时资源（0750）
│   ├── .env                   ← ★ 访问密码 + 签名密钥（0600）
│   ├── venv/                  ← Python 虚拟环境
│   ├── mp-login.html          ← 部署过去的登录页
│   ├── acme-webroot/          ← acme.sh 校验目录
│   └── rollback/{时间戳}/     ← 上一个版本（deploy.sh 自动备份）
├── cache/api/                 ← Nginx /api 磁盘缓存（deploy.sh 每次清空）
├── backend-plugins-repo/      ← ★ 官方扩展插件（ai_insight / symlink / themes）
├── plugins/                   ← ★ 自定义插件宿主（如 desensitize）
└── deploy/                    ← 本目录（脚本自身，远端执行时用）
```

**数据与代码彻底分离**：`data/` 与 `shared/` 不在 `app/` 里，
所以「换代码」永远不会冲掉用户数据。

**两个插件根目录为什么必须放在部署根下？**
`backend/app/plugins/loader.py` 用 `__file__.parents[4]` 定位它们：

```python
_core_official  = _here.parents[2] / "plugins"            # app/backend/plugins（随 app/ 走）
_ext_repo       = _here.parents[4] / "backend-plugins-repo"
_custom_host    = _here.parents[4] / "plugins"
```

服务器上 `app` 位于 `/www/wwwroot/metapilot/app`，故 `parents[4]` 正好是
`/www/wwwroot/metapilot`。这两个目录**缺失时不会报错**，只是插件静默不加载
—— 属于「上线后才发现少了一堆功能」且极难定位的那类问题。
`deploy.sh` 步骤 1.6 会推它们，健康检查后还会把 `[plugins] 已加载:` 打到日志里。

### 2.3 关键配置落点

| 东西 | 位置 |
|---|---|
| Nginx 站点配置 | `/www/server/panel/vhost/nginx/mp.yunchengai.site.conf` |
| Nginx 片段（snippet） | `/www/server/nginx/conf/metapilot/mp-*.conf` |
| 日志轮转 | `/etc/logrotate.d/metapilot` |
| systemd | `/etc/systemd/system/metapilot.service` |
| 证书 | `/www/server/panel/vhost/cert/mp.yunchengai.site/`（acme.sh 安装，面板可见） |
| acme.sh 内部记录 | `/root/.acme.sh/mp.yunchengai.site_ecc/` |
| 访问日志 | `/www/wwwlogs/mp.yunchengai.site.access.log` |
| 错误日志 | `/www/wwwlogs/mp.yunchengai.site.error.log` |
| 后端监听 | `127.0.0.1:8123`（**不对公网开放**；8000 被同机其它项目占用） |

> **snippet 为什么不在 vhost 目录里？**
> `/www/server/panel/vhost/nginx/*.conf` 是被**全量 include 进 `http{}`** 的。
> snippet 里全是裸的 `add_header` / `proxy_*` 指令（没有 `server` 包裹），
> 放进去 `nginx -t` 会直接报 `"add_header" directive is not allowed here`，
> 而且会**连累同机全部站点**一起报错。
> `_common.sh` 的 `install_site_conf()` 里有一条硬断言专门挡这个：
> 一旦 `NGINX_SNIPPET_DIR` 落在 `NGINX_CONF_DIR` 之内就 `die`。

---

## 三、日常运维

### 重新部署

```bash
# 本机（Git Bash / WSL）—— 前端在本地构建
cd core
SSH_HOST=106.53.163.170 SSH_PORT=22 SSH_USER=root bash deploy/scripts/deploy.sh

# 跳过内容合并（只更新代码，不动课程库）
SSH_HOST=106.53.163.170 SSH_PORT=22 SSH_USER=root bash deploy/scripts/deploy.sh --skip-content

# 服务器上直接跑（源码已在服务器，且 dist 已就位）
cd /www/wwwroot/metapilot && bash deploy/scripts/deploy.sh --server-only
```

`deploy.sh` 会自动：本地构建前端 → 备份上一版本 → 推送代码/dist/插件 →
装依赖 → 停服务导内容 → 起服务 → 健康检查 → **清空 Nginx 缓存**。
健康检查失败会自动回滚到上一版本并打印后端日志最后 30 行。

### 常用命令

```bash
# 服务状态 / 日志
systemctl status metapilot
journalctl -u metapilot -f                 # 实时跟踪
journalctl -u metapilot --since "1 hour ago"

# 重启 / 停止
systemctl restart metapilot
systemctl stop metapilot

# Nginx（宝塔托管，二进制不在 PATH 里，必须用绝对路径）
/www/server/nginx/sbin/nginx -t              # 配置检查（改配置后必做）
/www/server/nginx/sbin/nginx -s reload       # 重载
tail -f /www/wwwlogs/mp.yunchengai.site.error.log

# 健康检查（直连后端，绕开鉴权网关）
curl -s http://127.0.0.1:8123/api/health

# 健康检查（走完整链路；未带 Cookie 会返回登录页，这是正常的）
curl -I https://mp.yunchengai.site/
```

### 备份

`data/` 里是用户数据（库与学习进度），请定期备份：

```bash
sudo tar czf /root/metapilot-data-$(date +%F).tar.gz \
    /www/wwwroot/metapilot/data /www/wwwroot/metapilot/shared/.env
```

恢复时把 `data/` 解压回原位，再 `systemctl restart metapilot`，最后清 Nginx 缓存。

---

## 四、缓存策略

这是本项目最容易踩坑的地方，所以策略写得比较啰嗦。

### 4.1 规则一览

| 路径 | Cache-Control | 说明 |
|---|---|---|
| `/assets/**`（Vite 产物） | `public, max-age=604800, immutable` | 文件名带内容 hash，7 天内永不变 |
| `/api/**` 的 GET（可缓存类） | 服务端 Nginx 磁盘缓存 **7 天** | 支持 `If-None-Match` / `If-Modified-Since` 条件请求 |
| `/api/**` 的 GET（用户私有类） | 不落盘缓存 | 见 4.4「哪些接口不缓存」 |
| `index.html` 与 SPA fallback 的 HTML | `no-cache` | 每次回源校验，否则加了新课程用户看不到 |
| `POST/PUT/PATCH/DELETE` | 绕过缓存 | 写操作绝不读写缓存 |
| 登录相关 `/api/auth/**` | `no-store` | 会话响应绝不缓存 |
| 登录页 | `no-store` | 每次都取最新的 |

### 4.2 三个反直觉的坑（改动前务必读）

**坑①：后端发了 `Cache-Control: no-cache`，Nginx 会因此完全不缓存。**

Nginx 的 `proxy_ignore_headers` **默认包含 `Cache-Control`**，
意味着上游一旦回 `Cache-Control: no-cache`，Nginx 既不读缓存也不写缓存 ——
此时 `proxy_cache_valid 200 ... 7d` 写得再漂亮也是空转。

而后端 `ContentCacheMiddleware` 正是给所有内容 GET 发 `no-cache`
（它的目标是让**浏览器**每次校验、命中拿 304 空体）。
两侧语义不同、都需要成立，所以 `/api/` 这条 location 里有这一行：

```nginx
proxy_ignore_headers Cache-Control;   # 删掉它 = 7 天缓存静默失效
```

浏览器侧行为不受影响：该头仍由后端原样透传（这条 location 没有
`proxy_hide_header`），浏览器照样每次校验、命中 304 不重下正文。

**坑②：私有接口不止挂在核心前缀下。**

课程插件把学习进度、答题记录、统计注册在了
`/api/plugins/course/progress|answers|stats|ai`，
AI 洞察注册在 `/api/plugins/ai_insight/...`。
若只按 `^/api/(progress|answers|stats|...)` 豁免，这些插件接口会被
**缓存 7 天**，用户会遇到「答题记录回退」「改了进度没生效」——
而且现象极隐蔽：接口照样 200，只是内容是旧的，浏览器和 curl 都看不出异常。

所以 `$mp_no_cache_uri` 采用「路径任意一层出现下列段名即豁免」的写法：

```nginx
map $uri $mp_no_cache_uri {
    default  0;
    "~*/(progress|answers|stats|stats_core|settings|mounts|kb)(/|$)"  1;
    "~*/(ai|ai_insight|ask|plan|embedding-status)(/|$)"             1;
}
```

新增插件时若带用户私有数据，记得往这个 map 里补段名。

真正占体积、也真正需要 7 天缓存的是**内容**接口
（`/api/libraries`、`/api/libraries/{id}`、`/api/folders/{id}`、`/api/plugins*`），
它们不匹配上面任何一段，照常缓存 —— 这才是「不重新扒取一遍」的主收益。

**坑③：本机的 `proxy.conf` 在 `http{}` 里设了全局 `proxy_cache cache_one;`**

`/www/server/nginx/conf/proxy.conf` 里有这么一行，它是 **http 级别**的，
会被**所有** `proxy_pass` location 继承 —— 包括本文件的登录页、`/api/auth/`，
以及最要命的 **`/_mp_auth` 鉴权子请求**。

`/_mp_auth` 的缓存 key 是**恒定的**（永远是 `/_mp_auth`），而 auth_request
子请求默认是 GET、不带 Cookie 进缓存键。后果是灾难性的：

> 第一个已登录用户的 200 被写进那个**跨站点共享**的缓存目录，
> 之后**所有未登录用户**的请求都会命中它并被直接放行 ——
> 等于鉴权形同虚设、站点完全公开。
> 现象是「第一个登录过之后，密码好像就不管用了」，极难定位。

所以配置里**每一处**不该缓存的 location 都显式写了 `proxy_cache off;`：
`/_mp_auth`、`^~ /api/auth/`、`= /api/auth/login`、`= /mp-login.html`、
`/assets/`、`location /`（HTML）。

> 这三条坑都是**在真实服务器上跑 `nginx -t` 才发现的**，静态看配置看不出来。

### 4.3 「新内容立即可见」的两条腿

**两条腿缺一不可**，这是整个缓存设计的关键：

**腿① 浏览器侧 —— `Clear-Site-Data: "cache"`**
后端的 `ContentCacheMiddleware` 给**所有成功的写操作**（POST/PUT/PATCH/DELETE，2xx）
加上 `Clear-Site-Data: "cache"` 响应头。浏览器收到后立即丢弃本源的缓存并重新拉取。
所以用户在应用里加了新课程、改了笔记，**当场就能看到**，不用刷新也不用等。
该响应头由后端产生，Nginx 原样透传。

**腿② 服务端侧 —— 部署时清空 Nginx 磁盘缓存**
腿① 清不掉 Nginx 的 `/api` 磁盘缓存（那是服务端的）。所以 `deploy.sh` 第 6 步
在每次部署后执行：

```bash
rm -rf /www/wwwroot/metapilot/cache/api/*
```

手工清缓存（内容变更后忘了跑部署时用）：

```bash
sudo rm -rf /www/wwwroot/metapilot/cache/api/*
# 或者只清某个接口的
sudo find /www/wwwroot/metapilot/cache/api -name '*libraries*' -delete
```

### 4.3 条件请求（304）是怎么工作的

1. 浏览器/网关带着 `If-None-Match: "abc..."` 请求 `/api/libraries`；
2. 后端算出内容摘要，发现没变 → 回 **304 空响应体**；
3. Nginx 配了 `proxy_cache_revalidate on`，缓存过期时会**先问后端**要不要更新，
   拿到 304 就地续期缓存，不重复传输正文；
4. 配置里显式写了 `proxy_intercept_errors off` ——
   **保证 304 被原样透传，不被当成错误**（这是需求里点名的一条，最容易配错）。

### 4.4 写操作为什么绕过缓存

```nginx
map $request_method $mp_skip_cache { default 0; POST 1; PUT 1; PATCH 1; DELETE 1; OPTIONS 1; }
proxy_cache_bypass $mp_skip_cache;   # 本次不读缓存
proxy_no_cache     $mp_skip_cache;   # 本次不写缓存
```

两个方向都要写。只写 `bypass` 会让写操作的响应**被存进缓存**；
只写 `no_cache` 则会在读缓存阶段拿到写之前的旧内容。

### 4.5 一个明确的取舍（请知悉）

需求要求「`/api/` 的 GET 缓存 7 天」。本配置照此实现，但**额外**豁免了
用户私有数据接口（规则见 4.2 坑②）。

**理由**：这些是「每个用户自己的学习进度、答题记录、统计数据」。
缓存 7 天意味着 A 改了进度、B 刷新页面看到的是 A 的进度 —— 在多人共用的私密站上，
这是**数据串号**，属于功能性 bug，而不是性能权衡。

**如需严格恢复成「全部 `/api` GET 缓存 7 天」**：把 `_common.sh` 渲染出的
配置里 `$mp_no_cache_uri` 的两条正则删掉，只留 `default 0;`
（即改 `core/deploy/nginx/mp.yunchengai.site.conf` 中 `map $uri $mp_no_cache_uri`）。
（注意：这会让进度类接口也被缓存 7 天，请确认这是你要的。）

---

## 五、更换访问密码

```bash
# 1. 改 .env（唯一需要手工做的一步）
sudo nano /www/wwwroot/metapilot/shared/.env
#    修改 METAPILOT_SITE_PASSWORD=你的新密码

# 2. 重启后端（改密码不需要动 Nginx，也不需要 reload）
sudo systemctl restart metapilot
```

### 忘记密码了怎么重置

访问密码只存在于 `/www/wwwroot/metapilot/shared/.env` 一处，
`.env` 若还在，直接改上面那一行即可。

**`.env` 丢了怎么办**（无法登录服务器、但仍能 SSH 时）—— 用下面的脚本重置，
它**只重置口令，不碰任何数据**：

```bash
# 生成一个新的随机强密码（不设 METAPILOT_AUTH_SECRET，不影响已登录设备）
sudo /www/wwwroot/metapilot/shared/venv/bin/python - <<'PY'
import secrets, pathlib, re
p = pathlib.Path("/www/wwwroot/metapilot/shared/.env")
new = secrets.token_urlsafe(18)
if p.exists():
    t = p.read_text(encoding="utf-8")
    t = re.sub(r"(?m)^METAPILOT_SITE_PASSWORD=.*$", f"METAPILOT_SITE_PASSWORD={new}", t)
    p.write_text(t, encoding="utf-8")
else:
    p.write_text(f"METAPILOT_SITE_PASSWORD={new}\n", encoding="utf-8")
    p.chmod(0o600)
print("新密码：", new)
PY
sudo systemctl restart metapilot
```

把打印出来的密码复制走，然后**删掉这条命令的历史**：

```bash
history -d $(history 1 | awk '{print $1}')   # 视 shell 而定
sudo sed -i '/secrets.token_urlsafe/d' ~/.bash_history
```

### 忘记密码的其它办法

- 后端有按 IP 的登录限流：**10 次失败锁定 15 分钟**。频繁输错会先被锁，等 15 分钟或重启后端（`systemctl restart metapilot` 会清空计数）即可。
- 如果连 SSH 密码也忘了，只能走云厂商控制台的 VNC / 救援模式，那是另一回事了。

### 让所有已登录设备立即掉线

改 `.env` 里的 `METAPILOT_AUTH_SECRET` 为新值再重启：

```bash
sudo sed -i "s/^METAPILOT_AUTH_SECRET=.*/METAPILOT_AUTH_SECRET=$(openssl rand -hex 32)/" \
    /www/wwwroot/metapilot/shared/.env
sudo systemctl restart metapilot
```

会话 token 是 HMAC 签名，密钥一换，所有旧会话立即失效（用户需重新输密码）。

---

## 六、更换证书

> 本机**没有 certbot**，证书链路由**宝塔的 acme.sh** 维护
> （`/root/.acme.sh`，已有 10 个域名在用，crontab 里每 6 小时跑一次 `--cron`）。
> 本项目复用它，不另装一套 CA 客户端。

### 证书在哪

`issue-cert.sh` 用 acme.sh 签发后，通过 `--install-cert` 把证书复制到
**宝塔面板可见**的目录（与其它站点一致）：

```
/www/server/panel/vhost/cert/mp.yunchengai.site/
├── fullchain.pem   ← nginx ssl_certificate（服务器证书 + 中间证书）
├── privkey.pem     ← nginx ssl_certificate_key（0600）
├── cert.pem        ← 叶子证书（面板展示用）
└── chain.pem       ← CA 链，nginx ssl_trusted_certificate（OCSP stapling 用）
```

acme.sh 自己的记录在 `/root/.acme.sh/mp.yunchengai.site_ecc/`（**不要**直接改这里）。

### 续期（默认自动）

已配置 acme.sh 的 cron（本机原本就有：`23 4,10,16,22 * * *`）。
acme.sh 只在「剩余有效期不足 30 天」时真正续期，续期成功后自动执行
`--reloadcmd` 里登记的 `nginx -s reload`，新证书立刻生效。

```bash
# 查看本域名证书与到期时间
sudo /root/.acme.sh/acme.sh --info -d mp.yunchengai.site --ecc
openssl x509 -noout -dates -in /www/server/panel/vhost/cert/mp.yunchengai.site/fullchain.pem

# 确认自动续期定时任务在
crontab -l | grep 'acme.sh.*--cron'
```

**续期失败排查**见[第七节](#七常见故障排查)。

### 强制续期 / 演练

```bash
# 通过脚本（推荐，会顺带重装站点配置并 reload nginx）
sudo RENEW_FORCE=1 bash /www/wwwroot/metapilot/deploy/scripts/issue-cert.sh

# 直接用 acme.sh（--force 会真正消耗一次签发额度）
sudo /root/.acme.sh/acme.sh --renew -d mp.yunchengai.site --ecc --force --server letsencrypt
sudo /www/server/nginx/sbin/nginx -s reload
```

### 换成非 Let's Encrypt 的证书（付费 CA / 云厂商证书）

配置里引用的是 `__CERT_DIR__`，渲染后固定为：

```nginx
ssl_certificate     /www/server/panel/vhost/cert/mp.yunchengai.site/fullchain.pem;
ssl_certificate_key /www/server/panel/vhost/cert/mp.yunchengai.site/privkey.pem;
ssl_trusted_certificate /www/server/panel/vhost/cert/mp.yunchengai.site/chain.pem;
```

**做法 A（推荐，零配置改动）** —— 把新证书放到这三个路径：

```bash
D=/www/server/panel/vhost/cert/mp.yunchengai.site
sudo mkdir -p "$D"
sudo cp fullchain.pem "$D/fullchain.pem"   # 服务器证书在前，中间证书在后
sudo cp privkey.pem   "$D/privkey.pem"
sudo cp chain.pem     "$D/chain.pem"        # OCSP stapling 用；没有就放 fullchain.pem

sudo chown root:root "$D"/*
sudo chmod 644 "$D/fullchain.pem" "$D/cert.pem" "$D/chain.pem"
sudo chmod 600 "$D/privkey.pem"
sudo /www/server/nginx/sbin/nginx -t && sudo /www/server/nginx/sbin/nginx -s reload
```

> 父目录 `/www/server/panel/vhost/cert` 权限是 `drw-------`（仅 root 可进）。
> 这**没有问题**：nginx 的 master 进程以 root 启动，读取证书发生在 master 阶段，
> worker（www）不需要读证书。本机其它站点也是这么跑的。

**做法 B** —— 改 `deploy/nginx/mp.yunchengai.site.conf` 里的 `__CERT_DIR__` 默认值
（见 `_common.sh` 的 `CERT_DIR`），再跑 `provision-server.sh` 重装配置。

> **重要**：换证书后**务必关掉**自动续期，否则 acme.sh 会把 Let's Encrypt 的证书
> 又覆盖回去。删掉该域名的 acme.sh 记录即可：
> `sudo rm -rf /root/.acme.sh/mp.yunchengai.site_ecc`

---

## 七、常见故障排查

### 7.1 证书签发不出来（`issue-cert.sh` 失败）

按顺序排查，**从上到下**，多数问题在第 1~3 步就能发现：

```bash
# ① Nginx 配置本身对不对（配置错了后面全白搭）
sudo /www/server/nginx/sbin/nginx -t

# ② ACME 校验路径能不能被匿名读取 —— 签证书的前提
echo ok | sudo tee /www/wwwroot/metapilot/shared/acme-webroot/.well-known/acme-challenge/test
curl -I -H "Host: mp.yunchengai.site" http://127.0.0.1/.well-known/acme-challenge/test
#   期望：HTTP/1.1 200 OK
```

`issue-cert.sh` 本身已经做了②的自检，失败会直接报错并给出三种常见原因。
它的自检在**消耗 Let's Encrypt 的速率配额之前**跑 —— 失败签发会计入
「5 次/小时」的限制，用光了得等一小时，所以先自检很划算。

四个最常见的根因：

| 现象 | 根因 | 处理 |
|---|---|---|
| 校验返回 302/301 跳 HTTPS | 80 端口的 ACME 规则被 `location / { return 301 ... }` 抢走了 | 确认用的是 `location ^~ /.well-known/acme-challenge/`，`^~` 优先级高于任何正则与普通前缀 |
| 校验返回 401 | ACME 规则里加了 `auth_request` | 从 ACME 规则里删掉鉴权（Let's Encrypt 的爬虫不带 Cookie） |
| 校验返回 200 但内容是 HTML | `try_files` 落到了 `index.html`（SPA fallback 吃掉了） | 改成 `try_files $uri =404` |
| 超时 / DNS 报错 | 安全组没放行 80，或域名没解析到本机 | 检查云厂商安全组与 `dig mp.yunchengai.site` |

其它：

```bash
# acme.sh 签发日志（acme.sh 不写固定日志文件，签发过程直接打在终端上；
# 历史记录在下面这个文件里）
sudo cat /root/.acme.sh/acme.sh.log | tail -50

# 域名解析是否指向本机
dig +short mp.yunchengai.site     # 应为 106.53.163.170

# 本域名签发记录
sudo ls -la /root/.acme.sh/mp.yunchengai.site_ecc/

# 限流额度用光时（Let's Encrypt 5 次/小时失败上限）
#   等窗口重置，或先用 staging 演练：
#   sudo /root/.acme.sh/acme.sh --issue -d mp.yunchengai.site --ecc \
#        --server letsencrypt --staging --webroot /www/wwwroot/metapilot/shared/acme-webroot
```

> **为什么强制 `--server letsencrypt`？**
> acme.sh v3 的 `DEFAULT_CA` 默认是 **ZeroSSL**，而 ZeroSSL 需要邮箱注册、
> 还要单独同意条款，多一个失败点（注册接口也不太稳）。显式指定 Let's Encrypt
> 可跳过注册流程、直接签发，且与本机其它 10 个站点的证书来源保持一致。

> **为什么用 webroot 而不是自动改配置的插件？**
> 因为本站的 Nginx 配置里有自定义鉴权网关（`auth_request`）、`proxy_cache`、
> 自定义日志路径。任何「自动改写配置 → 签发 → 再改回来」的插件都是灾难：
> 改写期间被打断，站点配置就留在半改状态；续期时每 60 天再赌一次。
> webroot 模式只往一个目录丢校验文件，对配置零侵入。

### 7.2 502 Bad Gateway

后端挂了或还没起来。**按这个顺序查**：

```bash
# ① 服务在跑吗
sudo systemctl status metapilot
sudo journalctl -u metapilot -n 50 --no-pager     # 看真实报错

# ② 后端自己能通吗（直连，绕开 Nginx）
curl -s http://127.0.0.1:8123/api/health
#   期望：{"ok":true,...}
#   连不上 = 后端问题，往下看；能通 = Nginx 问题，再看 ③

# ③ Nginx 到后端的链路
sudo tail -50 /www/wwwlogs/mp.yunchengai.site.error.log
```

按日志内容对号入座：

| 日志里的关键词 | 原因 | 处理 |
|---|---|---|
| `connect() failed (111: Connection refused)` | 后端没起或端口不对 | `systemctl restart metapilot`；确认 `BACKEND_PORT=8123`（**不要用 8000**，同机已被占用） |
| `failed (2: No such file or directory)` / `Cannot load certificate` | 证书文件缺失 | `issue-cert.sh` 还没跑成功 |
| `Permission denied` | `.env` 权限太松或属主不对 | `sudo chown metapilot:metapilot /www/wwwroot/metapilot/shared/.env && sudo chmod 600 ...` |
| `uvicorn` 启动后立刻退出 | Python 依赖缺失 | `sudo /www/wwwroot/metapilot/shared/venv/bin/pip install -r /www/wwwroot/metapilot/app/backend/requirements.txt` |
| `ImportError: No module named ...` | venv 被删了 | 重跑 `deploy.sh`，会重建 venv |

服务起不来最常见的原因是 `StartLimit`：10 秒内重启超过 5 次 systemd 就放弃并标为 `failed`。
此时 `systemctl restart` 会失败，要先看日志定位真实原因。

### 7.3 缓存不刷新 / 新内容看不到

**先判断是浏览器缓存还是服务端缓存**：

```bash
# ① 清服务端缓存（最常见的原因）
sudo rm -rf /www/wwwroot/metapilot/cache/api/*

# ② 强制绕过浏览器缓存刷新一次
#    Chrome/Edge：Ctrl+Shift+R
#    Safari：Cmd+Shift+R（Mac）/ Ctrl+F5（Win）
#    手机：清除该站点的缓存与存储
```

**若加了新课程还是看不到**，依次检查：

1. **内容有没有真的导进去**：
   ```bash
   sudo /www/wwwroot/metapilot/shared/venv/bin/python /www/wwwroot/metapilot/deploy/scripts/sync_content.py \
       --backend-src /www/wwwroot/metapilot/app/backend \
       --data-dir    /www/wwwroot/metapilot/data \
       --seed-dir    /www/wwwroot/metapilot/content/seed-data \
       --courses-dir /www/wwwroot/metapilot/content/courses
   ```
2. **HTML 是否真的没被缓存**：`curl -I https://mp.yunchengai.site/` 应看到
   `Cache-Control: no-cache`。
3. **是不是出现了两个 `Cache-Control` 头**（最隐蔽的坑）：
   ```bash
   curl -sI https://mp.yunchengai.site/ | grep -i cache-control
   ```
   出现**两行**说明后端和 Nginx 都在发这个头。本部署已用 `proxy_hide_header Cache-Control`
   在 Nginx 侧统一裁决，所以只会有一行；若看到两行，检查是否有地方绕过了这份配置。
4. **前端资源是否被长缓存卡住**：`/assets/**` 是 7 天 immutable，
   但 Vite 的文件名带内容 hash —— 发新版后 hash 会变，
   `index.html` 又是不缓存的，所以**正常情况下不会**卡住。
   若真卡住了，说明 `index.html` 被缓存了，回到第 2 步。

### 7.4 登录页反复出现 / 登录后立刻掉线

```bash
# ① 系统时间准吗？会话 token 按秒级时间戳签名，时间偏差 > 30 天就全部失效
sudo timedatectl

# ② 密码对不对？（注意别有多余空格 —— .env 里的值是 strip 过的，但要注意换行）
sudo grep '^METAPILOT_SITE_PASSWORD' /www/wwwroot/metapilot/shared/.env

# ③ 后端日志里的登录记录
sudo journalctl -u metapilot -f | grep '\[auth\]'
#   [auth] 登录失败: ip=...     → 口令不对
#   [auth] 登录被限流: ip=...   → 试太多了，等 15 分钟或重启服务清零

# ④ Cookie 有没有被浏览器正常保存（登录接口必须带 Set-Cookie）
curl -sI -X POST -H "Content-Type: application/json" \
    -H "Origin: https://mp.yunchengai.site" \
    -d '{"password":"你的密码"}' \
    https://mp.yunchengai.site/api/auth/login | grep -i set-cookie
```

> **从 curl 登录返回 403？**
> 那是 Nginx 的 CSRF 校验拦下了（要求 `Origin` 同源 + `mp_csrf` Cookie 与
> `X-CSRF-Token` 头一致）。用浏览器访问不受影响 —— token 是登录页 JS 生成的。
> 确实需要脚本登录时，先 `curl -c cookie.txt` 取回 Cookie 再带 `-b cookie.txt` 重试。

### 7.5 忘记密码 / 无法登录

见[第五节](#五更换访问密码)。

### 7.6 磁盘满了

```bash
df -h                                    # 看哪个分区满了
sudo du -sh /www/wwwroot/metapilot/*    # 看部署目录占用
sudo du -sh /www/wwwroot/metapilot/shared/rollback/*   # 回滚备份可能攒了很多份
```

清理：

```bash
sudo rm -rf /www/wwwroot/metapilot/shared/rollback/*        # 回滚备份
sudo rm -rf /www/wwwroot/metapilot/cache/api/*              # Nginx 缓存
sudo logrotate -f /etc/logrotate.d/metapilot                # 轮转日志
```

日常应把 `shared/rollback/` 限制保留 3~5 份（`deploy.sh` 每次部署都备份一份）。
目前脚本**不做自动清理**，因为自动删回滚点有风险 —— 建议在 `deploy.sh` 开头手动清，
或后续加一条 `ls -dt ... | tail -n +4 | xargs rm -rf`。

### 7.7 服务重启太频繁 / CPU 飙高

```bash
sudo journalctl -u metapilot --since "1 hour ago" | grep -c "Started MetaPilot"
```

正常只该有一次。若在反复重启，看 `StartLimitIntervalSec/Burst` 的报错：
多半是 `.env` 语法错或依赖缺失导致的启动即崩 —— 修好后
`sudo systemctl reset-failed metapilot && sudo systemctl restart metapilot`。

---

## 八、安全设计说明

### 8.1 分层鉴权

```
浏览器
  │  HTTPS + HSTS
  ▼
Nginx（第一道：auth_request 子请求）
  │  GET /api/auth/verify → 200 / 401
  ▼
后端（第二道：SiteAuthMiddleware 校验 mp_session Cookie）
  │
  ▼
业务路由
```

- Nginx **不持有、也不知道**访问口令：它只把问题抛给后端，看后端答 200 还是 401。
- 好处：**换密码只需改 `.env` 并重启后端**，Nginx 无需改动、无需 reload。
- 两道独立校验，任一道配置失误另一道仍能挡住。

### 8.2 登录页的安全性

| 要求 | 实现 |
|---|---|
| 不回显密码 | `input[type=password]`，登录成功后立即 `input.value = ""` |
| 密码不进 URL | 密码只在 **POST 请求体**里；不进浏览器历史、不进 `access_log`、不进 `Referer` |
| 页面无明文密码 | 页面是纯静态 HTML，不含任何密钥或会话；口令只存在于后端的 `.env` |
| 防 CSRF 登录 | 双重提交 Cookie（详见下） |
| 不泄露口令存在性 | 失败文案统一为「访问密码不正确」 |

**CSRF 方案（双重提交 Cookie，在 Nginx 侧强制）**：

1. 登录页 JS 用 `crypto.getRandomValues` 生成 32 字节随机 token；
2. 写入非 HttpOnly 的 `mp_csrf` Cookie（`SameSite=Strict; Secure`）；
3. 提交登录时把同一个 token 放进 `X-CSRF-Token` 请求头；
4. Nginx 用正则反向引用比对两者是否一致，不一致直接 403：
   ```nginx
   map "$cookie_mp_csrf:$http_x_csrf_token" $mp_csrf_bad {
       "~^([0-9a-f]{32,64}):\1$"  0;   # 一致 → 放行
       default                     1;   # 不一致/任一为空 → 拒绝
   }
   ```

   **为什么够**：跨站脚本读不到本站 Cookie（凑不出请求头值），也写不进本站 Cookie
   （跨站写 Cookie 被浏览器拦）。两头都拿不到 token，就伪造不出能通过比对的请求。

   另外还有一道独立的 **Origin 白名单**做双保险。

**为什么 token 由浏览器生成而不是后端下发？**
这样登录页就是一份**纯静态 HTML**，不需要模板引擎、不需要 Nginx `sub_filter` 注入，
也就没有「把敏感值写进可缓存的 HTML」的风险。
（后端当前的 `/api/auth/*` 已用 `SameSite=lax` + 签名的 `mp_session` Cookie 做了会话侧防 CSRF，
登录动作这一侧的 CSRF 防护落在 Nginx，两者是独立的。）

### 8.3 会话

- Cookie：`mp_session`，`HttpOnly`（JS 读不到，XSS 偷不走）、`Secure`、`SameSite=lax`、30 天。
- 无状态：token = `payload.hmac`，后端不存 session，重启后端会话依旧有效。
- 登录限流：同 IP **10 次失败锁定 15 分钟**，防口令爆破。

### 8.4 响应头

| 头 | 值 | 为什么 |
|---|---|---|
| `Strict-Transport-Security` | `max-age=15552000`（180 天） | 见下 |
| `X-Content-Type-Options` | `nosniff` | 禁止浏览器猜 MIME 类型 |
| `X-Frame-Options` | `SAMEORIGIN` | 防点击劫持（允许自家页面内嵌自己） |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | 跨站只发源站，不泄露页面路径 |

**HSTS 为什么只给 180 天，且不加 `includeSubDomains` / `preload`？**
HSTS 一旦生效就写死在浏览器里，**服务端无法撤销**。若后续误关 HTTPS 或证书链出问题，
用户端会直接无法访问且只能清浏览器数据自救。180 天足够挡住降级攻击，又保证半年内有机会自然回退。
不加 `includeSubDomains` 是因为子域可能是别的服务；不加 `preload` 是因为进入浏览器预加载名单后退出极其困难。

> **一个容易踩的坑**：Nginx 的 `add_header` 是「就近覆盖」语义 ——
> 只要某一级 `location` 里出现了任意一条 `add_header`，**server 级的全部 `add_header` 就失效**。
> 本部署的解决办法是：把安全头抽成 `snippets/mp-security-headers.conf`，
> **每个有 `add_header` 的 location 都 include 它**。改配置时务必保持这个规矩，
> 否则会出现「一加缓存头，安全头全没了」的事故。

### 8.5 服务加固

systemd 单元已启用：`NoNewPrivileges`、`PrivateTmp`、`PrivateDevices`、
`ProtectSystem=strict`（只放开 data/ 等三个可写路径）、`ProtectHome`、
`RestrictSUIDSGID`、`LockPersonality`、`MemoryMax=2G`、`LimitNOFILE`，
以及崩溃循环保护（10 秒内重启 5 次即停止）。

后端以非 root 用户 `www` 运行（与 nginx worker 同一身份，共享目录权限才自洽），
只监听 `127.0.0.1:8123`，公网入口只有 Nginx。

> 为什么不用专用的 `metapilot` 用户？宝塔上 17 个站点全是 `www:www`，
> 让本项目也用 `www` 可以让缓存目录、登录页、代码目录的属主保持一致，
> 少一处需要长期维护的权限分叉。真正的隔离由 Nginx 鉴权网关 + systemd 沙箱提供。

---

## 九、已知限制与实测状态

### 9.1 已在**真实服务器**上实测过的部分

以下都是 SSH 到 `106.53.163.170` 实际跑出来的，不是纸面推演：

| 项 | 状态 | 说明 |
|---|---|---|
| **Nginx 配置语法（完整版 443）** | ✅ **已实测通过** | 渲染后放入 `_mp_test.conf`，`nginx -t` → `test is successful` |
| **Nginx 配置语法（引导版 80）** | ✅ **已实测通过** | 同上 |
| 测试文件清理 | ✅ 已确认 | vhost 目录与 `/tmp` 均无残留，基线 `nginx -t` 未变 |
| 服务器环境勘察 | ✅ 已实测 | OpenCloudOS 9.4 / nginx 1.28.3 / acme.sh v3.1.5 / Node 18.20.8 / 可用内存 1.1GB / 8000 被占用 |
| `proxy.conf` 的全局 `proxy_cache cache_one` | ✅ 已实测存在 | 这就是坑③的来源 |
| 现有 vhost 的 SSL 写法 | ✅ 已参考 | 统一用 `listen 443 ssl;` + `http2 on;` |
| acme.sh 自动续期 cron | ✅ 已存在 | `23 4,10,16,22 * * *` |
| 全部 5 个 shell 脚本语法 | ✅ 已验证 | `bash -n` 全部通过（Git Bash 5.3） |
| `sync_content.py` 语法 | ✅ 已验证 | `py_compile` 通过 |

### 9.2 尚未实测的部分

| 项 | 状态 | 说明 |
|---|---|---|
| `provision-server.sh` 实际执行 | ❌ 未跑 | 已在**本机做过只读勘察**（目录已存在、www 用户已存在、firewalld inactive），但脚本本身未执行 |
| `issue-cert.sh` 实际签发 | ❌ 未跑 | 依赖真实签发，**按流程请勿用 `--staging` 以外的试探**，避免消耗额度 |
| `deploy.sh` 实际推送 | ❌ 未跑 | 含本地构建 + rsync/tar 两个分支 |
| systemd 单元实际起服务 | ❌ 未跑 | 端口/路径/权限需在真实部署时核对 |
| TLS 握手与 OCSP stapling | ❌ 未跑 | `nginx -t` 时用了别站点的证书占位，真实证书的 stapling 未验证 |
| 鉴权网关端到端（登录 → 放行 → 登出） | ❌ 未跑 | 需后端起来后联调 |

### 9.3 已知的设计取舍

| 取舍 | 说明 |
|---|---|
| `/api` GET 缓存 7 天，但**用户私有接口豁免** | 见 4.2 坑②。严格按「全部缓存」会导致答题记录串号，属功能性 bug |
| 前端在本地构建而非服务器 | 服务器 Node 18 + 1.1GB 内存，构建必失败。见第一节 |
| 复用 acme.sh 而非 certbot | 避免两套 CA 客户端 |
| 登录页用 `location = /mp-login.html` 而非具名 location | 具名 location 里 `$uri` 为空，`try_files` 行为各版本不一致 |
| snippet 放 `/www/server/nginx/conf/metapilot/` | 放 vhost 目录会让 `nginx -t` 失败并连累同机所有站点 |

### 9.4 关于 11 个课程包目录的说明
  ✓ 自检通过：9 个集合，无重复、资产齐全
```

### 9.3 关于 11 个课程包目录的说明

`courses/` 下有 11 个子目录，但只有 **9 个**能被 `CourseImporter` 导入：

| 目录 | manifest.json | 内容来源 |
|---|---|---|
| 9 个课程包（见上表） | ✅ 有 | 走**课程包导入**（`import_package`） |
| `demo-features` | ❌ 无 | 内容**已存在于 `core/backend/data`**（「演示功能库」），走**已有库合并** |
| `digital-image-processing` | ❌ 无 | 内容**已存在于 `core/backend/data`**（「专业核心课 / 数字图像处理」），走**已有库合并** |
| `__pycache__`、`_shared_scripts` | ❌ 无 | 不是课程包（脚本会跳过并明确报告） |

因此「两处内容源都要上线」是**完整满足**的：9 个课程包由 B 段导入，
另外 2 个随 `core/backend/data` 的库由 A 段上线，内容不会丢。
脚本对每个跳过的目录都会打印原因，**不做任何静默处理，也绝不生成 mock 数据**。

### 9.5 其它限制

- **回滚只覆盖代码**：内容合并前会备份 `index.json` 与 `libraries/` 到
  `shared/backups/content-<时间戳>/`，但**自动回滚只回滚后端源码与前端产物**，
  内容层需要手工从备份恢复（恢复命令见[第四节](#四缓存策略)与 `sync-content.sh` 的报错提示）。
- **`shared/rollback/` 不自动清理**：每次部署备份一份，磁盘紧张时需手工清理。
- **`/api` 缓存 7 天**是需求硬指标，代价是**必须依赖 `Clear-Site-Data` 与部署时清缓存**
  才能保证「改了立刻可见」，这两条链路任一断掉都会导致用户看到旧内容。
- **单机部署**：没有做多副本 / 负载均衡的适配（后端无状态，会话无状态，理论上可横向扩展）。
  注意登录限流是**进程内内存态**，多 worker 时各算各的（漏防但不误封）；
  若要扩到多实例，必须让所有实例共用同一个 `METAPILOT_AUTH_SECRET`，否则会话不通用。
- **`/api/health` 在 Nginx 侧仍需鉴权**（后端为了探针放行了它）。
  Nginx 作为第一道防线选择多加一层，因此外部监控直接请求会得到登录页；
  部署脚本的健康检查是**直连 `127.0.0.1:8123`**，不受影响。
- **同机 17 个别人的站点**：本部署只新增自己的一个 vhost 文件与一个 snippet 目录，
  但任何写错上下文的配置都可能**连累同机全部站点**一起 `nginx -t` 失败。
  这就是为什么每次改配置后都必须先 `nginx -t` 再 reload。

### 9.6 部署后的验证清单

上线后请逐条确认：

```bash
# ① 站点可访问，且未登录时被拦在登录页
curl -sI https://mp.yunchengai.site/ | head -3
#   期望：HTTP/2 200（内容是登录页）

# ② 证书是 Let's Encrypt 且域名正确
echo | openssl s_client -connect mp.yunchengai.site:443 -servername mp.yunchengai.site 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates

# ③ 后端健康（直连，绕开鉴权）
curl -s http://127.0.0.1:8123/api/health

# ④ ★ 三个扩展插件确实加载了（缺目录时是**静默**失败，日志里没有这行就是没加载）
journalctl -u metapilot -n 200 --no-pager | grep '已加载:'
#   期望能看到：ai_insight / symlink / themes

# ⑤ 插件目录确实到位
ls -d /www/wwwroot/metapilot/backend-plugins-repo /www/wwwroot/metapilot/plugins

# ⑥ 缓存头正确
curl -sI https://mp.yunchengai.site/ -H "Cookie: $COOKIE" | grep -i cache-control

# ⑦ 没碰别人：8000 端口的进程还是原来那个
ss -ltnp | grep ':8000'    # 应仍是 tests/qjy_backend
```

**浏览器侧还要手动确认（脚本查不了）**：

- 手机上打开首页 → 导航折叠成抽屉、正文不横向溢出
- 输入口令能登录，**页面上任何位置都不出现密码明文**
- 登出后再访问 `/` → 回到登录页
- 加入一门新课程后，不刷新（或刷新一次）就能在库里看到
