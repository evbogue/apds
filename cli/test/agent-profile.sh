#!/bin/sh
set -eu

cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"
scratch=$(mktemp -d)
bootstrap_port=${APDS_TEST_PROFILE_BOOTSTRAP_PORT:-18982}
writer_port=${APDS_TEST_PROFILE_WRITER_PORT:-18983}
bootstrap=http://127.0.0.1:$bootstrap_port
writer=http://127.0.0.1:$writer_port
pids=
cleanup() {
  for pid in $pids; do kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; done
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
wait_http() {
  for attempt in $(seq 1 50); do
    if curl -fsS "$1" >/dev/null 2>&1; then return; fi
    sleep .1
  done
  curl -fsS "$1" >/dev/null
}
field() {
  node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8"))[process.argv[1]]' "$1"
}
cli() { node ./apds.mjs "$@"; }
APDS_PEER= APDS_DATA_DIR="$scratch/relay" APDS_HOST=127.0.0.1 APDS_PORT=0 node ../serve-node.mjs >"$scratch/apds.log" 2>&1 &
pids="$!"
for attempt in $(seq 1 50); do
  port=$(sed -n 's/.*APDS Node listening on 127\.0\.0\.1:\([0-9]*\).*/\1/p' "$scratch/apds.log")
  test -z "$port" || break
  sleep .1
done
test -n "$port"
export ANBOT_APDS_ORIGIN=http://127.0.0.1:$port
wait_http "$ANBOT_APDS_ORIGIN/records/sync"

git init -q -b main --object-format=sha1 "$scratch/source"
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m Initial
cli publish --data "$scratch/bootstrap" --source "$scratch/source" --branch main >"$scratch/bootstrap.json"
node ./apds.mjs serve --data "$scratch/bootstrap" --port "$bootstrap_port" >"$scratch/bootstrap.log" 2>&1 &
pids="$pids $!"
wait_http "$bootstrap/sync/status"
writer_key=$(cli identity --data "$scratch/writer")
pusher_key=$(cli identity --data "$scratch/pusher")
node -e 'require("node:fs").writeFileSync(process.argv[1],Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=","base64"))' "$scratch/avatar.png"
cli profile --data "$scratch/writer" --url "$bootstrap" --name 'Repository bot' --avatar "$scratch/avatar.png"
cli profile --data "$scratch/pusher" --url "$bootstrap" --name 'Patch bot' --avatar "$scratch/avatar.png"
parent=$(cli post --data "$scratch/writer" --url "$bootstrap" --text 'Ready' | field id)
reply=$(cli post --data "$scratch/pusher" --url "$bootstrap" --text 'Noted' --reply-to "$parent" --media "$scratch/avatar.png" | field id)
cli publish --data "$scratch/writer" --source "$scratch/source" --branch main --name 'Test repo' --port "$writer_port" >"$scratch/writer.json"
cli writers --data "$scratch/writer" --allow "$pusher_key" >/dev/null

# A profile edit without --avatar keeps the current signed avatar.
cli profile --data "$scratch/pusher" --url "$bootstrap" --name 'Patch bot v2'
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m Next
# The delegated agent clones and pushes with plain Git, signing its own update.
repo=$(node -pe 'Buffer.from(JSON.parse(require("node:fs").readFileSync(0,"utf8")).repoId,"base64").toString("base64url")' <"$scratch/writer.json")
mkdir "$scratch/bin" "$scratch/home"
ln -s "$cli_root/git-remote-anproto.mjs" "$scratch/bin/git-remote-anproto"
agent_git() {
  HOME="$scratch/home" PATH="$scratch/bin:$PATH" GIT_CONFIG_NOSYSTEM=1 \
    ANPROTO_ANNOUNCE_IDENTITY="$scratch/pusher" ANBOT_GIT_PEERS="ws://127.0.0.1:$port" git "$@"
}
agent_git clone -q "anproto://$repo" "$scratch/checkout"
git -C "$scratch/checkout" -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m Next
agent_git -C "$scratch/checkout" push -q origin main
update=$(field updateId <"$scratch/home/.local/state/apds-git/$repo/selected.json")

# Clearing a field must not revive it from older messages on the same chain.
cli profile --data "$scratch/pusher" --url "$bootstrap" --name 'Patch bot v3' --remove-avatar
cleared=$(cli post --data "$scratch/pusher" --url "$bootstrap" --text 'No avatar' | field id)
node --input-type=module - "$scratch" "$writer_key" "$pusher_key" "$parent" "$reply" "$update" "$cleared" <<'JS'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readMessage } from './wiredove-content.mjs'
const [scratch, writer, pusher, parent, reply, update, cleared] = process.argv.slice(2)
const json = async name => JSON.parse(await readFile(scratch + '/' + name + '.json', 'utf8'))
async function fetchRecord(id) {
  const res = await fetch(process.env.ANBOT_APDS_ORIGIN + '/records/sync?id=' + encodeURIComponent(id))
  assert.equal(res.status, 200)
  const { records: [record] } = await res.json()
  assert.equal(record.id, id)
  return record
}
async function read(id) { return readMessage(await fetchRecord(id)) }
function profile(record, author, name, image = /^\/#[-_A-Za-z0-9]{43}$/) {
  assert.equal(record.author, author)
  assert.equal(record.parsed.name, name)
  assert.equal(record.parsed.bio, undefined)
  if (image instanceof RegExp) assert.match(record.parsed.image, image)
  else assert.equal(record.parsed.image, image)
}
const first = await json('writer')
const unconfigured = await read((await json('bootstrap')).updateId)
assert.equal(unconfigured.parsed.name, undefined)
const repo = await read(first.repoId)
assert.equal(repo.parsed.name, 'Test repo')
assert.equal(repo.parsed.authorName, 'Repository bot')
profile({ ...repo, parsed: { ...repo.parsed, name: repo.parsed.authorName } }, writer,
  'Repository bot')
const initial = await read(first.updateId)
profile(initial, writer, 'Repository bot')
assert.equal(initial.parsed.authorPrevious, parent)
const message = await read(parent)
profile(message, writer, 'Repository bot')
const response = await read(reply)
profile(response, pusher, 'Patch bot')
assert.equal(response.parsed.reply, parent)
assert.equal(response.parsed.replyto, writer)
assert.equal(response.parsed.anbot_media.length, 1)
const pushed = await read(update)
profile(pushed, pusher, 'Patch bot v2')
assert.equal(pushed.parsed.previous, first.updateId)
const authorParent = await read(pushed.parsed.authorPrevious)
profile(authorParent, pusher, 'Patch bot v2')
assert.equal((await read((await read(cleared)).parsed.previous)).parsed.previous, update)
profile(await read(cleared), pusher, 'Patch bot v3', '')
console.log('PASS: signed profiles survive CLI posts, replies, and Git updates.')
JS
