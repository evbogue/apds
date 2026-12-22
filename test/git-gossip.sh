#!/bin/sh
set -eu
apds=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d)
source_pid=
peer_pid=
third_pid=
link_pid=
cleanup() {
  for pid in $source_pid $peer_pid $third_pid $link_pid; do kill "$pid" 2>/dev/null || :; done
  wait 2>/dev/null || :
  rm -r "$scratch"
}
trap cleanup EXIT
source_port=${APDS_TEST_GOSSIP_SOURCE_PORT:-18962}
peer_port=${APDS_TEST_GOSSIP_PEER_PORT:-18963}
source_origin=http://127.0.0.1:$source_port
peer_origin=http://127.0.0.1:$peer_port
wait_http() {
  for attempt in $(seq 1 60); do
    if curl -fsS "$1" >/dev/null 2>&1; then return; fi
    sleep 0.25
  done
  curl -fsS "$1" >/dev/null
}
env -u APDS_PEER APDS_GIT_REPOS= APDS_DATA_DIR="$scratch/source-apds" APDS_PORT="$source_port" node "$apds/serve-node.mjs" > "$scratch/source.log" &
source_pid=$!
wait_http "$source_origin/records/sync?recent=1"
git init -q -b main "$scratch/checkout"
printf 'initial\n' > "$scratch/checkout/file.txt"
git -C "$scratch/checkout" add file.txt
git -C "$scratch/checkout" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm initial
publish() {
  ANBOT_APDS_ORIGIN="$source_origin" node "$apds/cli/apds.mjs" publish \
    --data "$scratch/anbot" --source "$scratch/checkout" --branch main
}
publish > "$scratch/initial.json"
repo=$(node -p 'Buffer.from(require(process.argv[1]).repoId, "base64").toString("base64url")' "$scratch/initial.json")
env APDS_GIT_REPOS= APDS_PEER="ws://127.0.0.1:$source_port" APDS_DATA_DIR="$scratch/peer-apds" APDS_PORT="$peer_port" node "$apds/serve-node.mjs" > "$scratch/peer.log" &
peer_pid=$!
wait_http "$peer_origin/records/sync?recent=1"
for attempt in $(seq 1 40); do
  if grep -q '^CONNECTED!' "$scratch/peer.log"; then break; fi
  sleep 0.25
done
grep -q '^CONNECTED!' "$scratch/peer.log"
third_port=${APDS_TEST_GOSSIP_THIRD_PORT:-18964}
link_port=${APDS_TEST_GOSSIP_LINK_PORT:-18965}
third_origin=http://127.0.0.1:$third_port
node "$apds/test/git-gossip-link.mjs" "$link_port" "ws://127.0.0.1:$peer_port" "$scratch/gate" &
link_pid=$!
start_third() {
  APDS_SERVE_GIT_CLONES=1 APDS_GIT_REPOS="$repo" APDS_PEER="$1" APDS_DATA_DIR="$scratch/third" APDS_PORT="$third_port" \
    node "$apds/serve-node.mjs" > "$scratch/third.log" &
  third_pid=$!
  wait_http "$third_origin/records/sync?recent=1"
}
start_third "ws://127.0.0.1:$link_port"
for attempt in $(seq 1 40); do
  if grep -q '^CONNECTED!' "$scratch/third.log"; then break; fi
  sleep 0.25
done
grep -q '^CONNECTED!' "$scratch/third.log"
openssl rand -out "$scratch/checkout/binary" 400000
git -C "$scratch/checkout" add binary
git -C "$scratch/checkout" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm update
publish > "$scratch/update.json"
bot=$(ANBOT_APDS_ORIGIN="$source_origin" node "$apds/cli/apds.mjs" identity --data "$scratch/bot")
ANBOT_APDS_ORIGIN="$source_origin" node "$apds/cli/apds.mjs" writers --data "$scratch/anbot" --allow "$bot"
ANBOT_APDS_ORIGIN="$source_origin" node "$apds/cli/apds.mjs" sync --data "$scratch/bot" \
  --peer "ws://127.0.0.1:$source_port" --repo "$repo"
openssl rand -out "$scratch/checkout/bot-binary" 400000
git -C "$scratch/checkout" add bot-binary
git -C "$scratch/checkout" -c user.name=Bot -c user.email=bot@example.invalid commit -qm 'authorized bot update'
ANBOT_APDS_ORIGIN="$source_origin" node "$apds/cli/apds.mjs" publish --data "$scratch/bot" \
  --source "$scratch/checkout" --branch main > "$scratch/update.json"
for block in "$scratch/source-apds/andfs-blocks/"*; do
  wait_http "$peer_origin/andfs/blocks/${block##*/}"
  curl -fsS "$peer_origin/andfs/blocks/${block##*/}" -o "$scratch/received"
  cmp "$block" "$scratch/received"
done
kill "$source_pid"
wait "$source_pid" 2>/dev/null || :
source_pid=
ANBOT_APDS_ORIGIN="$peer_origin" node "$apds/cli/apds.mjs" sync --data "$scratch/replica" \
  --peer "ws://127.0.0.1:$peer_port" --repo "$repo" | node -e '
  const result = JSON.parse(require("node:fs").readFileSync(0))
  if (result.updateId !== require(process.argv[1]).updateId || result.fetched !== 0) process.exit(1)
' -- "$scratch/update.json"
echo 'PASS: signed updates trigger manifest and binary block pulls over regular APDS gossip'

# C has only heard records. A is offline; let B supply the target manifest
# and first chunk, interrupt the last chunk, then kill C without shutdown.
node --input-type=module - "$scratch" "$peer_origin" "$apds" <<'JS'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
const { yaml } = await import(pathToFileURL(process.argv[4] + '/lib/yaml.js'))
const [dir, origin] = process.argv.slice(2)
const {updateId} = JSON.parse(fs.readFileSync(dir + '/update.json'))
const record = (await (await fetch(origin + '/records/sync?id=' + encodeURIComponent(updateId))).json()).records[0]
const update = await yaml.parse(record.content)
const manifest = await (await fetch(origin + '/andfs/blocks/' + update.bundle.id)).json()
if (manifest.chunks.length < 2) throw Error('Expected a multi-chunk bundle')
fs.writeFileSync(dir + '/first', manifest.chunks[0])
fs.writeFileSync(dir + '/job', Buffer.from(updateId, 'base64').toString('base64url'))
fs.writeFileSync(dir + '/gate.tmp', manifest.chunks.at(-1))
fs.renameSync(dir + '/gate.tmp', dir + '/gate')
JS
wait_http "$third_origin/andfs/blocks/$(cat "$scratch/first")"
test -f "$scratch/third/git-transfers/$(cat "$scratch/job")"
test ! -f "$scratch/third/andfs-blocks/$(cat "$scratch/gate")"
kill -9 "$third_pid"
wait "$third_pid" 2>/dev/null || :
third_pid=
start_third "ws://127.0.0.1:$peer_port"
wait_http "$third_origin/andfs/blocks/$(cat "$scratch/gate")"
for attempt in $(seq 1 40); do
  if [ ! -f "$scratch/third/git-transfers/$(cat "$scratch/job")" ]; then break; fi
  sleep 0.25
done
test ! -f "$scratch/third/git-transfers/$(cat "$scratch/job")"
ANBOT_APDS_ORIGIN="$third_origin" node "$apds/cli/apds.mjs" clone "$repo" --data "$scratch/restarted-reader" \
  --peer "ws://127.0.0.1:$third_port" "$scratch/restarted-clone"
test "$(git -C "$scratch/restarted-clone" rev-parse HEAD)" = "$(git -C "$scratch/checkout" rev-parse HEAD)"
cmp "$scratch/checkout/bot-binary" "$scratch/restarted-clone/bot-binary"
git -C "$scratch/restarted-clone" fsck --full
echo 'PASS: third relay restarted mid-transfer, recovered from neighbor with writer offline and served exact clone'

# Stop the final upstream as well. Only C's replicated APDS blocks remain.
kill "$peer_pid"
wait "$peer_pid" 2>/dev/null || :
peer_pid=
http_clone="$third_origin/git/$repo.git"
wait_http "$http_clone/info/refs?service=git-upload-pack"
git clone -q "$http_clone" "$scratch/local-http-clone"
test "$(git -C "$scratch/local-http-clone" rev-parse HEAD)" = "$(git -C "$scratch/checkout" rev-parse HEAD)"
cmp "$scratch/checkout/bot-binary" "$scratch/local-http-clone/bot-binary"
git -C "$scratch/local-http-clone" fsck --full
echo 'PASS: smart HTTP clone served replicated local data with both upstreams offline'
