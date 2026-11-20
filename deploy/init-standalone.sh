#!/usr/bin/env bash
# Manual first-start helper only. Never run this against existing deployment state.
set -euo pipefail
umask 077
set -C

fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 2 ]] || fail 'Usage: bash deploy/init-standalone.sh ABSOLUTE_SOURCE_ROOT NEW_ABSOLUTE_STATE_DIR'
source_root=$1
state_root=$2
# Restrict dotenv/path metacharacters; also avoid Docker --mount comma ambiguity.
for value in "$source_root" "$state_root"; do
  [[ $value =~ ^/[a-zA-Z0-9_./-]+$ && $value != */ ]] || fail 'Use absolute paths without spaces, metacharacters or a trailing slash.'
done
[[ -d $source_root && -f $source_root/deploy/Dockerfile && -d $source_root/sandbox ]] || fail 'SOURCE_ROOT must contain the AutoShip source and sandbox directory.'
source_root=$(cd -- "$source_root" && pwd -P)
parent=$(dirname -- "$state_root")
[[ -d $parent ]] || fail 'The parent of the new state directory must already exist.'
parent=$(cd -- "$parent" && pwd -P)
state_root="$parent/$(basename -- "$state_root")"
[[ $state_root != "$source_root" && $state_root != "$source_root/"* ]] || fail 'Keep deployment state outside the source/build context.'
[[ ! -e $state_root && ! -L $state_root ]] || fail 'Refusing existing state path; no file or key has been changed.'
# Canonicalized parents must also be safe to encode as unquoted dotenv values.
for value in "$source_root" "$state_root"; do
  [[ $value =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail 'Resolved paths contain unsupported dotenv characters.'
done
command -v openssl >/dev/null || fail 'OpenSSL is required to generate fresh random secrets.'
project="autoship-$(openssl rand -hex 6)"
mysql_password=$(openssl rand -hex 32)
mysql_root_password=$(openssl rand -hex 32)
setup_code=$(openssl rand -hex 32)
master_key=$(openssl rand -base64 32)
# mkdir without -p refuses races/existing paths. Noclobber also guards each file.
mkdir -m 700 -- "$state_root"
trap 'printf "Initialization failed; preserve and inspect the new directory before proceeding: %s\n" "$state_root" >&2' ERR
printf '%s\n' "$master_key" > "$state_root/master_key"
cat > "$state_root/deployment.env" <<EOF
# Fresh standalone instance. Keep this file private; never source untrusted env files.
AUTOSHIP_COMPOSE_PROJECT_NAME=$project
AUTOSHIP_IMAGE_TAG=$project
QUEUE_PREFIX=$project
SOURCE_ROOT=$source_root
AUTOSHIP_BIND_ADDRESS=127.0.0.1
AUTOSHIP_WEB_PORT=4100
EXECUTOR_NAME=AutoShip control plane
MYSQL_DATABASE=autoship
MYSQL_USER=autoship
MYSQL_PASSWORD=$mysql_password
MYSQL_ROOT_PASSWORD=$mysql_root_password
API_TOKEN=$setup_code
AUTOSHIP_MASTER_KEY_FILE=$state_root/master_key
GITHUB_ALLOWED_REPOSITORIES=
EOF
printf 'Created private deployment.env and master_key in %s (no services started).\n' "$state_root"
if [[ $(id -u) != 1000 ]]; then
  printf 'Before starting containers, arrange for ONLY the new master_key file to be readable by container uid 1000; keep mode 0600. See README.\n'
fi
printf 'Keep the master key and database backed up separately. Do not regenerate the key for an existing database.\n'
