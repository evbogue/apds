#!/bin/sh
set -eu
apds=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d)
source_pid=
peer_pid=
cleanup() {
  for pid in $source_pid $peer_pid; do kill "$pid" 2>/dev/null || :; done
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
wait_http "$source_origin/gossip/poll"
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
env APDS_GIT_REPOS="$repo" APDS_PEER="ws://127.0.0.1:$source_port" APDS_DATA_DIR="$scratch/peer-apds" APDS_PORT="$peer_port" node "$apds/serve-node.mjs" > "$scratch/peer.log" &
peer_pid=$!
wait_http "$peer_origin/gossip/poll"
for attempt in $(seq 1 40); do
  if grep -q '^CONNECTED!' "$scratch/peer.log"; then break; fi
  sleep 0.25
done
grep -q '^CONNECTED!' "$scratch/peer.log"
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
