#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

cli="$cli_root/apds.mjs"
scratch=$(mktemp -d)
port=${ANBOT_TEST_PUSH_PORT:-18789}
server=
cleanup() {
  if [ -n "$server" ]; then
    kill "$server" 2>/dev/null || :
    wait "$server" 2>/dev/null || :
  fi
  rm -r "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

git init -q -b main --object-format=sha1 "$scratch/source"
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m Initial
node "$cli" publish --data "$scratch/node" --source "$scratch/source" --branch main --port "$port"
node "$cli" identity --data "$scratch/agent" >"$scratch/allowlist"
node "$cli" serve --data "$scratch/node" --port "$port" --enable-push >"$scratch/url" &
server=$!
for attempt in 1 2 3 4 5; do
  if test -s "$scratch/url"; then break; fi
  sleep 1
done
url=$(cat "$scratch/url")
repo=${url##*/git/}
repo=${repo%.git}
git clone "$url" "$scratch/working"
old=$(git -C "$scratch/working" rev-parse HEAD)
git -C "$scratch/working" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m Update
new=$(git -C "$scratch/working" rev-parse HEAD)
if git -C "$scratch/working" push origin main; then exit 1; fi
node --input-type=module - "$url" "$(cat "$scratch/allowlist")" <<'JS'
import assert from 'node:assert/strict'
const [, , url, author] = process.argv
const endpoint = url + '/anbot-auth'
const challenge = await fetch(endpoint, { headers: { 'X-ANBot-Author': author } })
assert.equal(challenge.status, 200)
const { nonce } = await challenge.json()
const forged = await fetch(endpoint, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ author, nonce, proof: Buffer.alloc(64).toString('base64') })
})
assert.equal(forged.status, 403)
JS
test "$(git ls-remote "$url" HEAD | cut -f1)" = "$old"
node --input-type=module - "${cli%/*}" "$scratch/agent" "$url" <<'JS'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const [, , root, data, url] = process.argv
const { createContentRecord } = await import(pathToFileURL(root + '/core.mjs'))
const { loadIdentity } = await import(pathToFileURL(root + '/storage.mjs'))
const legacy = await createContentRecord(await loadIdentity(data), JSON.stringify({ anbot: 1, type: 'post', text: 'Legacy JSON' }))
const response = await fetch(new URL('/posts', url), {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(legacy)
})
assert.equal(response.status, 400)
JS
node --input-type=module - "${cli%/*}" "$scratch/agent" "$url" <<'JS'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const [, , root, data, url] = process.argv
const { createPost } = await import(pathToFileURL(root + '/social.mjs'))
const { loadIdentity } = await import(pathToFileURL(root + '/storage.mjs'))
const { hashString } = await import(pathToFileURL(root + '/wiredove-sync.mjs'))
const { yaml } = await import(pathToFileURL(root + '/vendor/apds/yaml.js'))
const identity = await loadIdentity(data)
const submit = record => fetch(new URL('/posts', url), {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record)
})
// A submission carrying previous verifies and keeps the link.
const first = await createPost(identity, 'Chain root', undefined, undefined, {})
assert.equal((await submit(first)).status, 201)
const second = await createPost(identity, 'Chain child', undefined, undefined, { previous: first.id })
assert.equal((await submit(second)).status, 201)
const served = await (await fetch(new URL('/raw?post=' + encodeURIComponent(second.id), url))).json()
assert.equal((await yaml.parse(served.content)).previous, first.id)
// A malformed previous is a 400.
const malformed = await createPost(identity, 'Bad link', undefined, undefined, { previous: 'not-a-hash' })
assert.equal((await submit(malformed)).status, 400)
// A submission whose previous post is not held is accepted, not rejected.
const unheld = await createPost(identity, 'Orphan link', undefined, undefined, { previous: await hashString('never-held') })
assert.equal((await submit(unheld)).status, 201)
JS
git -C "$scratch/working" branch other
if node "$cli" push --data "$scratch/agent" --source "$scratch/working" --url "$url" --branch other; then exit 1; fi
node ./test/records-fixture.mjs "http://127.0.0.1:$port" | node -e '
  const records = JSON.parse(require("node:fs").readFileSync(0))
  const messages = records.filter(record => !/^type: git-(?!repo$)/m.test(record.content)).map(record => record.content)
  const assert = require("node:assert/strict")
  // The public feed contains the git-repo record plus
  // the three accepted chain-link test posts above.
  assert.equal(messages.length, 4)
  assert.ok(messages.some(message => /^type: git-repo$/m.test(message)))
'
announcement=$(node "$cli" push --data "$scratch/agent" --source "$scratch/working" --url "$url" | tail -1 | node -pe '
  const result = JSON.parse(require("node:fs").readFileSync(0))
  if (result.status !== "published") process.exit(1)
  result.id
')
test "$(git ls-remote "$url" HEAD | cut -f1)" = "$new"
node "$cli" push --data "$scratch/agent" --source "$scratch/working" --url "$url"
node ./test/records-fixture.mjs "http://127.0.0.1:$port" | grep -Fq 'git-push-receipt'
curl -fsSG "http://127.0.0.1:$port/raw" --data-urlencode "post=$announcement" | node -e '
  const record = JSON.parse(require("node:fs").readFileSync(0))
  if (!record.content.startsWith("---\n") || !record.content.includes(process.argv[1]) ||
    record.signature.slice(0, 44) !== process.argv[2]) process.exit(1)
' "$new" "$(cat "$scratch/allowlist")"
node ./test/records-fixture.mjs "http://127.0.0.1:$port" | node -e '
  const messages = JSON.parse(require("node:fs").readFileSync(0)).flatMap(record => [record.signature, record.content])
  const announcements = messages.filter((message, index) => index % 2 && message.includes("Pushed ["))
  require("node:assert/strict").equal(announcements.length, 1)
  require("node:assert/strict").ok(announcements[0].includes("/commit?rev=" + process.argv[1] + ")"))
  require("node:assert/strict").match(announcements[0], /\(#workspace\/git\/[A-Za-z0-9_-]{43}\/commit\?rev=/)
  require("node:assert/strict").doesNotMatch(announcements[0], /https?:\/\//)
' "$new"
git clone "$url" "$scratch/updated"
test "$(git -C "$scratch/updated" rev-parse HEAD)" = "$new"
kill "$server"
wait "$server" 2>/dev/null || :
server=
mv "$scratch/node/cache" "$scratch/old-cache"
node "$cli" serve --data "$scratch/node" --port "$port" >"$scratch/restarted" &
server=$!
for attempt in 1 2 3 4 5; do
  if test -s "$scratch/restarted"; then break; fi
  sleep 1
done
test "$(git ls-remote "$url" HEAD | cut -f1)" = "$new"
node ./test/records-fixture.mjs "http://127.0.0.1:$port" | grep -Fq "$new"
printf 'PASS: authenticated push published %s and survived cache deletion.\n' "$new"
