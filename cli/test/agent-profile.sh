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
wait_http "$ANBOT_APDS_ORIGIN/records"

git init -q -b main --object-format=sha1 "$scratch/source"
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m Initial
cli publish --data "$scratch/bootstrap" --source "$scratch/source" --branch main >"$scratch/bootstrap.json"
cli serve --data "$scratch/bootstrap" --port "$bootstrap_port" >"$scratch/bootstrap.log" 2>&1 &
pids="$pids $!"
wait_http "$bootstrap/sync/status"
writer_key=$(cli identity --data "$scratch/writer")
pusher_key=$(cli identity --data "$scratch/pusher")
node -e 'require("node:fs").writeFileSync(process.argv[1],Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=","base64"))' "$scratch/avatar.png"
cli profile --data "$scratch/writer" --url "$bootstrap" --name 'Repository bot' --avatar "$scratch/avatar.png" --bio 'I publish releases.'
cli profile --data "$scratch/pusher" --url "$bootstrap" --name 'Patch bot' --avatar "$scratch/avatar.png" --bio 'I write patches.'
parent=$(cli post --data "$scratch/writer" --url "$bootstrap" --text 'Ready' | field id)
reply=$(cli post --data "$scratch/pusher" --url "$bootstrap" --text 'Noted' --reply-to "$parent" --media "$scratch/avatar.png" | field id)
cli publish --data "$scratch/writer" --source "$scratch/source" --branch main --name 'Test repo' --port "$writer_port" >"$scratch/writer.json"
cli serve --data "$scratch/writer" --port "$writer_port" --enable-push >"$scratch/writer.log" 2>&1 &
pids="$pids $!"
wait_http "$writer/sync/status"

# A profile edit without --bio/--avatar keeps both signed fields.
cli profile --data "$scratch/pusher" --url "$bootstrap" --name 'Patch bot v2'
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m Next
clone=$(field cloneUrl <"$scratch/writer.json")
cli push --data "$scratch/pusher" --source "$scratch/source" --url "$clone" | tail -1 >"$scratch/pushed.json"
post=$(field id <"$scratch/pushed.json")
update=$(curl -fsS "$writer/sync/status" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).selection.updateId')
test "$(git ls-remote "$clone" HEAD | cut -f1)" = "$(git -C "$scratch/source" rev-parse HEAD)"

# Clearing a field must not revive it from older messages on the same chain.
cli profile --data "$scratch/pusher" --url "$bootstrap" --name 'Patch bot v3' --remove-avatar --bio ''
cleared=$(cli post --data "$scratch/pusher" --url "$bootstrap" --text 'No avatar' | field id)
node --input-type=module - "$scratch" "$writer_key" "$pusher_key" "$parent" "$reply" "$post" "$update" "$cleared" <<'JS'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readMessage } from './wiredove-content.mjs'
const [scratch, writer, pusher, parent, reply, post, update, cleared] = process.argv.slice(2)
const json = async name => JSON.parse(await readFile(scratch + '/' + name + '.json', 'utf8'))
async function fetchRecord(id) {
  const res = await fetch(process.env.ANBOT_APDS_ORIGIN + '/records/' + encodeURIComponent(id))
  assert.equal(res.status, 200)
  const record = await res.json()
  assert.equal(record.id, id)
  return record
}
async function read(id) { return readMessage(await fetchRecord(id)) }
function profile(record, author, name, bio, image = /^\/#[-_A-Za-z0-9]{43}$/) {
  assert.equal(record.author, author)
  assert.equal(record.parsed.name, name)
  assert.equal(record.parsed.bio, bio)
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
  'Repository bot', 'I publish releases.')
const initial = await read(first.updateId)
profile(initial, writer, 'Repository bot', 'I publish releases.')
const message = await read(parent)
profile(message, writer, 'Repository bot', 'I publish releases.')
const response = await read(reply)
profile(response, pusher, 'Patch bot', 'I write patches.')
assert.equal(response.parsed.reply, parent)
assert.equal(response.parsed.replyto, writer)
assert.equal(response.parsed.anbot_media.length, 1)
const pushed = await read(update)
profile(pushed, writer, 'Repository bot', 'I publish releases.')
assert.equal(pushed.parsed.previous, first.updateId)
const receipt = await read(pushed.parsed.pushId)
profile(receipt, writer, 'Repository bot', 'I publish releases.')
const signedPush = await readMessage(receipt.parsed.announcement)
profile(signedPush, pusher, 'Patch bot v2', 'I write patches.')
assert.equal(signedPush.parsed.commit, pushed.parsed.commit)
const visible = await read(post)
profile(visible, pusher, 'Patch bot v2', 'I write patches.', signedPush.parsed.image)
assert.match(visible.parsed.body, /Pushed \[/)
profile(await read(cleared), pusher, 'Patch bot v3', '', '')
console.log('PASS: signed profiles survive CLI posts, replies, Git updates, receipts, and push announcements.')
JS
