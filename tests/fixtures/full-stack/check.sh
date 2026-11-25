#!/bin/sh
set -eu

test ! -S /var/run/docker.sock
test -z "${GH_TOKEN:-}${GITHUB_TOKEN:-}${DATABASE_URL:-}"
npm ci --offline --cache /opt/fixture/npm --ignore-scripts --no-audit --no-fund
tmp=$(mktemp -d)
node_pid=''
go_pid=''
cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ -f "$tmp/node.log" ]; then tail -80 "$tmp/node.log"; fi
  if [ -n "$node_pid" ]; then kill "$node_pid" 2>/dev/null || true; fi
  if [ -n "$go_pid" ]; then kill "$go_pid" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
GOMAXPROCS=2 GOTOOLCHAIN=local go build -o "$tmp/gateway" main.go
node service.mjs >"$tmp/node.log" 2>&1 &
node_pid=$!
"$tmp/gateway" &
go_pid=$!
for attempt in $(seq 1 20); do
  if curl -fsS --max-time 2 http://127.0.0.1:8000/health >/dev/null; then break; fi
  sleep 1
done
curl -fsS --max-time 2 http://127.0.0.1:8000/health >/dev/null
node check.mjs
