#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cli="$cli_root/apds.mjs"
scratch=$(mktemp -d)
port=${ANBOT_TEST_EMPTY_PORT:-18796}
relay_port=${ANBOT_TEST_EMPTY_APDS_PORT:-18996}
server=
writer_server=
apds_server=
cleanup() {
  if [ -n "$writer_server" ]; then kill "$writer_server" 2>/dev/null || :; wait "$writer_server" 2>/dev/null || :; fi
  if [ -n "$server" ]; then kill "$server" 2>/dev/null || :; wait "$server" 2>/dev/null || :; fi
  if [ -n "$apds_server" ]; then kill "$apds_server" 2>/dev/null || :; wait "$apds_server" 2>/dev/null || :; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

APDS_DATA_DIR="$scratch/apds" APDS_HOST=127.0.0.1 APDS_PORT="$relay_port" \
  node "$cli_root/../serve-node.mjs" >"$scratch/apds-log" 2>&1 &
apds_server=$!
export ANBOT_APDS_ORIGIN="http://127.0.0.1:$relay_port"
for attempt in 1 2 3 4 5; do
  if curl -fsS "$ANBOT_APDS_ORIGIN/records/sync" >/dev/null; then break; fi
  sleep 1
done
curl -fsS "$ANBOT_APDS_ORIGIN/records/sync" >/dev/null

node "$cli" identity --data "$scratch/owner" >"$scratch/owner-key"
node "$cli" identity --data "$scratch/writer" >"$scratch/writer-key"
node "$cli" init --data "$scratch/node" --identity-data "$scratch/owner" \
  --name empty-demo --branch main >"$scratch/created"
node "$cli" writers --data "$scratch/node" --identity-data "$scratch/owner" \
  --allow "$(cat "$scratch/writer-key")" >"$scratch/policy"
node "$cli" serve --data "$scratch/node" --port "$port" >"$scratch/url" &
server=$!
for attempt in 1 2 3 4 5; do
  if test -s "$scratch/url"; then break; fi
  sleep 1
done
url=$(cat "$scratch/url")
node --input-type=module - "$cli_root" "$scratch/owner" "$scratch/writer-key" "$url" >"$scratch/browser-repo" <<'JS'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const [, , root, ownerDir, writerFile, url] = process.argv
const { loadIdentity } = await import(pathToFileURL(root + '/storage.mjs'))
const { createGitRecord } = await import(pathToFileURL(root + '/git-records.mjs'))
const owner = await loadIdentity(ownerDir)
const writer = (await import('node:fs/promises')).readFile
const writerKey = (await writer(writerFile, 'utf8')).trim()
const create = async (fields, path = '/git/records') => {
  const record = await createGitRecord(owner, fields)
  const response = await fetch(new URL(path, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record) })
  if (response.status !== 201) throw Error('Git record submission failed: ' + response.status + ' ' + await response.text())
  assert.equal((await response.json()).id, record.id)
  return record
}
const repo = await create({ anbot: 1, type: 'git-repo', name: 'browser-created', defaultRef: 'refs/heads/main' })
await create({ anbot: 1, type: 'git-writers', repo: { format: 'anproto', id: repo.id },
  ref: 'refs/heads/main', epoch: 1, previousPolicy: null, base: repo.id, writers: [writerKey] })
console.log(JSON.stringify({ repoId: repo.id }))
JS
repo_hash=$(node -e "const id=JSON.parse(require('fs').readFileSync(process.argv[1])).repoId; process.stdout.write(Buffer.from(id,'base64').toString('base64url'))" "$scratch/browser-repo")
owner_origin=${url%%/git/*}
curl -fsS "$owner_origin/api/git/$repo_hash/overview" | node -e '
  const page = JSON.parse(require("node:fs").readFileSync(0))
  const assert = require("node:assert/strict")
  assert.equal(page.repository.name, "browser-created")
  assert.equal(page.revision.empty, true)
  assert.equal(page.revision.ref, "refs/heads/main")
'
# The delegated writer clones the empty repository and pushes with plain Git.
mkdir "$scratch/bin" "$scratch/writer-home"
ln -s "$cli_root/git-remote-anproto.mjs" "$scratch/bin/git-remote-anproto"
writer_git() {
  HOME="$scratch/writer-home" PATH="$scratch/bin:$PATH" GIT_CONFIG_NOSYSTEM=1 \
    ANPROTO_ANNOUNCE_IDENTITY="$scratch/writer" ANBOT_GIT_PEERS="ws://127.0.0.1:$relay_port" git "$@"
}
writer_state="$scratch/writer-home/.local/state/apds-git/$repo_hash"
selected_update() {
  node -pe "JSON.parse(require('fs').readFileSync(process.argv[1])).updateId" "$writer_state/selected.json"
}
writer_git clone -q "anproto://$repo_hash" "$scratch/source"
git -C "$scratch/source" symbolic-ref HEAD refs/heads/main
printf 'genesis delegated write\n' >"$scratch/source/binary.txt"
node -e "require('fs').writeFileSync(process.argv[1], Buffer.from([0, 1, 2, 255]))" "$scratch/source/payload.bin"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Writer -c user.email=writer@example.invalid commit -q -m Genesis
commit=$(git -C "$scratch/source" rev-parse HEAD)
writer_git -C "$scratch/source" push -q origin main
update_id=$(selected_update)
ANBOT_APDS_ORIGIN=${ANBOT_APDS_ORIGIN:?} node --input-type=module - "$ANBOT_APDS_ORIGIN" "$update_id" "$(cat "$scratch/writer-key")" <<'JS'
import assert from 'node:assert/strict'
const [, , origin, id, writer] = process.argv
const response = await fetch(new URL('/records/sync?id=' + encodeURIComponent(id), origin))
assert.equal(response.status, 200)
const { records: [record] } = await response.json()
assert.equal(record.id, id)
assert.equal(record.signature.slice(0, 44), writer, 'first git-update must be signed by the CLI writer')
assert.match(record.content, /type: git-update/)
JS
node "$cli" serve --data "$writer_state" --port "$((port + 1))" >"$scratch/writer-url" &
writer_server=$!
for attempt in 1 2 3 4 5; do
  if test -s "$scratch/writer-url"; then break; fi
  sleep 1
done
writer_url=$(cat "$scratch/writer-url")
test "$(git ls-remote "$writer_url" refs/heads/main | cut -f1)" = "$commit"
writer_origin=${writer_url%%/git/*}
curl -fsS "$writer_origin/api/git/$repo_hash/overview" | node -e '
  const page = JSON.parse(require("node:fs").readFileSync(0))
  const assert = require("node:assert/strict")
  assert.equal(page.repository.name, "browser-created")
  assert.equal(page.repository.owner, process.argv[1])
  assert.equal(page.revision.commit, process.argv[2])
' "$(cat "$scratch/owner-key")" "$commit"
node "$cli" clone --data "$scratch/clone-cache" "--repo=$repo_hash" --peer "$url" "$scratch/clone" >"$scratch/clone-result"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$commit"
cmp "$scratch/source/payload.bin" "$scratch/clone/payload.bin"
git -C "$scratch/clone" fsck --full
node "$cli" clone --data "$scratch/exact-cache" "--repo=$repo_hash" --peer "$url" \
  "--update=$update_id" "$scratch/exact-clone" >"$scratch/exact-result"
test "$(git -C "$scratch/exact-clone" rev-parse HEAD)" = "$commit"
test "$(git -C "$scratch/exact-clone" symbolic-ref -q HEAD || :)" = ""
git -C "$scratch/exact-clone" fsck --full
printf 'second delegated write\n' >>"$scratch/source/binary.txt"
node -e "require('fs').writeFileSync(process.argv[1], Buffer.from([4, 3, 2, 1, 0]))" "$scratch/source/payload.bin"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Writer -c user.email=writer@example.invalid commit -q -m Second
second_commit=$(git -C "$scratch/source" rev-parse HEAD)
writer_git -C "$scratch/source" push -q origin main
second_update_id=$(selected_update)
test "$second_update_id" != "$update_id"
sh "$cli_root/test/owner-conflict.sh" "$cli" "$scratch" "$owner_origin"
# Owner goes offline; a fresh reader recovers the second tip from the writer peer.
kill "$server"
wait "$server" 2>/dev/null || :
server=
node "$cli" clone --data "$scratch/fresh-cache" "--repo=$repo_hash" --peer "$writer_url" \
  "$scratch/fresh-clone" >"$scratch/fresh-result"
test "$(git -C "$scratch/fresh-clone" rev-parse HEAD)" = "$second_commit"
cmp "$scratch/source/payload.bin" "$scratch/fresh-clone/payload.bin"
git -C "$scratch/fresh-clone" fsck --full
kill "$writer_server"
wait "$writer_server" 2>/dev/null || :
writer_server=
printf 'PASS: delegated writer published two commits; fresh reader recovered the second tip with the owner offline.\n'
