#!/usr/bin/env bash
# 一键启动：准备依赖 → 准备数据库 → 构建 → 启动服务并打开浏览器。可重复运行。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
command -v fnm >/dev/null 2>&1 && eval "$(fnm env 2>/dev/null)" || true

say() { printf '\n\033[1m▶ %s\033[0m\n' "$*"; }
die() { printf '\n\033[31m✗ %s\033[0m\n' "$*" >&2; wait_key; exit 1; }
wait_key() { [ -t 0 ] && [ "${AUTOSHIP_NO_PAUSE:-}" != 1 ] && read -rsn1 -p "按任意键关闭…" || true; }

envval() {
  local name=$1 fallback=$2 value="${!1:-}"
  if [ -z "$value" ] && [ -f .env ]; then
    value=$(sed -n "s/^${name}=//p" .env | tail -n1 | sed -e 's/^["'\'']//' -e 's/["'\'']$//')
  fi
  printf '%s' "${value:-$fallback}"
}

upsert_env() {
  local name=$1 value=$2
  touch .env
  if grep -q "^${name}=" .env; then
    sed -i.bak "s|^${name}=.*|${name}=${value}|" .env && rm -f .env.bak
  else
    printf '%s=%s\n' "$name" "$value" >> .env
  fi
}

rand_pass() { openssl rand -hex 16 2>/dev/null || head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

DATABASE_URL=$(envval DATABASE_URL 'mysql://root@127.0.0.1:3306/autoship')
HOST=$(envval HOST 127.0.0.1)
PORT=$(envval PORT 4100)
AUTOSHIP_HOME=$(envval AUTOSHIP_HOME "$HOME/.autoship")

port_open() { (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null; }

ensure_docker() {
  command -v docker >/dev/null 2>&1 || return 1
  docker info >/dev/null 2>&1 && return 0
  say "启动 Docker"
  if [ "$(uname)" = Darwin ]; then
    if command -v colima >/dev/null 2>&1; then
      mkdir -p "$AUTOSHIP_HOME"
      colima start --mount "$AUTOSHIP_HOME:w" || true
    elif [ -d /Applications/Docker.app ]; then
      open -ga Docker
    fi
  elif command -v systemctl >/dev/null 2>&1; then
    systemctl start docker 2>/dev/null || sudo -n systemctl start docker 2>/dev/null || true
  fi
  for _ in $(seq 1 90); do
    docker info >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

# ---- Node ----
command -v node >/dev/null 2>&1 || die "没有找到 Node.js。请安装 Node.js 24+（https://nodejs.org，或 nvm install 24）后重试。"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || die "当前 Node.js 是 $(node -v)，需要 24 以上。请升级（nvm install 24）后重试。"

# ---- 依赖 ----
if [ ! -d node_modules ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  say "安装依赖"
  npm install --no-audit --no-fund
fi

# ---- 数据库 ----
if [[ $DATABASE_URL =~ ^mysql://([^@/]*@)?([^:/]+)(:([0-9]+))?/ ]]; then
  DB_AUTH=${BASH_REMATCH[1]}; DB_HOST=${BASH_REMATCH[2]}; DB_PORT=${BASH_REMATCH[4]:-3306}
else
  die "DATABASE_URL 格式不对：$DATABASE_URL。应类似 mysql://root@127.0.0.1:3306/autoship"
fi

wait_mysql() {
  for _ in $(seq 1 60); do
    docker exec autoship-mysql mysqladmin ping -h 127.0.0.1 --silent >/dev/null 2>&1 && return 0
    sleep 2
  done
  die "MySQL 容器两分钟内没有就绪。查看日志：docker logs autoship-mysql"
}

if port_open "$DB_HOST" "$DB_PORT"; then
  say "数据库已在 $DB_HOST:$DB_PORT 运行"
elif [[ $DB_HOST != 127.0.0.1 && $DB_HOST != localhost ]]; then
  die "连不上数据库 $DB_HOST:$DB_PORT。请确认它在运行，或修改 .env 里的 DATABASE_URL。"
elif docker container inspect autoship-mysql >/dev/null 2>&1; then
  ensure_docker || die "Docker 不可用，无法启动已有的 autoship-mysql 容器。"
  say "启动已有的 MySQL 容器 autoship-mysql"
  docker start autoship-mysql >/dev/null
  wait_mysql
  # 既有空密码容器：设上随机密码并写回 .env，控制库不应对同 bridge 的 agent 容器敞开
  DB_PASS=$(envval AUTOSHIP_DB_PASSWORD '')
  if [ -z "$DB_PASS" ] && docker exec autoship-mysql mysql -uroot -e 'SELECT 1' >/dev/null 2>&1; then
    DB_PASS=$(rand_pass)
    if docker exec autoship-mysql mysql -uroot -e "ALTER USER 'root'@'%' IDENTIFIED BY '${DB_PASS}'; ALTER USER 'root'@'localhost' IDENTIFIED BY '${DB_PASS}'; FLUSH PRIVILEGES;" >/dev/null 2>&1; then
      upsert_env AUTOSHIP_DB_PASSWORD "$DB_PASS"
      upsert_env DATABASE_URL "mysql://root:${DB_PASS}@127.0.0.1:${DB_PORT}/autoship"
    fi
  fi
elif [[ $DB_AUTH == *:* ]]; then
  die "本机 $DB_PORT 端口没有 MySQL 在监听，而 DATABASE_URL 带了密码，无法替你自动创建。请先启动该 MySQL，或去掉密码用自动创建的库。"
else
  ensure_docker || die "本机没有可用的 MySQL，也没有可用的 Docker 来自动运行一个。请安装 Docker（macOS 推荐 brew install colima docker && colima start；Linux 见 docs.docker.com/engine/install），或自行安装 MySQL 8.4 后重试。"
  say "用 Docker 启动 MySQL 8.4（随机 root 密码 + 专用网络，数据保存在卷 autoship-mysql 里）"
  DB_PASS=$(rand_pass)
  docker network create autoship-db >/dev/null 2>&1 || true
  docker run -d --name autoship-mysql --network autoship-db --restart unless-stopped \
    -p "127.0.0.1:$DB_PORT:3306" -v autoship-mysql:/var/lib/mysql \
    -e MYSQL_ROOT_PASSWORD="$DB_PASS" mysql:8.4 >/dev/null
  wait_mysql
  upsert_env AUTOSHIP_DB_PASSWORD "$DB_PASS"
  upsert_env DATABASE_URL "mysql://root:${DB_PASS}@127.0.0.1:${DB_PORT}/autoship"
fi

# Docker 执行环境（可选）：装了就顺手拉起来，没有也不影响宿主机模式。
ensure_docker >/dev/null 2>&1 || true

# ---- 构建 ----
if [ ! -f dist/.built ] || [ -n "$(find apps packages package.json package-lock.json tsconfig.json -type f -not -path '*/node_modules/*' -newer dist/.built -print -quit)" ]; then
  say "构建"
  npm run build
  touch dist/.built
fi

# ---- 启动 ----
URL="http://$HOST:$PORT"
[ "$HOST" = 0.0.0.0 ] && URL="http://127.0.0.1:$PORT"
open_url() {
  if command -v open >/dev/null 2>&1; then open "$URL"; elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL" >/dev/null 2>&1; fi
}
if port_open 127.0.0.1 "$PORT"; then
  say "autoship 已在运行：$URL"
  open_url
  exit 0
fi
(
  for _ in $(seq 1 60); do
    port_open 127.0.0.1 "$PORT" && { open_url; exit 0; }
    sleep 1
  done
) &

say "autoship 运行中：$URL（关闭此窗口或按 Ctrl+C 停止）"
exec npm start
