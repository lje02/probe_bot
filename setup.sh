#!/usr/bin/env bash
# =============================================================================
# 探针机器人 (Probe Bot - Node.js 22+) 一键安装、配置与 Node 安全更新脚本
#
# 用法:
#   sudo bash setup.sh              # 进入交互菜单
#   sudo bash setup.sh server       # 安装并配置服务端 (probe-server)
#   sudo bash setup.sh agent        # 安装并配置 Agent 端 (probe-agent)
#   sudo bash setup.sh update-node  # Node.js 22 LTS 安全更新 + 依赖审计 + 重建重启
#   sudo bash setup.sh status       # 查看服务状态
#   sudo bash setup.sh logs         # 查看实时日志
#   sudo bash setup.sh restart      # 重启服务
#   sudo bash setup.sh stop         # 停止服务
#   sudo bash setup.sh uninstall    # 卸载服务
# =============================================================================

set -Eeuo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "请使用 root 或 sudo 运行: sudo bash $0 $*"
  exit 1
fi

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${INSTALL_DIR}/.env"
SERVICE_USER="probe-bot"
SERVER_SVC="probe-server"
AGENT_SVC="probe-agent"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
NODE_MAJOR_REQUIRED=22

# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------
log_info() { echo -e "\033[32m==>\033[0m $*"; }
log_warn() { echo -e "\033[33m[!]\033[0m $*"; }
log_err()  { echo -e "\033[31m[x]\033[0m $*" >&2; }

sanitize_line() {
  # 去除换行符与首尾空白，避免 .env 注入多行配置
  printf '%s' "$1" | tr -d '\r\n' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
}

upsert_env() {
  local key="$1"
  local val="$2"
  val="$(sanitize_line "$val")"
  touch "$ENV_FILE"
  if grep -qE "^${key}=" "$ENV_FILE"; then
    local tmp
    tmp="$(mktemp)"
    awk -v k="$key" -v v="$val" '
      BEGIN { replaced = 0 }
      $0 ~ ("^" k "=") { print k "=" v; replaced = 1; next }
      { print }
      END { if (!replaced) print k "=" v }
    ' "$ENV_FILE" > "$tmp"
    mv "$tmp" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$val" >> "$ENV_FILE"
  fi
}

get_env_val() {
  local key="$1"
  if [[ -f "$ENV_FILE" ]]; then
    grep -E "^${key}=" "$ENV_FILE" | head -n 1 | cut -d'=' -f2- || true
  fi
}

svc_installed() {
  [[ -f "${SYSTEMD_DIR}/$1.service" ]]
}

require_systemd() {
  if ! command -v systemctl >/dev/null 2>&1; then
    log_err "当前系统未检测到 systemctl (systemd)，请手动使用 node 启动或配置进程守护。"
    exit 1
  fi
}

ensure_service_user() {
  if id -u "$SERVICE_USER" >/dev/null 2>&1; then
    return
  fi
  log_info "创建专用低权限系统用户: ${SERVICE_USER}"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  elif command -v adduser >/dev/null 2>&1; then
    adduser -S -D -H -s /sbin/nologin "$SERVICE_USER"
  else
    log_err "未找到 useradd 或 adduser，无法创建系统用户 ${SERVICE_USER}"
    exit 1
  fi
}

ensure_base_tools() {
  local need=()
  command -v curl >/dev/null 2>&1 || need+=("curl")
  command -v openssl >/dev/null 2>&1 || need+=("openssl")
  command -v git >/dev/null 2>&1 || need+=("git")

  if [[ ${#need[@]} -eq 0 ]]; then
    return
  fi

  log_info "安装基础工具: ${need[*]}"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq ca-certificates gnupg "${need[@]}"
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q ca-certificates "${need[@]}"
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q ca-certificates "${need[@]}"
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache ca-certificates "${need[@]}"
  else
    log_err "未识别的包管理器，请手动安装: ${need[*]}"
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# Node.js 22+ 安装与安全更新
# ---------------------------------------------------------------------------
current_node_major() {
  if ! command -v node >/dev/null 2>&1; then
    echo "0"
    return
  fi
  node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo "0"
}

install_or_upgrade_nodejs() {
  local force_upgrade="${1:-0}"
  local major
  major="$(current_node_major)"

  if [[ "$force_upgrade" -eq 0 && "$major" -ge "$NODE_MAJOR_REQUIRED" ]]; then
    log_info "检测到 Node.js $(node -v) (>= v${NODE_MAJOR_REQUIRED})，满足要求。"
    return
  fi

  ensure_base_tools

  if [[ "$major" -gt 0 ]]; then
    log_info "当前 Node.js 版本: $(node -v)，正在执行 Node.js ${NODE_MAJOR_REQUIRED}.x 安全更新..."
  else
    log_info "未检测到 Node.js，正在安装 Node.js ${NODE_MAJOR_REQUIRED}.x LTS..."
  fi

  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq ca-certificates curl gnupg
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
    chmod a+r /etc/apt/keyrings/nodesource.gpg
    printf 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_%s.x nodistro main\n' \
      "$NODE_MAJOR_REQUIRED" > /etc/apt/sources.list.d/nodesource.list
    apt-get update -qq
    apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    local pkg_mgr="dnf"
    command -v dnf >/dev/null 2>&1 || pkg_mgr="yum"
    local arch
    arch="$(uname -m)"
    case "$arch" in
      x86_64|amd64) arch="x86_64" ;;
      aarch64|arm64) arch="aarch64" ;;
      *) log_err "暂不支持的架构: ${arch}"; exit 1 ;;
    esac
    rpm --import https://rpm.nodesource.com/pub/el/NODESOURCE-GPG-SIGNING-KEY-EL || true
    cat > /etc/yum.repos.d/nodesource-nodejs.repo <<EOF
[nodesource-nodejs]
name=Node.js Packages for Linux RPM based distros - ${arch}
baseurl=https://rpm.nodesource.com/pub_${NODE_MAJOR_REQUIRED}.x/nodistro/nodejs/${arch}
priority=9
enabled=1
gpgcheck=1
gpgkey=https://rpm.nodesource.com/pub/el/NODESOURCE-GPG-SIGNING-KEY-EL
module_hotfixes=1
EOF
    "$pkg_mgr" makecache -q
    "$pkg_mgr" install -y nodejs
  elif command -v apk >/dev/null 2>&1; then
    apk update
    apk add --upgrade nodejs npm
  else
    log_err "无法识别系统的包管理器，请手动安装/升级 Node.js >= ${NODE_MAJOR_REQUIRED}。"
    exit 1
  fi

  major="$(current_node_major)"
  if [[ "$major" -lt "$NODE_MAJOR_REQUIRED" ]]; then
    log_err "Node.js 安装/升级后版本仍低于 ${NODE_MAJOR_REQUIRED} ($(node -v 2>/dev/null || echo '未安装'))"
    exit 1
  fi

  log_info "Node.js 更新完成: $(node -v) / npm $(npm -v)"
}

do_update_node_security() {
  log_info "开始执行 Node.js 与项目依赖安全更新..."
  local before_ver
  before_ver="$(node -v 2>/dev/null || echo '未安装')"

  install_or_upgrade_nodejs 1

  cd "$INSTALL_DIR"
  if [[ -f "${INSTALL_DIR}/package.json" ]]; then
    log_info "安装并更新 npm 依赖..."
    if [[ -f "${INSTALL_DIR}/package-lock.json" ]]; then
      npm ci --no-audit --no-fund
    else
      npm install --no-audit --no-fund
    fi

    log_info "执行 npm 安全漏洞审计 (npm audit)..."
    if ! npm audit --audit-level=moderate; then
      log_warn "检测到中等及以上依赖风险，尝试自动修复兼容更新 (npm audit fix)..."
      npm audit fix --no-fund || log_warn "部分依赖可能需要人工评估大版本升级。"
    else
      log_info "npm 安全审计通过，未发现中/高危依赖漏洞。"
    fi

    log_info "重新编译 TypeScript 构建产物..."
    npm run build
  fi

  if id -u "$SERVICE_USER" >/dev/null 2>&1; then
    chown -R "${SERVICE_USER}:${SERVICE_USER}" "$INSTALL_DIR"
    [[ -f "$ENV_FILE" ]] && chmod 600 "$ENV_FILE"
  fi

  if command -v systemctl >/dev/null 2>&1; then
    if svc_installed "$SERVER_SVC" && systemctl is-enabled --quiet "$SERVER_SVC" 2>/dev/null; then
      log_info "重启 ${SERVER_SVC} 以应用新的 Node.js 运行时..."
      systemctl restart "$SERVER_SVC"
    fi
    if svc_installed "$AGENT_SVC" && systemctl is-enabled --quiet "$AGENT_SVC" 2>/dev/null; then
      log_info "重启 ${AGENT_SVC} 以应用新的 Node.js 运行时..."
      systemctl restart "$AGENT_SVC"
    fi
  fi

  log_info "安全更新完成！Node.js 版本: ${before_ver} -> $(node -v)"
}

# ---------------------------------------------------------------------------
# 安装项目依赖与构建
# ---------------------------------------------------------------------------
install_project_deps() {
  cd "$INSTALL_DIR"
  log_info "安装 npm 依赖并校验构建..."
  if [[ -f "${INSTALL_DIR}/package-lock.json" ]]; then
    npm ci --no-audit --no-fund
  else
    npm install --no-audit --no-fund
  fi
  npm run build
}

secure_env_file() {
  if [[ -f "$ENV_FILE" ]]; then
    chmod 600 "$ENV_FILE"
    chown "${SERVICE_USER}:${SERVICE_USER}" "$ENV_FILE"
  fi
}

# ---------------------------------------------------------------------------
# 服务端安装与配置
# ---------------------------------------------------------------------------
configure_server_env() {
  local existing_auth
  existing_auth="$(get_env_val "PROBE_AUTH_TOKEN")"
  if [[ -f "$ENV_FILE" && -n "$existing_auth" ]]; then
    log_info "检测到已有 .env 配置（含 PROBE_AUTH_TOKEN），跳过交互覆盖。"
    return
  fi

  echo ""
  log_info "配置服务端环境变量（直接回车可使用方括号内默认值）："

  local bot_token chat_id auth_token server_host server_port
  read -rp "Telegram Bot Token（可选，留空则仅启用 HTTP API 与 Web 状态页）: " bot_token
  bot_token="$(sanitize_line "$bot_token")"

  chat_id=""
  if [[ -n "$bot_token" ]]; then
    while [[ -z "$chat_id" ]]; do
      read -rp "Telegram 授权 Chat ID（必填，用于接收报警与操作 Bot）: " chat_id
      chat_id="$(sanitize_line "$chat_id")"
      if [[ -z "$chat_id" ]]; then
        log_warn "启用 Telegram Bot 时必须填写 PROBE_CHAT_ID，否则未授权拦截将禁用 Bot。"
      fi
    done
  fi

  read -rp "鉴权 Token（PROBE_AUTH_TOKEN，留空将自动生成 64 位随机密钥）: " auth_token
  auth_token="$(sanitize_line "$auth_token")"
  if [[ -z "$auth_token" ]]; then
    auth_token="$(openssl rand -hex 32)"
    log_info "已自动生成高强度鉴权 Token（请妥善保存用于配置 Agent）: ${auth_token}"
  fi

  read -rp "服务端监听地址（推荐 127.0.0.1 配合 Nginx 反代，或 WireGuard 内网 IP）[127.0.0.1]: " server_host
  server_host="$(sanitize_line "${server_host:-127.0.0.1}")"
  server_host="${server_host:-127.0.0.1}"

  read -rp "服务端监听端口 [3000]: " server_port
  server_port="$(sanitize_line "${server_port:-3000}")"
  server_port="${server_port:-3000}"

  if [[ ! "$server_port" =~ ^[0-9]+$ ]] || [[ "$server_port" -lt 1 || "$server_port" -gt 65535 ]]; then
    log_err "无效端口号: ${server_port}"
    exit 1
  fi

  if [[ -f "${INSTALL_DIR}/.env.example" && ! -f "$ENV_FILE" ]]; then
    cp "${INSTALL_DIR}/.env.example" "$ENV_FILE"
  fi

  upsert_env "PROBE_BOT_TOKEN" "$bot_token"
  upsert_env "PROBE_CHAT_ID" "$chat_id"
  upsert_env "PROBE_AUTH_TOKEN" "$auth_token"
  upsert_env "PROBE_SERVER_HOST" "$server_host"
  upsert_env "PROBE_SERVER_PORT" "$server_port"

  echo ""
  log_info "服务端配置已安全写入 ${ENV_FILE}（权限 600）"
}

do_install_server() {
  require_systemd
  install_or_upgrade_nodejs 0
  ensure_service_user
  configure_server_env
  install_project_deps

  chown -R "${SERVICE_USER}:${SERVICE_USER}" "$INSTALL_DIR"
  secure_env_file

  local node_bin
  node_bin="$(command -v node)"

  log_info "生成 systemd 单元文件: ${SYSTEMD_DIR}/${SERVER_SVC}.service"
  cat > "${SYSTEMD_DIR}/${SERVER_SVC}.service" <<EOF
[Unit]
Description=Probe Bot Server (Node.js)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${node_bin} ${INSTALL_DIR}/server.ts
Restart=always
RestartSec=5

# 安全与权限隔离
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=${INSTALL_DIR}
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

# 资源配额限制
Nice=19
IOSchedulingClass=idle
CPUQuota=20%
MemoryMax=256M

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now "$SERVER_SVC"

  echo ""
  log_info "服务端安装完成并已启动！"
  log_info "监听地址: $(get_env_val PROBE_SERVER_HOST):$(get_env_val PROBE_SERVER_PORT)"
  echo "常用命令:"
  echo "  systemctl status ${SERVER_SVC}"
  echo "  journalctl -u ${SERVER_SVC} -f"
  echo "  sudo bash $0 update-node   # 执行 Node.js 安全更新"
}

# ---------------------------------------------------------------------------
# Agent 端安装与配置
# ---------------------------------------------------------------------------
configure_agent_env() {
  local existing_url existing_id
  existing_url="$(get_env_val "PROBE_SERVER_URL")"
  existing_id="$(get_env_val "PROBE_NODE_ID")"
  if [[ -f "$ENV_FILE" && -n "$existing_url" && -n "$existing_id" ]]; then
    log_info "检测到已有 .env 配置（含 PROBE_SERVER_URL 与 PROBE_NODE_ID），跳过交互覆盖。"
    return
  fi

  echo ""
  log_info "配置 Agent 环境变量："

  local server_url auth_token node_id node_name use_private allow_http
  read -rp "服务端上报地址 [https://probe.yourdomain.com/report]: " server_url
  server_url="$(sanitize_line "${server_url:-https://probe.yourdomain.com/report}")"

  read -rp "鉴权 Token（必须与服务端 PROBE_AUTH_TOKEN 一致）: " auth_token
  auth_token="$(sanitize_line "$auth_token")"

  read -rp "节点唯一 ID（仅限字母/数字/._-，如 hk-01）: " node_id
  node_id="$(sanitize_line "$node_id")"

  if [[ -z "$auth_token" || -z "$node_id" ]]; then
    log_err "鉴权 Token 和节点 ID 不能为空。"
    exit 1
  fi

  if [[ ! "$node_id" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
    log_err "节点 ID 格式无效（仅允许 1~64 位字母、数字、点、下划线、连字符）。"
    exit 1
  fi

  read -rp "节点显示名称 [${node_id}]: " node_name
  node_name="$(sanitize_line "${node_name:-$node_id}")"
  node_name="${node_name:-$node_id}"

  echo ""
  echo "服务端地址是否走 WireGuard / Tailscale 等已加密私有内网？"
  echo "  - 选 n (公网): 强制校验 https://，拒绝明文传输 Token"
  echo "  - 选 y (内网): 允许 http:// 并写入 PROBE_ALLOW_HTTP=1"
  read -rp "走私有内网吗？[y/N]: " use_private
  use_private="${use_private:-N}"

  if [[ "$use_private" =~ ^[Yy]$ ]]; then
    if [[ ! "$server_url" =~ ^https?:// ]]; then
      log_err "PROBE_SERVER_URL 必须以 http:// 或 https:// 开头。"
      exit 1
    fi
    allow_http="1"
  else
    if [[ ! "$server_url" =~ ^https:// ]]; then
      log_err "公网部署必须使用 https:// 开头的 PROBE_SERVER_URL，防止 Token 明文泄露！"
      exit 1
    fi
    allow_http=""
  fi

  if [[ -f "${INSTALL_DIR}/.env.example" && ! -f "$ENV_FILE" ]]; then
    cp "${INSTALL_DIR}/.env.example" "$ENV_FILE"
  fi

  upsert_env "PROBE_SERVER_URL" "$server_url"
  upsert_env "PROBE_AUTH_TOKEN" "$auth_token"
  upsert_env "PROBE_NODE_ID" "$node_id"
  upsert_env "PROBE_NODE_NAME" "$node_name"
  upsert_env "PROBE_ALLOW_HTTP" "$allow_http"

  echo ""
  log_info "Agent 配置已安全写入 ${ENV_FILE}（权限 600）"
}

do_install_agent() {
  require_systemd
  install_or_upgrade_nodejs 0
  ensure_service_user
  configure_agent_env
  install_project_deps

  chown -R "${SERVICE_USER}:${SERVICE_USER}" "$INSTALL_DIR"
  secure_env_file

  local node_bin
  node_bin="$(command -v node)"

  log_info "生成 systemd 单元文件: ${SYSTEMD_DIR}/${AGENT_SVC}.service"
  cat > "${SYSTEMD_DIR}/${AGENT_SVC}.service" <<EOF
[Unit]
Description=Probe Bot Agent (Node.js)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${node_bin} ${INSTALL_DIR}/agent.ts
Restart=always
RestartSec=5

# 安全与权限隔离
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=${INSTALL_DIR} /proc
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

# 资源配额限制
Nice=19
IOSchedulingClass=idle
CPUQuota=5%
MemoryMax=80M

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now "$AGENT_SVC"

  echo ""
  log_info "Agent 安装完成并已启动！"
  echo "常用命令:"
  echo "  systemctl status ${AGENT_SVC}"
  echo "  journalctl -u ${AGENT_SVC} -f"
}

# ---------------------------------------------------------------------------
# 服务选择与运维管理
# ---------------------------------------------------------------------------
choose_installed_service() {
  local has_s=0 has_a=0
  svc_installed "$SERVER_SVC" && has_s=1 || true
  svc_installed "$AGENT_SVC" && has_a=1 || true

  if [[ "$has_s" -eq 1 && "$has_a" -eq 0 ]]; then
    echo "$SERVER_SVC"
    return
  fi
  if [[ "$has_a" -eq 1 && "$has_s" -eq 0 ]]; then
    echo "$AGENT_SVC"
    return
  fi
  if [[ "$has_s" -eq 0 && "$has_a" -eq 0 ]]; then
    log_err "本机尚未安装 ${SERVER_SVC} 或 ${AGENT_SVC}。"
    return 1
  fi

  echo "" >&2
  echo "检测到本机同时安装了服务端与 Agent：" >&2
  echo "  1) ${SERVER_SVC}" >&2
  echo "  2) ${AGENT_SVC}" >&2
  read -rp "请选择要操作的服务 [1/2]: " choice >&2
  case "$choice" in
    1) echo "$SERVER_SVC" ;;
    2) echo "$AGENT_SVC" ;;
    *) log_err "无效选择"; return 1 ;;
  esac
}

do_status() {
  require_systemd
  local svc
  svc="$(choose_installed_service)" || return 0
  systemctl status "$svc" --no-pager || true
}

do_logs() {
  require_systemd
  local svc
  svc="$(choose_installed_service)" || return 0
  journalctl -u "$svc" -f
}

do_restart() {
  require_systemd
  local svc
  svc="$(choose_installed_service)" || return 0
  systemctl restart "$svc"
  log_info "已重启 ${svc}"
  systemctl status "$svc" --no-pager || true
}

do_stop() {
  require_systemd
  local svc
  svc="$(choose_installed_service)" || return 0
  systemctl stop "$svc"
  log_info "已停止 ${svc}"
}

do_uninstall() {
  require_systemd
  local svc
  svc="$(choose_installed_service)" || return 0

  read -rp "确认卸载 ${svc} 吗？[y/N]: " confirm
  if [[ ! "$confirm" =~ ^[Yy]$ ]]; then
    echo "已取消。"
    return
  fi

  systemctl stop "$svc" 2>/dev/null || true
  systemctl disable "$svc" 2>/dev/null || true
  rm -f "${SYSTEMD_DIR}/${svc}.service"
  systemctl daemon-reload
  log_info "已停止并移除 ${svc} systemd 服务。"

  if ! svc_installed "$SERVER_SVC" && ! svc_installed "$AGENT_SVC"; then
    read -rp "是否删除 ${ENV_FILE}（含 Token 密钥）？[y/N]: " del_env
    if [[ "$del_env" =~ ^[Yy]$ ]]; then
      rm -f "$ENV_FILE"
      log_info "已删除 ${ENV_FILE}"
    fi
  fi
}

show_menu() {
  echo ""
  echo "========== 探针机器人 (Node.js) 部署与安全管理 =========="
  echo "  Node.js: $(node -v 2>/dev/null || echo '未安装')"
  svc_installed "$SERVER_SVC" && echo "  服务端 : 已安装" || echo "  服务端 : 未安装"
  svc_installed "$AGENT_SVC"  && echo "  Agent  : 已安装" || echo "  Agent  : 未安装"
  echo "---------------------------------------------------------"
  echo "  1) 安装并配置 服务端 (probe-server)"
  echo "  2) 安装并配置 Agent 端 (probe-agent)"
  echo "  3) 执行 Node.js 22 安全更新与依赖审计"
  echo "  4) 查看服务状态"
  echo "  5) 查看实时日志"
  echo "  6) 重启服务"
  echo "  7) 停止服务"
  echo "  8) 卸载服务"
  echo "  0) 退出"
  echo "========================================================="
  read -rp "请选择操作: " opt
  case "$opt" in
    1) do_install_server ;;
    2) do_install_agent ;;
    3) do_update_node_security ;;
    4) do_status ;;
    5) do_logs ;;
    6) do_restart ;;
    7) do_stop ;;
    8) do_uninstall ;;
    0) exit 0 ;;
    *) log_warn "无效选择" ;;
  esac
}

case "${1:-}" in
  server)      do_install_server ;;
  agent)       do_install_agent ;;
  update-node) do_update_node_security ;;
  status)      do_status ;;
  logs)        do_logs ;;
  restart)     do_restart ;;
  stop)        do_stop ;;
  uninstall)   do_uninstall ;;
  "")          while true; do show_menu; done ;;
  *)
    echo "用法: sudo bash $0 [server|agent|update-node|status|logs|restart|stop|uninstall]"
    exit 1
    ;;
esac
