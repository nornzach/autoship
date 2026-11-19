#!/usr/bin/env bash
set -euo pipefail

[[ ${AUTOSHIP_REMOTE_TEST:-} == 1 && $HOME == /home/zach ]] || { printf 'Run on the authorized test host\n' >&2; exit 2; }
cd "$(dirname "$0")/../.."
source_root=$PWD
work=$(mktemp -d "$HOME/autoship/work/ops-eval-XXXXXX")
prefix="autoship-${work##*/}"
evidence="$HOME/autoship/evidence/${work##*/}.log"
cleanup() {
  docker rm -fv "$prefix-app" "$prefix-mysql" "$prefix-redis" >/dev/null 2>&1 || true
  docker network rm "$prefix" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
docker network create --internal "$prefix" >/dev/null
docker run --pull never -d --name "$prefix-mysql" --network "$prefix" --network-alias mysql \
  -e MYSQL_DATABASE=autoship_test_ops_loop -e MYSQL_USER=autoship -e MYSQL_PASSWORD=fixture_db_password \
  -e MYSQL_ROOT_PASSWORD=fixture_root_password mysql:8.4 >/dev/null
docker run --pull never -d --name "$prefix-redis" --network "$prefix" --network-alias redis redis:7.4 >/dev/null
for elapsed in $(seq 1 60); do
  if docker exec "$prefix-mysql" mysql -h 127.0.0.1 -uautoship -pfixture_db_password -e 'SELECT 1' autoship_test_ops_loop >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$prefix-mysql" mysql -h 127.0.0.1 -uautoship -pfixture_db_password -e 'SELECT 1' autoship_test_ops_loop >/dev/null 2>&1
docker exec -e MYSQL_PWD=fixture_root_password "$prefix-mysql" mysql -uroot -e \
  "CREATE DATABASE autoship_test_ops_regression; GRANT ALL ON autoship_test_ops_regression.* TO 'autoship'@'%';"
printf 'Evidence: %s\n' "$evidence"
docker run --pull never --rm --name "$prefix-app" --network "$prefix" --user "$(id -u):$(id -g)" --group-add "$(stat -c %g /var/run/docker.sock)" -e HOME=/tmp \
  -e MYSQL_HOST=mysql -e MYSQL_DATABASE=autoship_test_ops_loop -e MYSQL_USER=autoship -e MYSQL_PASSWORD=fixture_db_password \
  -e REDIS_URL=redis://redis:6379 -e QUEUE_PREFIX=autoship-test-ops-loop -e AUTOSHIP_REMOTE_TEST=1 \
  -e AUTOSHIP_OPERATIONS_BROWSER="${AUTOSHIP_OPERATIONS_BROWSER:-0}" \
  -e PI_TEST_IMAGE="$(docker image inspect -f '{{.Id}}' "${PI_TEST_IMAGE:-autoship-pi:0.73.1}")" \
  -e CLAUDE_TEST_IMAGE="$(docker image inspect -f '{{.Id}}' "${CLAUDE_TEST_IMAGE:-autoship-claude:local}")" \
  -e VERIFY_TEST_IMAGE="$(docker image inspect -f '{{.Id}}' "${VERIFY_TEST_IMAGE:-autoship-verify:mainline-v1}")" \
  -e WORKSPACE_ROOT="$work" -e SOURCE_ROOT="$source_root" -v "$work:$work" -v "$source_root:$source_root" \
  -v /var/run/docker.sock:/var/run/docker.sock -v /usr/bin/docker:/usr/local/bin/docker:ro -w "$source_root" \
  node:22-bookworm-slim sh -ec 'npm run typecheck && npm run build && node --import tsx tests/remote/operations.ts && npm test &&
    MYSQL_DATABASE=autoship_test_ops_regression QUEUE_PREFIX=autoship-test-ops-regression npm run test:integration' \
  2>&1 | tee "$evidence"
