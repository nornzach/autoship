#!/bin/bash
set -euo pipefail
repo_dir="$(cd -- "$(dirname -- "$0")/.." && pwd)"
mkdir -p "$repo_dir/.local"
chmod 700 "$repo_dir/.local"
control_socket="$repo_dir/.local/ui-tunnel.sock"
if ! ssh -S "$control_socket" -O check zach@100.90.162.47 >/dev/null 2>&1; then
  ssh -M -S "$control_socket" -fNT -o BatchMode=yes -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
    -L 127.0.0.1:14100:100.90.162.47:4100 zach@100.90.162.47
fi
open http://127.0.0.1:14100
