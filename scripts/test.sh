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

export COMPOSE_PROJECT_NAME=shipnook-test COMPOSE_ENV_FILES="$env_file"
export COMPOSE_FILE=compose.yaml:server/test/compose.yaml

finish() {
  status=$?
  [ "$status" -eq 0 ] || docker compose logs --tail 60 || true
  docker compose stop server >/dev/null 2>&1 || true
  docker compose exec -T driver node server/src/driver/main.ts remove-all >/dev/null 2>&1 || true
  docker compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}

# Set DEPLOY_ISOLATION to insist on one, as CI does.
wanted="${DEPLOY_ISOLATION:-}"
sh scripts/setup.sh "$env_file"
trap finish EXIT
trap 'exit 130' INT TERM
docker compose build server
docker compose up --detach --wait
set -a
. "$env_file"
set +a
DEPLOY_ISOLATION="${wanted:-$DEPLOY_ISOLATION}"
docker compose logs driver | grep -F "\"isolation\":\"$DEPLOY_ISOLATION\""
node --test server/test/deploy.test.ts
node --test server/test/restart.test.ts
# An install runs the published image of its version. CI has the one built here stand in for it.
if [ -n "${CI:-}" ]; then
  version="$(node -p 'require("./client/package.json").version')"
  docker tag shipnook:local "ghcr.io/anbturki/shipnook:$version"
  node --test server/test/setup.test.ts
fi
