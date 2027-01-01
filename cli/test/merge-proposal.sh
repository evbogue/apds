#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
tmp=$(mktemp -d)
cli="$root/cli/apds.mjs"
a=${ANBOT_TEST_MERGE_A_PORT:-19006}
b=${ANBOT_TEST_MERGE_B_PORT:-19007}
c=${ANBOT_TEST_MERGE_C_PORT:-19008}
gateway=${ANBOT_TEST_MERGE_GATEWAY_PORT:-19009}
pids=
cleanup() {
  if [ -n "$pids" ]; then kill $pids 2>/dev/null || :; wait $pids 2>/dev/null || :; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
relay() {
  APDS_DATA_DIR="$tmp/relay-$1" APDS_HOST=127.0.0.1 APDS_PORT="$1" \
    node "$root/serve-node.mjs" >"$tmp/log-$1" 2>&1 &
  relay_pid=$!
  pids="$pids $relay_pid"
  for try in 1 2 3 4 5; do
    if curl -fsS "http://127.0.0.1:$1/records/sync" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  cat "$tmp/log-$1" >&2
  return 1
}
field() { node -pe "JSON.parse(require('node:fs').readFileSync(process.argv[1]))[process.argv[2]]" "$1" "$2"; }
commit() { git -C "$1" add . && git -C "$1" -c user.name=Test -c user.email=fixture@example.invalid commit -qm "$2"; }
relay "$a"
a_pid=$relay_pid
relay "$b"
relay "$c"
export ANBOT_APDS_ORIGIN="http://127.0.0.1:$a"
node "$cli" identity --data "$tmp/outsider" >/dev/null
node "$cli" identity --data "$tmp/owner" >/dev/null
node "$cli" identity --data "$tmp/fork-owner" >"$tmp/fork-key"
git init -qb main --object-format=sha1 "$tmp/source"
printf 'base\n' >"$tmp/source/document.txt"
commit "$tmp/source" base
node "$cli" publish --data "$tmp/upstream" --identity-data "$tmp/owner" --source "$tmp/source" --branch main >"$tmp/base"
base=$(field "$tmp/base" commit)
id=$(field "$tmp/base" repoId)
repo=$(node -pe 'Buffer.from(process.argv[1], "base64").toString("base64url")' "$id")
node "$cli" writers --data "$tmp/upstream" --identity-data "$tmp/owner" \
  --allow "$(cat "$tmp/fork-key")" >/dev/null
node "$cli" serve --data "$tmp/upstream" --identity-data "$tmp/owner" --port "$gateway" >"$tmp/url" &
gateway_pid=$!
pids="$pids $gateway_pid"
for try in 1 2 3 4 5; do if [ -s "$tmp/url" ]; then break; fi; sleep 1; done
url=$(cat "$tmp/url")
origin=${url%%/git/*}

# Submit the exact fork/proposal fields used by the browser with a separate identity.
node --input-type=module - "$root" "$tmp" "$origin" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [root, dir, origin] = process.argv.slice(2)
const { loadIdentity } = await import(pathToFileURL(root + '/cli/storage.mjs'))
const { createGitRecord } = await import(pathToFileURL(root + '/cli/git-records.mjs'))
const base = JSON.parse(readFileSync(dir + '/base', 'utf8'))
const fork = await createGitRecord(await loadIdentity(dir + '/fork-owner'), {
  anbot: 1, type: 'git-repo', name: 'separate fork', defaultRef: 'refs/heads/main',
  forkOf: { format: 'anproto', id: base.repoId, update: base.updateId, commit: base.commit }
})
const response = await fetch(origin + '/git/records', {
  method: 'POST', body: JSON.stringify(fork)
})
assert.equal(response.status, 201)
assert.equal((await response.json()).id, fork.id)
writeFileSync(dir + '/fork-repo', Buffer.from(fork.id, 'base64').toString('base64url'))
JS
fork=$(cat "$tmp/fork-repo")
node "$cli" sync --data "$tmp/fork" "--repo=$fork" --peer "ws://127.0.0.1:$a" >"$tmp/sync-fork"
git clone -q --no-hardlinks "$tmp/source" "$tmp/fork-source"
node -e "require('node:fs').writeFileSync(process.argv[1], require('node:crypto').randomBytes(750000))" "$tmp/fork-source/payload.bin"
commit "$tmp/fork-source" fork-change
node "$cli" publish --data "$tmp/fork" --identity-data "$tmp/fork-owner" \
  --source "$tmp/fork-source" --branch main >/dev/null
# A second fork push is incremental, while its acceptance needs a full bundle.
printf 'follow-up\n' >>"$tmp/fork-source/document.txt"
commit "$tmp/fork-source" follow-up
node "$cli" publish --data "$tmp/fork" --identity-data "$tmp/fork-owner" \
  --source "$tmp/fork-source" --branch main >"$tmp/fork-head"
tip=$(field "$tmp/fork-head" commit)
node --input-type=module - "$root" "$tmp" "$origin" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [root, dir, origin] = process.argv.slice(2)
const { loadIdentity } = await import(pathToFileURL(root + '/cli/storage.mjs'))
const { createGitRecord } = await import(pathToFileURL(root + '/cli/git-records.mjs'))
const pin = file => {
  const { repoId, updateId, commit } = JSON.parse(readFileSync(dir + '/' + file, 'utf8'))
  return { format: 'anproto', id: repoId, update: updateId, commit }
}
const identity = await loadIdentity(dir + '/fork-owner')
const proposal = await createGitRecord(identity, {
  anbot: 1, type: 'git-merge-proposal', upstream: pin('base'), fork: pin('fork-head'), ref: 'refs/heads/main'
})
const response = await fetch(origin + '/git/records', { method: 'POST', body: JSON.stringify(proposal) })
assert.equal(response.status, 201)
assert.equal((await response.json()).id, proposal.id)
writeFileSync(dir + '/proposal', proposal.id)
JS
proposal=$(cat "$tmp/proposal")
test "$(git ls-remote "$url" refs/heads/main | cut -f1)" = "$base"
# Prepare the owner's candidate from the exact proposed commit.
git -C "$tmp/source" fetch -q "$tmp/fork-source" main
git -C "$tmp/source" merge --ff-only FETCH_HEAD >/dev/null
if node "$cli" publish --data "$tmp/upstream" --identity-data "$tmp/outsider" \
  --source "$tmp/source" --branch main "--accept-proposal=$proposal" >"$tmp/not-owner" 2>&1; then
  echo 'An unauthorized identity accepted a proposal' >&2; exit 1
fi
grep -q 'not a writer' "$tmp/not-owner"
test "$(git ls-remote "$url" refs/heads/main | cut -f1)" = "$base"
if [ "${ANBOT_TEST_BROWSER_ACCEPTANCE:-0}" = 1 ]; then
  node --input-type=module - "$root" "$tmp" "$origin" "$repo" "$proposal" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [root, dir, origin, repo, proposal] = process.argv.slice(2)
const { loadIdentity } = await import(pathToFileURL(root + '/cli/storage.mjs'))
const { createGitRecord } = await import(pathToFileURL(root + '/cli/git-records.mjs'))
const gateway = origin + '/api/git/' + repo + '/accept-proposal'
const get = () => fetch(gateway + '?proposal=' + encodeURIComponent(proposal))
const owner = await loadIdentity(dir + '/owner')
const fork = await loadIdentity(dir + '/fork-owner')
const preview = await get()
assert.equal(preview.status, 200, await preview.clone().text())
const { owner: signer, fields } = await preview.json()
assert.equal(signer, owner.author)
const pin = JSON.parse(readFileSync(dir + '/fork-head', 'utf8'))
assert.equal(fields.commit, pin.commit)
assert.equal(fields.proposal, proposal)
assert.equal(fields.bundle.format, 'andfs-v1')
const post = record => fetch(gateway, { method: 'POST', body: JSON.stringify(record) })
assert.equal((await post(await createGitRecord(await loadIdentity(dir + '/outsider'), fields))).status, 400)
// When a built App is supplied, the browser performs this write instead.
if (!process.env.ANBOT_TEST_APP_CHECKOUT) {
  const record = await createGitRecord(fork, fields)
  const accepted = await post(record)
  assert.equal(accepted.status, 201, await accepted.clone().text())
  assert.equal((await accepted.json()).id, record.id)
  assert.equal((await post(record)).status, 201) // exact retry
  const stale = await get()
  assert.equal(stale.status, 400)
  writeFileSync(dir + '/accepted', JSON.stringify({ commit: fields.commit }))
}
JS
  if [ -n "${ANBOT_TEST_APP_CHECKOUT:-}" ]; then
    node "$root/cli/test/browser-acceptance.mjs" "$ANBOT_TEST_APP_CHECKOUT" "$tmp" "$origin" "$repo" "$proposal" "$ANBOT_APDS_ORIGIN"
  fi
else
node "$cli" publish --data "$tmp/upstream" --identity-data "$tmp/fork-owner" \
  --source "$tmp/source" --branch main "--accept-proposal=$proposal" >"$tmp/accepted"
fi
test "$(field "$tmp/accepted" commit)" = "$tip"
if node "$cli" publish --data "$tmp/upstream" --identity-data "$tmp/owner" \
  --source "$tmp/source" --branch main "--accept-proposal=$proposal" >"$tmp/stale" 2>&1; then
  echo 'A stale proposal was accepted again' >&2; exit 1
fi
grep -q 'Merge proposal does not match' "$tmp/stale"
test "$(git ls-remote "$url" refs/heads/main | cut -f1)" = "$tip"

ANBOT_APDS_ORIGIN="http://127.0.0.1:$b" node "$cli" clone "$repo" \
  --data "$tmp/reader-b" --peer "ws://127.0.0.1:$a" "$tmp/checkout-b" >/dev/null
test "$(git -C "$tmp/checkout-b" rev-parse HEAD)" = "$tip"
kill "$a_pid" "$gateway_pid"
wait "$a_pid" "$gateway_pid" 2>/dev/null || :
ANBOT_APDS_ORIGIN="http://127.0.0.1:$c" node "$cli" clone "$repo" \
  --data "$tmp/reader-c" --peer "ws://127.0.0.1:$b" "$tmp/checkout-c" >/dev/null
test "$(git -C "$tmp/checkout-c" rev-parse HEAD)" = "$tip"
cmp "$tmp/source/payload.bin" "$tmp/checkout-c/payload.bin"
git -C "$tmp/checkout-c" fsck --full
if [ "${ANBOT_TEST_BROWSER_ACCEPTANCE:-0}" = 1 ] && [ -n "${ANBOT_TEST_APP_CHECKOUT:-}" ]; then
  ANBOT_APDS_ORIGIN="http://127.0.0.1:$b" node "$cli" serve --data "$tmp/reader-b" --identity-data "$tmp/outsider" --port "$gateway" >"$tmp/reader-url" &
  pids="$pids $!"
  for try in 1 2 3 4 5; do if [ -s "$tmp/reader-url" ]; then break; fi; sleep 1; done
  node "$root/cli/test/browser-resume.mjs" "$ANBOT_TEST_APP_CHECKOUT" "$tmp" "$origin" "$repo" "$b" "$c"
fi
echo 'PASS: pinned fork proposal, authorized writer acceptance, stale proposal rejection and third-peer exact binary recovery'
