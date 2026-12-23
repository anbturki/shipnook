#!/bin/sh
# Runs every test against the quickstart's own containers, on their own ports, and removes them.
set -eu
cd "$(dirname "$0")/.."

work="$(mktemp -d)"
env_file="$work/env"
export DEPLOY_INSTALL=test DEPLOY_API_PORT=3936 DEPLOY_WEB_PORT=3937
export DEPLOY_NETWORK_POOL=10.215.0.0/16 DEPLOY_SERVICES=private-service:3935
export DEPLOY_IDLE_SECONDS=5 DEPLOY_START_SECONDS=15 DEPLOY_BUILD_SECONDS=20 DEPLOY_KEEP=3 DEPLOY_MAX_RUNNING=8
export DEPLOY_MAX_UPLOAD_MB=2 DEPLOY_MAX_FILES_MB=8 DEPLOY_MAX_FILES=500
export DEPLOY_BUILD_DISK_MB=32 DEPLOY_APP_TEMP_MB=8
export DEPLOY_BUILD_MEMORY_MB="${DEPLOY_BUILD_MEMORY_MB:-256}"
export DEPLOY_APP_MEMORY_MB="${DEPLOY_APP_MEMORY_MB:-128}"
export DEPLOY_APP_PROCESSES="${DEPLOY_APP_PROCESSES:-64}"

compose() {
  docker compose -p shipnook-test --env-file "$env_file" \
    -f compose.yaml -f server/test/compose.yaml "$@"
}

finish() {
  status=$?
  [ "$status" -eq 0 ] || compose logs --tail 60 || true
  compose stop server >/dev/null 2>&1 || true
  compose exec -T driver node server/src/driver/main.ts remove-all >/dev/null 2>&1 || true
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}

# Set DEPLOY_ISOLATION to insist on one, as CI does.
wanted="${DEPLOY_ISOLATION:-}"
sh scripts/setup.sh "$env_file"
trap finish EXIT
trap 'exit 130' INT TERM
compose build server
compose up --detach --wait
set -a
. "$env_file"
set +a
DEPLOY_ISOLATION="${wanted:-$DEPLOY_ISOLATION}"
compose logs driver | grep -F "\"isolation\":\"$DEPLOY_ISOLATION\""
node --test server/test/deploy.test.ts
node --test server/test/restart.test.ts
