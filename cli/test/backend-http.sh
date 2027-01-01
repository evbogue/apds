#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

cli="$cli_root/apds.mjs"
top="$cli_root"
scratch=$(mktemp -d)
port=${ANBOT_TEST_WEBUI_PORT:-18790}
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
# Exercise history beyond one 50-entry page without changing the latest file fixtures.
for number in $(seq 1 51); do
  git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m "History fixture $number"
done
printf '<b>bold</b> & "quotes"\n' >"$scratch/source/README.md"
mkdir "$scratch/source/sub"
printf 'nested file\n' >"$scratch/source/sub/file.txt"
printf 'a\000b\000c' >"$scratch/source/binary.bin"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Test <script>alert(1)</script> escaping'
printf 'second version\n' >"$scratch/source/README.md"
git -C "$scratch/source" rm -q sub/file.txt
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Change README and delete nested file'
printf '<b>bold</b> & "quotes"\n' >"$scratch/source/README.md"
mkdir "$scratch/source/sub"
printf 'nested file\n' >"$scratch/source/sub/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Restore files'
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m 'Second commit'
head=$(git -C "$scratch/source" rev-parse HEAD)
parent=$(git -C "$scratch/source" rev-parse HEAD~1)
change=$(git -C "$scratch/source" rev-parse HEAD~2)
root=$(git -C "$scratch/source" rev-parse HEAD~3)
# A merge, a rename with a mode change and a binary change, a symlink, a
# submodule, and tags (annotated and lightweight) for the browsing views.
git -C "$scratch/source" checkout -q -b feature/x
printf 'feature work\n' >"$scratch/source/feature.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Feature work'
feature=$(git -C "$scratch/source" rev-parse HEAD)
git -C "$scratch/source" checkout -q main
printf '#!/bin/sh\necho run\n' >"$scratch/source/run.sh"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Add run script'
runScript=$(git -C "$scratch/source" rev-parse HEAD)
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid merge -q --no-ff feature/x -m 'Merge feature/x'
merge=$(git -C "$scratch/source" rev-parse HEAD)
git -C "$scratch/source" mv sub/file.txt sub/renamed.txt
chmod +x "$scratch/source/run.sh"
printf 'd\000e\000f' >"$scratch/source/binary.bin"
git -C "$scratch/source" add -A
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Rename file, make script executable, change binary'
rename=$(git -C "$scratch/source" rev-parse HEAD)
ln -s README.md "$scratch/source/link.md"
git -C "$scratch/source" add link.md
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Add symlink'
git init -q -b main --object-format=sha1 "$scratch/other"
printf 'submodule file\n' >"$scratch/other/s.txt"
git -C "$scratch/other" add .
git -C "$scratch/other" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Submodule fixture'
git -C "$scratch/source" -c protocol.file.allow=always submodule add -q ../other submod
printf '\n%s\n' '[Directory](sub) [Encoded file](sub/space%20%25.txt#section)' >>"$scratch/source/README.md"
printf 'encoded file\n' >"$scratch/source/sub/space %.txt"
: >"$scratch/source/empty.txt"
head -c 262145 /dev/zero | tr '\000' x >"$scratch/source/truncated.txt"
head -c 4194305 /dev/zero >"$scratch/source/oversized.bin"
git -C "$scratch/source" add README.md sub empty.txt truncated.txt oversized.bin
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m 'Add submodule'
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid tag -a v1.0 -m 'Release 1.0' "$merge"
git -C "$scratch/source" tag light
tip=$(git -C "$scratch/source" rev-parse HEAD)
submodOid=$(git -C "$scratch/source" rev-parse HEAD:submod)

node "$cli" publish --data "$scratch/node" --source "$scratch/source" --branch main --name webui --port "$port" >/dev/null
author=$(node "$cli" identity --data "$scratch/agent")
other=$(node "$cli" identity --data "$scratch/peer")
printf '%s\n%s\n' "$author" "$other" >"$scratch/allowlist"
node "$cli" serve --data "$scratch/node" --port "$port" >"$scratch/url" &
server=$!
for attempt in 1 2 3 4 5; do
  if test -s "$scratch/url"; then break; fi
  sleep 1
done
url=$(cat "$scratch/url")
base=${url%%/git/*}
repo=${url##*/git/}
repo=${repo%.git}

# Put an unrelated object in the disposable cache without publishing it.
# A direct commit request must still respect the signed selection.
git -C "$scratch/other" switch -q --orphan unpublished
git -C "$scratch/other" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m 'Unpublished commit'
unpublished=$(git -C "$scratch/other" rev-parse HEAD)
for bare in "$scratch/node/cache/"*/serve.git; do
  git -C "$bare" fetch -q --no-tags --no-write-fetch-head "$scratch/other" "$unpublished"
  git -C "$bare" cat-file -e "$unpublished^{commit}"
done
node --input-type=module - "$base" "$repo" "$tip" "$change" "$unpublished" <<'JS'
import assert from 'node:assert/strict'
const [, , base, repo, tip, change, unpublished] = process.argv
const api = base + '/api/git/' + repo
const get = async (view, status = 200) => {
  const response = await fetch(api + '/' + view)
  assert.equal(response.status, status, view)
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  return response.json()
}
const overview = await get('overview?rev=main')
assert.deepEqual(overview.repository, { id: repo, name: 'webui' })
assert.deepEqual(overview.revision, { ref: 'refs/heads/main', commit: tip })
assert.equal(overview.path, '')
assert.ok(overview.entries.some(entry => entry.type === 'tree' && entry.name === 'sub'))
assert.deepEqual(overview.readme.links, [
  { href: 'sub', path: 'sub', fragment: '', kind: 'tree' },
  { href: 'sub/space%20%25.txt#section', path: 'sub/space %.txt', fragment: 'section', kind: 'blob' }
])
const tree = await get('tree?' + new URLSearchParams({ rev: tip, path: 'sub' }))
assert.deepEqual(tree.revision, { ref: null, commit: tip })
assert.ok(tree.entries.some(entry => entry.name === 'space %.txt'))
const blob = await get('blob?' + new URLSearchParams({ rev: tip, path: 'sub/space %.txt' }))
assert.equal(blob.file.state, 'text')
assert.equal(blob.file.text, 'encoded file\n')
assert.equal(await (await fetch(base + blob.file.rawUrl)).text(), blob.file.text)
for (const [path, state, size] of [['binary.bin', 'binary', 5], ['empty.txt', 'empty', 0],
  ['truncated.txt', 'truncated', 262145], ['oversized.bin', 'oversized', 4194305]]) {
  const { file } = await get('blob?' + new URLSearchParams({ path }))
  assert.equal(file.state, state)
  assert.equal(file.size, size)
  if (state === 'truncated') assert.equal(file.shownBytes, 262144)
  if (state === 'oversized') assert.equal(file.rawUrl, null)
}
const pinned = await get('overview?rev=' + change)
assert.equal(pinned.readme.text, 'second version\n')
assert.equal(await (await fetch(base + pinned.readme.rawUrl)).text(), pinned.readme.text)
assert.equal((await get('overview?rev=' + unpublished, 404)).error, 'missing')
assert.equal((await get('tree?path=unknown', 404)).error, 'missing')
for (const invalid of ['path=%FF', 'path=..%2F', 'path=%00', 'path=one&path=two', 'rev=main~1']) {
  assert.equal((await get('blob?' + invalid, 400)).error, 'invalid')
}
assert.equal((await get('overview?rev=main~1', 400)).error, 'invalid')
const refs = await get('refs')
assert.deepEqual(refs.branches, [{ name: 'main', ref: 'refs/heads/main', commit: tip }])
assert.equal((await get('overview?rev=refs%2Fheads%2Fmain')).revision.commit, tip)
const history = await get('commits?rev=' + tip)
assert.equal(history.commits[0].hash, tip)
assert.equal(history.commits.length, 50)
assert.equal(history.hasMore, true)
assert.equal((await get('commits?offset=50')).offset, 50)
assert.equal((await get('commits?offset=1000001', 400)).error, 'invalid')
const details = await get('commit?rev=' + change)
assert.match(details.details.message, /Change README/)
assert.ok(details.details.parents.length)
assert.ok(details.files.some(file => file.path === 'README.md'))
const diff = await get('diff?' + new URLSearchParams({ rev: change, path: 'README.md' }))
assert.match(diff.patch.text, /[+]second version/)
const compare = await get('compare?' + new URLSearchParams({ base: change, head: tip }))
assert.equal(compare.base.commit, change)
assert.equal(compare.revision.commit, tip)
assert.ok(compare.commits.length && compare.files.length)
const comparePatch = await get('compare?' + new URLSearchParams({ base: change, head: tip, path: 'sub/space %.txt' }))
assert.match(comparePatch.patch.text, /[+]encoded file/)
assert.equal((await get('compare?base=' + change + '&head=' + unpublished, 404)).error, 'missing')
assert.equal((await get('commit?rev=' + unpublished, 404)).error, 'missing')

JS

node --input-type=module - "$base" "$repo" "$tip" <<'JS'
import assert from 'node:assert/strict'
const [, , base, repo, tip] = process.argv
const git = '/git/' + repo
for (const path of ['/', '/app.js', '/ui-shell.js', '/style.css', '/git', git, git + '/commit/' + tip]) {
  assert.equal((await fetch(base + path, { redirect: 'manual' })).status, 404, path)
}
for (const path of [git + '/raw/README.md?rev=' + tip, git + '/commit/' + tip + '/raw/README.md']) {
  const response = await fetch(base + path)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^text\/plain/)
  assert.equal(response.headers.get('content-security-policy'), 'sandbox')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.match(await response.text(), /<b>bold<\/b>/)
}
assert.equal((await fetch(base + git + '/raw/missing')).status, 404)
assert.equal((await fetch(base + git + '/raw/oversized.bin')).status, 413)
assert.equal((await fetch(base + git + '/raw/README.md?rev=main~1')).status, 400)
JS

# /sync/status exposes the public selection on its own.
node --input-type=module - "$base" "$scratch/node" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const [, , base, dir] = process.argv
const response = await fetch(base + '/sync/status')
assert.equal(response.status, 200)
assert.match(response.headers.get('content-type'), /application\/json/)
const status = await response.json()
const selection = JSON.parse(readFileSync(dir + '/selected.json', 'utf8'))
assert.equal(status.selection.repoId, selection.repoId)
assert.equal(status.selection.ref, selection.ref)
assert.equal(status.selection.updateId, selection.updateId)
assert.deepEqual(Object.keys(status), ['selection'])
JS
node "$cli" identity --data "$scratch/outsider" >/dev/null
node --input-type=module - "${cli%/*}" "$scratch/outsider" "$base/" <<'JS'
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
node --input-type=module - "${cli%/*}" "$scratch/outsider" "$base/" <<'JS'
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

# The gateway is read-only over Git.
test "$(curl -s -o /dev/null -w '%{http_code}' "$url/info/refs?service=git-receive-pack")" = 404
test "$(curl -s -o /dev/null -w '%{http_code}' "$url/anbot-auth")" = 404

post=$(node "$cli" post --data "$scratch/agent" --url "$base" --text 'Hello <script>alert(1)</script>
Second line' |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
node "$cli" post --data "$scratch/peer" --url "$base" --reply-to "$post" --text 'Reply from another author' >/dev/null
node "$cli" post --data "$scratch/agent" --url "$base" --id "$post" >/dev/null
test "$(find "$scratch/node/posts" -type f | wc -l | tr -d ' ')" -eq 2
node "$cli" identity --data "$scratch/outsider" >/dev/null
node "$cli" post --data "$scratch/outsider" --url "$base" --text 'Open signed post' | grep -F '"published"'
node ./test/records-fixture.mjs "$base" | grep -Fq 'Open signed post'

node --input-type=module - "$base" "$scratch/agent/posts/"* <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const [, , base, path] = process.argv
const record = readFileSync(path, 'utf8')
const submit = body => fetch(base + '/posts', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body
})
assert.equal((await submit(record)).status, 200)
assert.equal((await submit(record.replace('Hello', 'Forged'))).status, 400)
assert.equal((await submit(' '.repeat(65536 * 6 + 1025))).status, 413)
const original = JSON.parse(record)
const raw = await fetch(base + '/raw?post=' + encodeURIComponent(original.id))
assert.equal(raw.status, 200)
assert.match(raw.headers.get('content-type'), /^application\/json/)
assert.equal(raw.headers.get('access-control-allow-origin'), '*')
assert.deepEqual(await raw.json(), original)
assert.equal((await fetch(base + '/raw?post=invalid')).status, 404)
JS
if node "$cli" post --data "$scratch/node" --text '   ' >/dev/null 2>&1; then exit 1; fi
if node "$cli" post --data "$scratch/node" --text 'Bad reply' --reply-to 'invalid' >/dev/null 2>&1; then exit 1; fi

for record in "$scratch/node/posts/"*; do
  if sed 's/Reply from another author/Tampered reply/' "$record" >"$scratch/tampered" &&
    ! cmp -s "$record" "$scratch/tampered"; then
    mv "$scratch/tampered" "$record"
  fi
done
node --input-type=module - "$base" <<'JS'
import assert from 'node:assert/strict'
const { readFixtureRecords } = await import('./test/records-fixture.mjs')
const records = await readFixtureRecords(process.argv[2])
assert.ok(records.some(record => record.content.includes('Open signed post')))
assert.ok(messages.every(message => !/Tampered reply|Reply from another author/.test(message)))
JS

git clone -q "$url" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$tip"
printf 'PASS: backend API and signed social feed served %s and Git clone still works.\n' "$tip"

# The ref, revision, and compare helpers run against the source checkout,
# which holds the branches and tags the published bundle does not carry.
node --input-type=module - "$top/repository.mjs" "$scratch/source" "$head" "$feature" "$merge" "$tip" <<'JS'
import assert from 'node:assert/strict'
const repository = await import(process.argv[2])
const { listRefs, resolveRevision, mergeBase, compareCommits, compareFiles, commitExists, treeEntryType } = repository
const [, , , source, head, feature, merge, tip] = process.argv
const refs = listRefs(source)
assert.deepEqual(refs.branches.map(ref => ref.name), ['feature/x', 'main'])
assert.equal(refs.tags.find(tag => tag.name === 'v1.0').kind, 'annotated')
assert.equal(refs.tags.find(tag => tag.name === 'v1.0').subject, 'Release 1.0')
assert.equal(refs.tags.find(tag => tag.name === 'v1.0').commit, merge)
assert.equal(refs.tags.find(tag => tag.name === 'light').kind, 'lightweight')
assert.equal(resolveRevision(source, 'feature/x').kind, 'branch')
assert.equal(resolveRevision(source, 'feature/x').hash, feature)
assert.equal(resolveRevision(source, 'v1.0').kind, 'tag')
assert.equal(resolveRevision(source, tip).kind, 'commit')
assert.equal(resolveRevision(source, 'nope'), null)
assert.throws(() => resolveRevision(source, 'bad..name'), /Invalid revision/)
assert.throws(() => resolveRevision(source, '../x'), /Invalid revision/)
assert.equal(mergeBase(source, feature, head), head)
assert.equal(mergeBase(source, feature, merge), feature)
assert.ok(compareCommits(source, head, tip).total >= 4)
assert.ok(compareFiles(source, head, tip).files.some(file => file.status === 'R'))
assert.equal(commitExists(source, tip), true)
assert.equal(commitExists(source, '0000000000000000000000000000000000000000'), false)
assert.equal(treeEntryType(source, 'HEAD', 'submod'), 'commit')
assert.equal(treeEntryType(source, 'HEAD', 'nope'), null)
console.log('PASS: ref, revision, and compare helpers resolve branches, tags, and commits.')
JS
