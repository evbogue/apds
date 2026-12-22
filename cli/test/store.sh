#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"
repo=$cli_root
apds=${ANBOT_TEST_APDS_REPO:-"$repo/.."}
scratch=$(mktemp -d)
port=${ANBOT_TEST_STORE_APDS_PORT:-18999}
pid=
cleanup() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || :
    wait "$pid" 2>/dev/null || :
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
env -u APDS_PEER APDS_DATA_DIR="$scratch/apds" APDS_PORT="$port" node "$apds/serve-node.mjs" > "$scratch/apds.log" 2>&1 &
pid=$!
for attempt in 1 2 3 4 5; do
  if curl -fsS "http://127.0.0.1:$port/records/sync" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$port/records/sync" >/dev/null
ANBOT_APDS_ORIGIN="http://127.0.0.1:$port" node "$repo/test/store-conformance.mjs"
printf 'PASS: store interface conformance (memory, filesystem selection, and APDS-backed records, posts, and blocks).\n'
