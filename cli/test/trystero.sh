#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top=$cli_root
cd "$top"
scratch=$(mktemp -d)
port_a=${ANBOT_TEST_TRYSTERO_PORT_A:-18840}
port_b=${ANBOT_TEST_TRYSTERO_PORT_B:-18841}
a_pid=
b_pid=
apds_a_pid=
apds_b_pid=
cleanup() {
  for pid in "$a_pid" "$b_pid" "$apds_a_pid" "$apds_b_pid"; do
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
    fi
  done
  rm -r "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

field() {
  node -pe 'JSON.parse(require("node:fs").readFileSync(0))[process.argv[1]]' "$1"
}
wait_for_server() {
  count=0
  until test -s "$1"; do
    count=$((count + 1))
    test "$count" -lt 200
    sleep 0.1
  done
}
apds=${ANBOT_TEST_APDS_REPO:-"$top/.."}
store_a=${ANBOT_TEST_TRYSTERO_APDS_A:-18842}
store_b=${ANBOT_TEST_TRYSTERO_APDS_B:-18843}
export ANBOT_APDS_ORIGIN="http://127.0.0.1:$store_a"
peer_apds="http://127.0.0.1:$store_b"
env -u APDS_PEER APDS_DATA_DIR="$scratch/apds-a" APDS_PORT="$store_a" node "$apds/serve-node.mjs" >"$scratch/apds-a.log" &
apds_a_pid=$!
env -u APDS_PEER APDS_DATA_DIR="$scratch/apds-b" APDS_PORT="$store_b" node "$apds/serve-node.mjs" >"$scratch/apds-b.log" &
apds_b_pid=$!
wait_for_server "$scratch/apds-a.log"
wait_for_server "$scratch/apds-b.log"
pull() {
  ANBOT_APDS_ORIGIN="$peer_apds" node "$top/apds.mjs" sync --data "$scratch/b" --trystero-room "$room" --trystero-repo "$repo"
}
commit() {
  git -C "$scratch/source" add .
  git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -qm "$1"
  git -C "$scratch/source" rev-parse HEAD
}

export ANBOT_TRYSTERO_PASSWORD=$(openssl rand -hex 24)
room="test-$(openssl rand -hex 12)"
git init -q -b main "$scratch/source"
printf 'first\n' >"$scratch/source/file.txt"
first=$(commit first)
publication=$(node "$top/apds.mjs" publish --data "$scratch/a" --source "$scratch/source" --branch main)
repo=$(printf '%s' "$publication" | field repoId)
node "$top/apds.mjs" post --data "$scratch/a" --text 'Headless Trystero post' >/dev/null
node "$top/apds.mjs" serve --data "$scratch/a" --port "$port_a" --trystero-room "$room" >"$scratch/a.url" &
a_pid=$!
wait_for_server "$scratch/a.url"
node "$top/apds.mjs" discover --trystero-room "$room" | node -e '
  const id = Buffer.from(process.argv[1], "base64").toString("base64url")
  const repos = JSON.parse(require("node:fs").readFileSync(0))
  if (!repos.some(repo => repo.id === id)) process.exit(1)
' "$repo"

result=$(pull)
test "$(printf '%s' "$result" | field posts)" = 1
for post in "$scratch/a/posts/"*; do cmp "$post" "$scratch/b/posts/${post##*/}"; done

ANBOT_APDS_ORIGIN="$peer_apds" node "$top/apds.mjs" serve --data "$scratch/b" --port "$port_b" >"$scratch/b.url" &
b_pid=$!
wait_for_server "$scratch/b.url"
b_url=$(cat "$scratch/b.url")
test "$(git ls-remote "$b_url" refs/heads/main | cut -f1)" = "$first"

printf 'second\n' >>"$scratch/source/file.txt"
openssl rand -out "$scratch/source/binary" 300000
second=$(commit second)
node "$top/apds.mjs" publish --data "$scratch/a" --source "$scratch/source" --branch main >/dev/null
# Withhold the new bundle's chunk so the pull fails after receiving its manifest.
chunk=$(node --input-type=module - "$scratch/a" <<'JS'
import { createFsStore } from './storage.mjs'
import { maxManifest, parseJson } from './core.mjs'
import { parseFrontMatter } from './wiredove-content.mjs'
const store = createFsStore(process.argv[2])
const { updateId } = await store.getSelection()
const { bundle } = await parseFrontMatter(parseJson(await store.getRecord(updateId)).content)
console.log(parseJson(await store.getBlock(bundle.id, maxManifest)).chunks[0])
JS
)
mv "$scratch/apds-a/andfs-blocks/$chunk" "$scratch/withheld-chunk"
if pull >"$scratch/failed.out" 2>"$scratch/failed.err"; then
  echo 'Sync unexpectedly succeeded with a missing block' >&2
  exit 1
fi
grep -q 'Block unavailable' "$scratch/failed.err"
git clone -q "$b_url" "$scratch/previous"
test "$(git -C "$scratch/previous" rev-parse HEAD)" = "$first"
mv "$scratch/withheld-chunk" "$scratch/apds-a/andfs-blocks/$chunk"

# Reconnect with a new peer process and recover the update.
result=$(pull)
test "$(printf '%s' "$result" | field fetched)" -gt 0
kill "$b_pid"
wait "$b_pid" 2>/dev/null || :
b_pid=
rm -r "$scratch/b/cache" "$scratch/source"
ANBOT_APDS_ORIGIN="$peer_apds" node "$top/apds.mjs" serve --data "$scratch/b" --port "$port_b" \
  --trystero-room "$room" --trystero-repo "$repo" --sync-interval 1 >"$scratch/recovered.url" &
b_pid=$!
wait_for_server "$scratch/recovered.url"
git clone -q "$b_url" "$scratch/recovered"
test "$(git -C "$scratch/recovered" rev-parse HEAD)" = "$second"
git init -q -b main "$scratch/source"
git -C "$scratch/source" pull -q "$b_url" main
printf 'third\n' >>"$scratch/source/file.txt"
third=$(commit third)
node "$top/apds.mjs" publish --data "$scratch/a" --source "$scratch/source" --branch main >/dev/null
count=0
until test "$(git ls-remote "$b_url" refs/heads/main | cut -f1)" = "$third"; do
  count=$((count + 1))
  test "$count" -lt 50
  sleep 1
done
printf 'Trystero replication and interrupted-transfer recovery passed (%s -> %s)\n' "$first" "$third"
