#!/bin/sh
# Writes the .env the quickstart runs with: random keys, and the strongest isolation this Docker has.
set -eu
target="${1:-$(dirname "$0")/../.env}"

if [ -e "$target" ]; then
  echo "$target already exists, left as it is"
  exit 0
fi

random_hex() {
  od -An -tx1 -N "$1" /dev/urandom | tr -d ' \n'
}

runtimes="$(docker info --format '{{range $name, $_ := .Runtimes}}{{$name}} {{end}}')"
case " $runtimes " in
  *" runsc "*) isolation=gvisor ;;
  *) isolation=container ;;
esac

umask 077
cat >"$target" <<ENV
DEPLOY_API_KEY=$(random_hex 32)
DEPLOY_ENCRYPTION_KEY=$(random_hex 32)
DEPLOY_ISOLATION=$isolation
ENV
echo "wrote $target"
if [ "$isolation" = container ]; then
  echo "This Docker has no gVisor (runsc), so builds and apps will share its kernel."
  echo "That is fine for a try. Do not deploy code you do not trust this way."
fi
