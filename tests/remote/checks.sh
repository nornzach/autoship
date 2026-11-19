#!/usr/bin/env bash
# 在授权远端主机上用一次性 MySQL/Redis 容器跑基础检查。不触碰生产库、队列或密钥目录。
# 默认依次执行 typecheck / 单测 / build / MySQL+BullMQ 集成；用 AUTOSHIP_CHECK_STEPS 收窄。
set -euo pipefail

[[ ${AUTOSHIP_REMOTE_TEST:-} == 1 && $HOME == /home/zach ]] || { printf 'Run on the authorized test host\n' >&2; exit 2; }
cd "$(dirname "$0")/../.."
source_root=$PWD
steps=${AUTOSHIP_CHECK_STEPS:-'npm run typecheck && npm test && npm run build && npm run test:integration'}
name="checks-$(date +%s)-$$"
prefix="autoship-$name"
evidence="$HOME/autoship/evidence/$name.log"
cleanup() {
  docker rm -fv "$prefix-mysql" "$prefix-redis" >/dev/null 2>&1 || true
  docker network rm "$prefix" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker network create --internal "$prefix" >/dev/null
docker run --pull never -d --name "$prefix-mysql" --network "$prefix" --network-alias mysql \
  -e MYSQL_DATABASE=autoship_test_checks -e MYSQL_USER=autoship -e MYSQL_PASSWORD=fixture_db_password \
  -e MYSQL_ROOT_PASSWORD=fixture_root_password mysql:8.4 >/dev/null
docker run --pull never -d --name "$prefix-redis" --network "$prefix" --network-alias redis redis:7.4 >/dev/null
for _ in $(seq 1 90); do
  docker exec "$prefix-mysql" mysql -h 127.0.0.1 -uautoship -pfixture_db_password -e 'SELECT 1' autoship_test_checks >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$prefix-mysql" mysql -h 127.0.0.1 -uautoship -pfixture_db_password -e 'SELECT 1' autoship_test_checks >/dev/null 2>&1
printf 'Evidence: %s\nSteps: %s\n' "$evidence" "$steps"
docker run --pull never --rm --network "$prefix" --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -e MYSQL_HOST=mysql -e MYSQL_DATABASE=autoship_test_checks -e MYSQL_USER=autoship -e MYSQL_PASSWORD=fixture_db_password \
  -e REDIS_URL=redis://redis:6379 -e QUEUE_PREFIX=autoship-test-checks \
  -v "$source_root:$source_root" -w "$source_root" node:22-bookworm-slim sh -ec "$steps" 2>&1 | tee "$evidence"
