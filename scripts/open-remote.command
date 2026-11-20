#!/bin/bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# -le 1 ]] || fail 'Usage: open-remote.command [SSH_HOST]; configure the target with AUTOSHIP_SSH_TARGET_HOST and AUTOSHIP_WEB_PORT.'
remote=${AUTOSHIP_SSH_HOST:-${1:-}}
[[ -n $remote ]] || fail 'Set AUTOSHIP_SSH_HOST (an SSH config alias or user@host), or pass it as the only argument. No remote host is assumed.'
target=${AUTOSHIP_SSH_TARGET_HOST:-127.0.0.1}
remote_port=${AUTOSHIP_WEB_PORT:-4100}
local_port=${AUTOSHIP_LOCAL_PORT:-14100}
[[ $remote =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.@:-]*$ ]] || fail 'Invalid SSH host. Use an SSH config alias for additional SSH options.'
[[ $target =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$ ]] || fail 'Invalid forwarding target host.'
for port in "$remote_port" "$local_port"; do
  [[ $port =~ ^[0-9]{1,5}$ ]] || fail 'Ports must be integers from 1 to 65535.'
  (( 10#$port >= 1 && 10#$port <= 65535 )) || fail 'Ports must be integers from 1 to 65535.'
done

# A private, short directory avoids Unix socket path limits and never changes
# permissions of an existing repository, HOME, or shared directory.
uid=$(id -u)
socket_dir=${AUTOSHIP_TUNNEL_DIR:-/tmp/autoship-ui-$uid}
[[ $socket_dir == /* && ! -L $socket_dir ]] || fail 'Tunnel directory must be an absolute, non-symlink path.'
if [[ ! -e $socket_dir ]]; then mkdir -m 700 -- "$socket_dir"; fi
[[ -d $socket_dir && -O $socket_dir ]] || fail 'Tunnel directory must be owned by the current user.'
mode=$(stat -c '%a' "$socket_dir" 2>/dev/null || stat -f '%Lp' "$socket_dir")
[[ $mode == 700 ]] || fail 'Existing tunnel directory must have mode 0700; choose a new private AUTOSHIP_TUNNEL_DIR.'
# Different hosts/targets/ports must never accidentally reuse the same forward.
read -r tunnel_id _ <<< "$(printf '%s\n' "$remote" "$target" "$remote_port" "$local_port" | cksum)"
control_socket="$socket_dir/$tunnel_id.sock"
forward_target=$target
if [[ $target == *:* ]]; then forward_target="[$target]"; fi
if ! ssh -S "$control_socket" -O check "$remote" >/dev/null 2>&1; then
  ssh -M -S "$control_socket" -fNT -o BatchMode=yes -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
    -L "127.0.0.1:$local_port:$forward_target:$remote_port" "$remote"
fi
url="http://127.0.0.1:$local_port"
printf 'Remote UI: %s\nClose tunnel: ssh -S %q -O exit %q\n' "$url" "$control_socket" "$remote"
if command -v open >/dev/null 2>&1; then
  open "$url"
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$url"
fi
