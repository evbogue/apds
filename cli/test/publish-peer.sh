#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cli="$cli_root/apds.mjs"
scratch=$(mktemp -d)
local_port=${ANBOT_TEST_PEER_LOCAL_PORT:-18997}
peer_port=${ANBOT_TEST_PEER_PORT:-18998}
empty_port=${ANBOT_TEST_EMPTY_PORT:-18996}
cleanup() {
  kill $local_pid $peer_pid $empty_pid 2>/dev/null || :
  rm -rf "$scratch"
}
trap cleanup EXIT
APDS_DATA_DIR="$scratch/local-relay" APDS_HOST=127.0.0.1 APDS_PORT="$local_port" \
  node "$cli_root/../serve-node.mjs" >"$scratch/local-log" 2>&1 &
local_pid=$!
APDS_DATA_DIR="$scratch/peer-relay" APDS_HOST=127.0.0.1 APDS_PORT="$peer_port" \
  node "$cli_root/../serve-node.mjs" >"$scratch/peer-log" 2>&1 &
peer_pid=$!
APDS_DATA_DIR="$scratch/empty-relay" APDS_HOST=127.0.0.1 APDS_PORT="$empty_port" \
  node "$cli_root/../serve-node.mjs" >"$scratch/empty-log" 2>&1 &
empty_pid=$!
export ANBOT_APDS_ORIGIN="http://127.0.0.1:$local_port"
for port in $local_port $peer_port $empty_port; do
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
# from this socket and confirms the materialized ref and commit.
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
# From a fresh contributor home, infer both signed pins and remember the peer.
(
  export HOME="$scratch/contributor"
  mkdir "$HOME"
  node "$cli" fork "$repo" "$scratch/contribution" --peer "ws://127.0.0.1:$peer_port"
  cd "$scratch/contribution"
  printf 'Contributor change\n' >>README.md
  git -c user.name=Contributor -c user.email=test@example.invalid commit -qam Contribution
  if node "$cli" propose 2>"$scratch/early"; then exit 1; fi
  grep -q 'publish' "$scratch/early"
  node "$cli" publish >"$scratch/contributed"
  node "$cli" publish >"$scratch/retried"
  node "$cli" propose >"$scratch/proposal"
  hash=$(node - "$scratch" "$update" <<'JS'
const assert = require('node:assert/strict')
const read = file => JSON.parse(require('fs').readFileSync(process.argv[2] + '/' + file))
const tip = read('contributed'), proposal = read('proposal')
assert.equal(read('retried').updateId, tip.updateId)
assert.equal(proposal.upstream.update, process.argv[3])
assert.equal(proposal.fork.update, tip.updateId)
assert(proposal.proposalId && proposal.peers.some(peer => peer.confirmed))
console.log(tip.repo)
JS
)
  ANBOT_APDS_ORIGIN="http://127.0.0.1:$peer_port" node "$cli" clone "$hash" "$scratch/check" --peer "ws://127.0.0.1:$peer_port"
  test "$(git rev-parse HEAD)" = "$(git -C "$scratch/check" rev-parse HEAD)"
  git -C "$scratch/check" fsck --full
  printf 'Second change\n' >>README.md
  git -c user.name=Contributor -c user.email=test@example.invalid commit -qam Followup
  if node "$cli" propose 2>"$scratch/stale"; then exit 1; fi
  grep -q 'publish' "$scratch/stale"
  node "$cli" publish >"$scratch/second"
  node "$cli" propose >"$scratch/second-proposal"
  node - "$scratch" "$hash" "$(git rev-parse HEAD)" <<'JS'
const assert = require('node:assert/strict')
const read = file => JSON.parse(require('fs').readFileSync(process.argv[2] + '/' + file))
const tip = read('second'), proposal = read('second-proposal')
assert.equal(tip.repo, process.argv[3])
assert.equal(proposal.fork.commit, process.argv[4])
assert.equal(proposal.fork.update, tip.updateId)
assert.deepEqual(proposal.upstream, read('proposal').upstream)
JS
)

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
# Regression (Dot): A published locally only, B --peer to an EMPTY relay.
# Confirmation must include previous A; clone from that peer alone works.
git init -q -b main --object-format=sha1 "$scratch/chain"
printf 'A\n' >"$scratch/chain/README.md"
git -C "$scratch/chain" add .
git -C "$scratch/chain" -c user.name=Test -c user.email=test@example.invalid commit -q -m A
node "$cli" publish --data "$scratch/chain-node" --source "$scratch/chain" --branch main \
  --name chain-demo >"$scratch/chain-a"
printf 'B\n' >>"$scratch/chain/README.md"
git -C "$scratch/chain" add .
git -C "$scratch/chain" -c user.name=Test -c user.email=test@example.invalid commit -q -m B
chain_commit=$(git -C "$scratch/chain" rev-parse HEAD)
node "$cli" publish --data "$scratch/chain-node" --source "$scratch/chain" --branch main \
  --name chain-demo --peer "ws://127.0.0.1:$empty_port" >"$scratch/chain-b"
cat "$scratch/chain-b"
chain_repo=$(node -e "const r=JSON.parse(require('fs').readFileSync(process.argv[1]));if(!r.peers?.[0]?.confirmed)throw Error('chain not confirmed');process.stdout.write(Buffer.from(r.repoId,'base64').toString('base64url'))" "$scratch/chain-b")
ANBOT_APDS_ORIGIN="http://127.0.0.1:$empty_port" node "$cli" clone "$chain_repo" "$scratch/chain-clone" \
  --data "$scratch/chain-reader" --peer "ws://127.0.0.1:$empty_port" >"$scratch/chain-cloned"
test "$(git -C "$scratch/chain-clone" rev-parse HEAD)" = "$chain_commit"
git -C "$scratch/chain-clone" fsck --full >/dev/null

# A correctly signed historical update and a mismatched advertised commit
# must not receive exact-ref confirmation for the active branch.
EMPTY_PORT="$empty_port" SCRATCH="$scratch" node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const read = name => JSON.parse(readFileSync(join(process.env.SCRATCH, name)))
const hash = id => Buffer.from(id, 'base64').toString('base64url')
const old = read('chain-a')
const current = read('chain-b')
const check = (update, commit) => new Promise((resolve, reject) => {
  const socket = new WebSocket('ws://127.0.0.1:' + process.env.EMPTY_PORT + '/andfs/peer')
  socket.onopen = () => socket.send(JSON.stringify({
    op: 'confirm', repo: hash(update.repoId), update: hash(update.updateId), ref: 'refs/heads/main', commit
  }))
  socket.onmessage = event => { socket.close(); resolve(JSON.parse(event.data)) }
  socket.onerror = reject
})
assert.equal((await check(old, old.commit)).confirmed, false)
assert.deepEqual((await check(current, old.commit)).missing, ['signed-ref-mismatch'])
assert.equal((await check(current, current.commit)).confirmed, true)
NODE

# Regression (Dot): hash-correct malformed manifest must not confirm.
EMPTY_PORT="$empty_port" SCRATCH="$scratch" CLI_ROOT="$cli_root" node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const root = process.env.CLI_ROOT
const { loadIdentity } = await import(pathToFileURL(join(root, 'storage.mjs')))
const { createGitRecord } = await import(pathToFileURL(join(root, 'git-records.mjs')))
const { gossip } = await import(pathToFileURL(join(root, 'wiredove-sync.mjs')))
import { mkdirSync } from 'node:fs'
mkdirSync(join(process.env.SCRATCH, 'rogue'), { recursive: true })
const identity = await loadIdentity(join(process.env.SCRATCH, 'rogue'), true)
const manifest = Buffer.from(JSON.stringify({ andfs: 1, chunks: [] }))
const bundle = createHash('sha256').update(manifest).digest('base64url')
const repo = await createGitRecord(identity, { anbot: 1, type: 'git-repo', name: 'rogue', defaultRef: 'refs/heads/main' })
const update = await createGitRecord(identity, { anbot: 1, type: 'git-update',
  repo: { format: 'anproto', id: repo.id }, ref: 'refs/heads/main', objectFormat: 'sha1',
  commit: 'a'.repeat(40), bundle: { format: 'andfs-v1', id: bundle } })
const origin = 'http://127.0.0.1:' + process.env.EMPTY_PORT
for (const record of [repo, update]) { await gossip(origin, record.content); await gossip(origin, record.signature) }
const put = await fetch(origin + '/andfs/blocks/' + bundle, { method: 'PUT', body: manifest })
assert.ok(put.ok, 'manifest PUT ' + put.status)
const repoId = Buffer.from(repo.id, 'base64').toString('base64url')
const updateId = Buffer.from(update.id, 'base64').toString('base64url')
const reply = await new Promise((resolve, reject) => {
  const socket = new WebSocket('ws://127.0.0.1:' + process.env.EMPTY_PORT + '/andfs/peer')
  socket.onopen = () => socket.send(JSON.stringify({ op: 'confirm', repo: repoId, update: updateId }))
  socket.onmessage = event => { socket.close(); resolve(JSON.parse(event.data)) }
  socket.onerror = reject
})
assert.equal(reply.confirmed, false, JSON.stringify(reply))
assert.ok(reply.missing?.some(item => item.startsWith('manifest-invalid')), JSON.stringify(reply))
console.log('malformed manifest confirm rejected', reply.missing)
NODE
echo "publish-peer ok"
