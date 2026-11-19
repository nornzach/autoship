#!/usr/bin/env bash
set -euo pipefail
umask 077

release=$(cd -- "${1:?usage: bash deploy/rollout-remote.sh RELEASE_DIR}" && pwd -P)
root=${AUTOSHIP_DEPLOY_ROOT:-$HOME/autoship}
export AUTOSHIP_RELEASE=${release##*/} AUTOSHIP_RELEASE_SOURCE=$release
mkdir -p "$root/evidence"
exec 9>"$root/.rollout.lock"
flock -n 9
evidence=$(mktemp -d "$root/evidence/$AUTOSHIP_RELEASE-XXXXXXXX")
printf 'Evidence: %s\n' "$evidence"

control_image=$(docker image inspect --format '{{.Id}}' "autoship-control:$AUTOSHIP_RELEASE")
web_image=$(docker image inspect --format '{{.Id}}' "autoship-web:$AUTOSHIP_RELEASE")

stack() {
  local name=$1 config=$2 env_file=$3 mode=$4
  local -a base=(docker compose -p "$name" --env-file "$env_file" -f "$config")
  local -a target=("${base[@]}" -f "$release/deploy/compose.release.yaml")
  target+=(-f "$release/deploy/compose.release-$mode.yaml")
  local database="${name}-mysql-1"
  local counts table

  mysql_read() {
    docker exec "$database" sh -ec 'MYSQL_PWD=$MYSQL_PASSWORD exec mysql --batch --skip-column-names -u "$MYSQL_USER" "$MYSQL_DATABASE" -e "$1"' sh "$1"
  }

  "${target[@]}" config --quiet
  counts=$(mysql_read 'SELECT COUNT(*) FROM unit_runs WHERE status = "running";')
  for table in external_actions followup_actions github_pr_review_actions; do
    if [[ $(mysql_read "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$table';") == 1 ]]; then
      counts+=$(mysql_read "SELECT COUNT(*) FROM $table WHERE status = 'unknown';")
    fi
  done
  if [[ $(mysql_read "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'github_issue_resolution_actions';") == 1 ]]; then
    counts+=$(mysql_read 'SELECT COUNT(*) FROM github_issue_resolution_actions WHERE ref IS NULL;')
  fi
  for table in github_issue_plan_comments github_issue_plan_closures github_declined_pull_actions; do
    if [[ $(mysql_read "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$table';") == 1 ]]; then
      counts+=$(mysql_read "SELECT COUNT(*) FROM $table WHERE ref IS NULL;")
    fi
  done
  if [[ ! "$counts" =~ ^0+$ ]]; then
    printf '%s has running work or an unresolved GitHub action; retry after it settles.\n' "$name" >&2
    return 1
  fi

  local service actual expected changes=0
  for service in api scheduler supervisor web; do
    expected=$control_image
    if [[ $service == web ]]; then expected=$web_image; fi
    actual=$(docker inspect --format '{{.Image}} {{.State.Running}}' "${name}-${service}-1")
    if [[ $actual != "$expected true" ]]; then changes=1; fi
  done
  if [[ $changes == 0 ]]; then
    printf '%s already uses %s.\n' "$name" "$AUTOSHIP_RELEASE"
    return 0
  fi

  docker inspect --format '{{.Name}} {{.Image}}' "${name}-api-1" "${name}-scheduler-1" "${name}-supervisor-1" "${name}-web-1" >"$evidence/$name.images"
  "${base[@]}" stop web api scheduler supervisor
  docker exec "$database" sh -ec 'MYSQL_PWD=$MYSQL_PASSWORD exec mysqldump --single-transaction --skip-lock-tables --no-tablespaces --set-gtid-purged=OFF -u "$MYSQL_USER" "$MYSQL_DATABASE"' | gzip >"$evidence/$name.sql.gz"
  gzip -t "$evidence/$name.sql.gz"
  "${target[@]}" run --rm --no-deps api node dist/scripts/migrate.js
  "${target[@]}" up -d --no-build --no-deps api web
  local ready=0 attempt
  for attempt in {1..20}; do
    if "${target[@]}" exec -T web wget -q --spider http://127.0.0.1:8080/healthz; then ready=1; break; fi
    sleep 1
  done
  if [[ $ready != 1 ]]; then
    printf '%s did not become healthy; workers remain stopped.\n' "$name" >&2
    return 1
  fi
  "${target[@]}" up -d --no-build --no-deps scheduler supervisor
  for service in api scheduler supervisor web; do
    expected=$control_image
    if [[ $service == web ]]; then expected=$web_image; fi
    actual=$(docker inspect --format '{{.Image}}' "${name}-${service}-1")
    if [[ $actual != "$expected" ]]; then return 1; fi
  done
  printf '%s: %s\n' "$name" "$(mysql_read 'SELECT MAX(name) FROM schema_migrations;')"
}

stack autoship "$root/source/deploy/compose.remote.yaml" "$root/secrets/deployment.env" production
