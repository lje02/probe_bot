# Telegram 探针机器人 (Node.js / TypeScript)

多节点服务器监控 Bot：多台服务器的状态集中上报，可通过 Telegram Bot 交互查询与接收报警，同时提供轻量 Web 状态页（`GET /`）与健康检查接口（`GET /health`）。

## 功能

- 🖥 **多节点集中监控** — 每台服务器运行轻量 Agent（`agent.ts`），数据汇总到服务端（`server.ts`）
- 🔘 **按钮式交互控制台** — `/start` 弹出 inline 按钮菜单，点击导航，不用死记命令
- 🔥 **自动报警** — 节点离线、CPU/内存超阈值时主动推送，恢复正常时自动通知（带滞回防抖）
- 📈 **更细的 CPU 数据** — 每核心使用率 + 1/5/15 分钟负载均值，默认 5 秒采样上报一次
- ⚡ **主动刷新** — 点"刷新"按钮时，服务端标记待刷新状态，Agent 轮询后立即上报最新数据
- 🗑 **节点摘除** — 手动摘除（二次确认）+ 长期离线自动清理（默认 7 天）
- 🌐 **轻量状态页与 API** — `GET /` 展示实时节点概览（支持 HTML 和 JSON），`POST /report` 接收上报，`GET /refresh_check/:node_id` 响应即时刷新

## 环境要求

- **Node.js 22+**（原生支持直接运行 `.ts` 文件，如 `node server.ts`）
- **npm**（随 Node.js 附带）

## 目录结构

```
probe-bot/
├── server.ts        # 服务端 (Express API + 监控巡检 + Telegram Bot 轮询)
├── config.ts        # 服务端配置 (从环境变量 / .env 读取，固定监听 0.0.0.0:3000)
├── agent.ts         # Agent (采集本机 CPU/内存/磁盘/网络并上报)
├── package.json     # npm 脚本与依赖配置
├── tsconfig.json    # TypeScript 编译配置
├── setup.sh         # 一键安装配置与 Node.js 22 安全更新脚本
├── .env.example     # 环境变量模板
└── README.md        # 部署与使用说明
```
## git安装
sudo apt install git-all
## 进入相关目录(可自定）
cd /opt
## 克隆仓库
git clone https://github.com/lje02/probe_bot.git
## 进入仓库目录
cd probe_bot
## 运行安装脚本
sudo bash setup.sh
## 一键安装配置与 Node 安全更新脚本 (`setup.sh`)

项目提供统一脚本 `setup.sh`，支持服务端安装、Agent 安装、Node.js 22 LTS 安全更新与日常服务管理：

```bash
sudo bash setup.sh              # 打开交互式管理菜单
sudo bash setup.sh server       # 一键安装并配置服务端 (probe-server)
sudo bash setup.sh agent        # 一键安装并配置 Agent 端 (probe-agent)
sudo bash setup.sh update-node  # 更新 Node.js 22 安全补丁 + npm audit 审计 + 重启服务
sudo bash setup.sh status       # 查看运行状态
sudo bash setup.sh logs         # 查看实时日志
```

- 自动检测并安装/升级 Node.js 22+（支持 Debian/Ubuntu `apt`、RHEL/Rocky/Alma/Fedora `dnf`/`yum`、Alpine `apk`）。
- 自动创建专用低权限系统用户 `probe-bot` 运行服务，并将 `.env` 权限设为 `600`。
- 服务端默认绑定 `127.0.0.1:3000` 并自动生成 64 位随机 `PROBE_AUTH_TOKEN`；Agent 端在公网模式下强制校验 `https://`。

## 第一步：创建 Telegram Bot（可选）

如果不配置 Telegram 变量，服务端仍可正常启动并接收 Agent 上报、通过 `GET /` 查看状态；如需启用 Telegram 控制台与报警推送：

1. 在 Telegram 中搜索 `@BotFather`，发送 `/newbot`，按提示创建并获取 `PROBE_BOT_TOKEN`
2. 搜索 `@userinfobot`，发送任意消息，获取你的 `PROBE_CHAT_ID`

## 第二步：配置环境变量

复制 `.env.example` 为 `.env`（或使用 `sudo bash setup.sh server` / `agent` 交互生成）：

```bash
cp .env.example .env
```

### 服务端常用环境变量

| 变量名 | 说明 | 默认值 |
|---|---|---|
| `PROBE_BOT_TOKEN` | Telegram Bot Token（留空则仅运行 HTTP 服务，不启用 Bot） | 空 |
| `PROBE_CHAT_ID` | 接收报警推送及操作 Bot 命令的授权 Chat ID | 空 |
| `PROBE_AUTH_TOKEN` | Agent 上报与 Web 状态查看鉴权 Token（未设置时上报接口拒绝所有请求） | 空 |
| `PROBE_SERVER_HOST` | 自建 VPS 监听地址（默认仅监听本机回环 `127.0.0.1`；托管容器固定为 `0.0.0.0`） | `127.0.0.1` |
| `PROBE_SERVER_PORT` | 自建 VPS 监听端口（托管容器固定为 `3000`） | `3000` |
| `PROBE_CPU_THRESHOLD` | CPU 报警阈值（%） | `90` |
| `PROBE_MEM_THRESHOLD` | 内存报警阈值（%） | `90` |
| `PROBE_ALERT_RECOVER_MARGIN` | 报警恢复滞回余量（%） | `10` |
| `PROBE_OFFLINE_THRESHOLD_SEC` | 判定节点离线的超时秒数 | `90` |
| `PROBE_STALE_REMOVE_DAYS` | 长期离线自动清理天数 | `7` |
| `PROBE_CHECK_INTERVAL_SEC` | 后台巡检间隔（秒） | `15` |
| `PROBE_FORCE_REFRESH_WAIT_SEC` | 点击主动刷新后的等待秒数 | `6` |

> 安全说明：自建 VPS 部署时建议保持默认 `PROBE_SERVER_HOST=127.0.0.1`，仅通过 Nginx + HTTPS（或 WireGuard 内网 IP）对外提供访问，并对 `.env` 执行 `chmod 600 .env`。

### Agent 常用环境变量

| 变量名 | 说明 | 默认值 |
|---|---|---|
| `PROBE_SERVER_URL` | 服务端上报地址，例如 `https://your-domain.com/report` | 必填 |
| `PROBE_AUTH_TOKEN` | 与服务端一致的鉴权 Token | 必填 |
| `PROBE_NODE_ID` | 节点唯一 ID（仅限字母、数字、`.`、`_`、`-`，最长 64 位） | 必填 |
| `PROBE_NODE_NAME` | 节点展示名称 | 同 `PROBE_NODE_ID` |
| `PROBE_REPORT_INTERVAL_SEC` | 定时上报间隔（秒） | `5` |
| `PROBE_REFRESH_CHECK_INTERVAL_SEC` | 轮询主动刷新标记的间隔（秒） | `3` |
| `PROBE_ALLOW_HTTP` | 设为 `1` 允许非 `https://` 地址（仅限私有内网/本机调试） | 未设置 |

## 第三步：部署服务端

### 方式 A：AI Studio / Cloud Run 部署

1. 在平台环境变量中配置 `PROBE_BOT_TOKEN`、`PROBE_CHAT_ID` 和 `PROBE_AUTH_TOKEN`。
2. 构建并启动服务（平台默认执行）：
   ```bash
   npm install
   npm run build
   npm start
   ```
3. 部署后将获得公网 HTTPS 地址，Agent 端将 `PROBE_SERVER_URL` 设为 `https://<你的应用域名>/report` 即可上报。

> **注意事项**：AI Studio / Cloud Run 在无 HTTP 流量时可能自动休眠，且内存态数据（`NODES`、`ALERT_STATE`）会在容器重启后清空。休眠期间后台离线报警与 Telegram 轮询会暂停，直到下一次请求唤醒（Agent 上报请求会自动唤醒服务）。如需 24 小时无间断离线报警，请将最小实例数设为 1 或部署到常驻 VPS，并按需扩展数据库持久化。

### 方式 B：自有 Linux 服务器 / VPS 部署

推荐使用一键脚本安装：

```bash
git clone https://github.com/lje02/probe_bot.git
cd probe_bot
sudo bash setup.sh server
```

如需定期升级 Node.js 安全补丁并审计依赖：

```bash
sudo bash setup.sh update-node
```

或手动配置：

```bash
npm install
npm run build
chmod 600 .env
```

创建专用低权限系统用户（避免以 `root` 运行服务端）：

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin probe-bot
sudo chown -R probe-bot:probe-bot /opt/probe-bot
```

#### 使用 systemd 常驻运行服务端

```ini
# /etc/systemd/system/probe-server.service
[Unit]
Description=Probe Bot Server (Node.js)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=probe-bot
Group=probe-bot
WorkingDirectory=/opt/probe-bot
EnvironmentFile=/opt/probe-bot/.env
ExecStart=/usr/local/bin/node /opt/probe-bot/server.ts
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=/opt/probe-bot
CapabilityBoundingSet=
Nice=19
IOSchedulingClass=idle
CPUQuota=20%
MemoryMax=256M

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now probe-server
```

<details>
<summary>使用 Nginx 反代配置 HTTPS（推荐公网部署使用）</summary>

```nginx
server {
    listen 443 ssl;
    server_name probe.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/probe.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/probe.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

</details>

## 第四步：在被监控服务器上部署 Agent

推荐使用一键脚本安装（自动检测/升级 Node.js 22+、交互生成 `.env` 并配置低权限 systemd 服务）：

```bash
sudo bash setup.sh agent
```

或手动安装配置：

```bash
npm install
chmod 600 .env
```

配置 `.env`（示例）：

```env
PROBE_SERVER_URL=https://probe.yourdomain.com/report
PROBE_AUTH_TOKEN=your-secret-token
PROBE_NODE_ID=hk-01
PROBE_NODE_NAME=香港-01
```

如果走 WireGuard / Tailscale 等私有内网 HTTP 地址（例如 `http://10.0.0.1:3000/report`），需显式添加：

```env
PROBE_ALLOW_HTTP=1
```

启动 Agent：

```bash
npm run agent
```

#### 使用 systemd 常驻运行 Agent

```ini
# /etc/systemd/system/probe-agent.service
[Unit]
Description=Probe Bot Agent (Node.js)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=probe-bot
Group=probe-bot
WorkingDirectory=/opt/probe-bot
EnvironmentFile=/opt/probe-bot/.env
ExecStart=/usr/local/bin/node /opt/probe-bot/agent.ts
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=/opt/probe-bot /proc
CapabilityBoundingSet=
Nice=19
IOSchedulingClass=idle
CPUQuota=5%
MemoryMax=80M

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now probe-agent
```

## HTTP 接口说明

- `GET /`：返回实时节点状态页面（当请求头包含 `Accept: application/json` 时返回 JSON 摘要）
- `GET /health`：健康检查，返回 `{ ok, nodes, telegram_enabled }`
- `POST /report`：Agent 上报接口（需带 `Authorization: Bearer <PROBE_AUTH_TOKEN>`）
- `GET /refresh_check/:node_id`：Agent 轮询主动刷新标记接口（需带 `Authorization: Bearer <PROBE_AUTH_TOKEN>`）

## Telegram Bot 使用

私聊你的 Bot，发送 `/start`（或 `/menu`）会弹出按钮控制台：

```
🛰 探针机器人控制台
请选择要查看的内容：

[📊 节点状态]  [📈 流量统计]
[🗂 节点列表]  [ℹ️ 帮助]
```

也支持直接发送命令：

- `/status` — 所有节点状态
- `/node <节点名或节点ID>` — 指定节点详情（不带参数弹出节点列表）
- `/traffic` — 各节点累计流量统计
- `/remove <节点名或节点ID>` — 摘除节点（需二次确认）
- `/help` — 查看使用说明

出现异常时 Bot 会主动推送提醒：

- 🔴 节点失联（默认 90 秒无上报）
- 🔥 CPU / 内存超过阈值（默认 90%）
- 🟢 / ✅ 节点恢复上报或资源恢复正常时推送恢复通知

## 关于 CPU 与负载精度

- **每核心使用率**：`agent.ts` 通过 `os.cpus()` 在 1 秒采样窗口内计算每个逻辑核心的使用率，并在节点详情页按每行 4 核展示。
- **负载均值（load average）**：通过 `os.loadavg()` 上报 1/5/15 分钟系统负载均值。
- **网络流量速率**：在 Linux 环境下读取 `/proc/net/dev` 计算上下行速率与累计收发流量。
