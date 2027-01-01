#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cli="$root/cli/apds.mjs"
scratch=$(mktemp -d)
pids=""
cleanup() { for pid in $pids; do kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; done; rm -rf "$scratch"; }
trap cleanup EXIT
trap 'exit 1' INT TERM
for id in owner agent; do
  : >"$scratch/$id.log"
  env -u APDS_PEER APDS_DATA_DIR="$scratch/$id-relay" APDS_HOST=127.0.0.1 APDS_PORT=0 node "$root/serve-node.mjs" >"$scratch/$id.log" 2>&1 &
  pids="$pids $!"
  for i in $(seq 1 100); do
    port=$(sed -n 's/.*APDS Node listening on 127\.0\.0\.1:\([0-9]*\).*/\1/p' "$scratch/$id.log")
    [ -z "$port" ] || break
    sleep .1
  done
  test -n "$port"
  echo "$port" >"$scratch/$id.port"
done
owner_origin=http://127.0.0.1:$(cat "$scratch/owner.port")
agent_origin=http://127.0.0.1:$(cat "$scratch/agent.port")
peer=ws://127.0.0.1:$(cat "$scratch/owner.port")
git init -q -b main --object-format=sha1 "$scratch/source"
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m Initial
export ANBOT_APDS_ORIGIN="$owner_origin"
node "$cli" publish --data "$scratch/owner" --source "$scratch/source" --branch main >"$scratch/initial.json"
repo=$(node -pe 'Buffer.from(JSON.parse(require("fs").readFileSync(0)).repoId,"base64").toString("base64url")' <"$scratch/initial.json")
first=$(node "$cli" identity --data "$scratch/first")
second=$(node "$cli" identity --data "$scratch/second")
node "$cli" identity --data "$scratch/ungranted" >/dev/null
node "$cli" writers --data "$scratch/owner" --allow "$first" --allow "$second" >"$scratch/policy.json"
export ANBOT_APDS_ORIGIN="$agent_origin" ANBOT_GIT_PEERS="$peer"
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m First
if node "$cli" push --data "$scratch/ungranted" "--repo=$repo" --source "$scratch/source" --branch main >"$scratch/ungranted.log" 2>&1; then
  echo 'Ungranted signer advanced the repo' >&2; exit 1
fi
grep -q 'not a writer' "$scratch/ungranted.log"
node "$cli" push --data "$scratch/first-repo" --identity-data "$scratch/first" "--repo=$repo" --source "$scratch/source" --branch main >"$scratch/first.json"
node "$cli" push --data "$scratch/first-repo" --identity-data "$scratch/first" "--repo=$repo" --source "$scratch/source" --branch main >"$scratch/retry.json"
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m Second
node "$cli" push --data "$scratch/second-repo" --identity-data "$scratch/second" "--repo=$repo" --source "$scratch/source" --branch main >"$scratch/second.json"
node --input-type=module - "$root" "$scratch" "$owner_origin" "$first" "$second" <<'JS'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const [root, scratch, origin, first, second] = process.argv.slice(2)
const {readMessage} = await import(pathToFileURL(root + '/cli/wiredove-content.mjs'))
const read = name => JSON.parse(readFileSync(scratch + '/' + name + '.json'))
for (const [name, signer] of [['first',first],['second',second]]) {
  const result=read(name)
  assert.equal(result.signer, signer)
  assert.ok(result.peers.length > 0 && result.peers.every(peer=>peer.confirmed))
  const {records}=await (await fetch(origin+'/records/sync?'+new URLSearchParams({id:result.updateId}))).json()
  const verified=await readMessage(records[0])
  assert.equal(verified.author,signer)
  assert.equal(verified.parsed.type,'git-update')
  assert.equal(verified.parsed.commit,result.commit)
}
assert.equal(read('retry').updateId,read('first').updateId)
assert.equal(read('retry').unchanged,true)
assert.equal(read('retry').signer,first)
assert.notEqual(first,second)
console.log('PASS: each delegated agent signs its own Git update; verified peer, no duplicate on retry.')
JS
ANBOT_APDS_ORIGIN="$owner_origin" node "$cli" clone "$repo" "$scratch/fresh-clone" --data "$scratch/reader" --peer "$peer" >/dev/null
test "$(git -C "$scratch/source" rev-parse HEAD)" = "$(git -C "$scratch/fresh-clone" rev-parse HEAD)"
git -C "$scratch/fresh-clone" fsck --full
