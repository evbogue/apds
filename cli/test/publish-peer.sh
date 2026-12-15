#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cli="$cli_root/apds.mjs"
scratch=$(mktemp -d)
local_port=${ANBOT_TEST_PEER_LOCAL_PORT:-18997}
peer_port=${ANBOT_TEST_PEER_PORT:-18998}
cleanup() {
  kill $local_pid $peer_pid 2>/dev/null || :
  rm -rf "$scratch"
}
trap cleanup EXIT
APDS_DATA_DIR="$scratch/local-relay" APDS_HOST=127.0.0.1 APDS_PORT="$local_port" \
  node "$cli_root/../serve-node.mjs" >"$scratch/local-log" 2>&1 &
local_pid=$!
APDS_DATA_DIR="$scratch/peer-relay" APDS_HOST=127.0.0.1 APDS_PORT="$peer_port" \
  node "$cli_root/../serve-node.mjs" >"$scratch/peer-log" 2>&1 &
peer_pid=$!
export ANBOT_APDS_ORIGIN="http://127.0.0.1:$local_port"
for port in $local_port $peer_port; do
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS "http://127.0.0.1:$port/records?after=0" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  curl -fsS "http://127.0.0.1:$port/records?after=0" >/dev/null
done

git init -q -b main --object-format=sha1 "$scratch/source"
printf 'peer replication\n' >"$scratch/source/README.md"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m Genesis
commit=$(git -C "$scratch/source" rev-parse HEAD)

# Publish announces to the empty peer relay, which auto-pulls the bundle
# from this socket and confirms it can serve update+complete bundle.
node "$cli" publish --data "$scratch/node" --source "$scratch/source" --branch main \
  --name peer-demo --peer "ws://127.0.0.1:$peer_port" >"$scratch/published"
cat "$scratch/published"
repo=$(node -e "const r=JSON.parse(require('fs').readFileSync(process.argv[1]));if(!r.peers?.[0]?.confirmed)throw Error('no peer confirmation');process.stdout.write(Buffer.from(r.repoId,'base64').toString('base64url'))" "$scratch/published")
update=$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(process.argv[1])).updateId)" "$scratch/published")

# Fresh clone from the peer relay alone proves replication.
mkdir -p "$scratch/reader-parent"
ANBOT_APDS_ORIGIN="http://127.0.0.1:$peer_port" node "$cli" clone "$repo" "$scratch/clone" \
  --data "$scratch/reader" --peer "ws://127.0.0.1:$peer_port" >"$scratch/cloned"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$commit"
git -C "$scratch/clone" fsck --full >/dev/null

# Fork + proposal via CLI, replicated to the peer.
printf 'fork change\n' >>"$scratch/source/README.md"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m Fork
fork_commit=$(git -C "$scratch/source" rev-parse HEAD)
node "$cli" fork --data "$scratch/fork-node" --identity-data "$scratch/node" \
  --source "$scratch/source" --branch main --name peer-demo-fork \
  --upstream "$repo" --upstream-update "$update" --upstream-commit "$commit" \
  --peer "ws://127.0.0.1:$peer_port" >"$scratch/forked"
cat "$scratch/forked"
fork_repo=$(node -e "process.stdout.write(Buffer.from(JSON.parse(require('fs').readFileSync(process.argv[1])).repoId,'base64').toString('base64url'))" "$scratch/forked")
fork_update=$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(process.argv[1])).updateId)" "$scratch/forked")
node "$cli" propose --data "$scratch/fork-node" --identity-data "$scratch/node" \
  --upstream "$repo" --upstream-update "$update" --upstream-commit "$commit" \
  --fork "$fork_repo" --fork-update "$fork_update" --fork-commit "$fork_commit" \
  --peer "ws://127.0.0.1:$peer_port" >"$scratch/proposed"
cat "$scratch/proposed"
node -e "const r=JSON.parse(require('fs').readFileSync(process.argv[1]));if(!r.proposalId||!r.peers?.[0]?.confirmed)throw Error('proposal not confirmed')" "$scratch/proposed"
echo "publish-peer ok"
