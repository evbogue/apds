#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top="$cli_root"
cli="$top/apds.mjs"
scratch=$(mktemp -d)
portA=${ANBOT_TEST_SYNC_PORT_A:-18795}
portB=${ANBOT_TEST_SYNC_PORT_B:-18796}
shimPort=${ANBOT_TEST_SYNC_SHIM_PORT:-18797}
pagPort=${ANBOT_TEST_SYNC_PAG_PORT:-18794}
# Git records and blocks live in APDS now, and each node needs its own
# relay: sharing one lets B read A's blocks straight from the store, so
# the tampered-block shim below would never be exercised.
apds_repo=${ANBOT_TEST_APDS_REPO:-"$top/.."}
apds_port_a=${ANBOT_TEST_SYNC_APDS_PORT_A:-19001}
apds_port_b=${ANBOT_TEST_SYNC_APDS_PORT_B:-19002}
apds_port_pag=${ANBOT_TEST_SYNC_APDS_PORT_PAG:-19003}
serverA=
serverB=
serverPag=
shim=
apdsA=
apdsB=
apdsPag=
cleanup() {
  for pid in "$serverA" "$serverB" "$serverPag" "$shim" "$apdsA" "$apdsB" "$apdsPag"; do
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
    fi
  done
  rm -r "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

env -u APDS_PEER APDS_DATA_DIR="$scratch/apds-a" APDS_PORT="$apds_port_a" node "$apds_repo/serve-node.mjs" >"$scratch/apds-a.log" 2>&1 &
apdsA=$!
env -u APDS_PEER APDS_DATA_DIR="$scratch/apds-b" APDS_PORT="$apds_port_b" node "$apds_repo/serve-node.mjs" >"$scratch/apds-b.log" 2>&1 &
apdsB=$!
env -u APDS_PEER APDS_DATA_DIR="$scratch/apds-pag" APDS_PORT="$apds_port_pag" node "$apds_repo/serve-node.mjs" >"$scratch/apds-pag.log" 2>&1 &
apdsPag=$!
for port in "$apds_port_a" "$apds_port_b" "$apds_port_pag"; do
  for attempt in 1 2 3 4 5; do
    if curl -fsS "http://127.0.0.1:$port/gossip/poll" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  curl -fsS "http://127.0.0.1:$port/gossip/poll" >/dev/null
done

await_file() {
  attempts=0
  until test -s "$1"; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 50 ]; then
      printf 'Timed out waiting for %s\n' "$1" >&2
      return 1
    fi
    sleep 0.1
  done
}

start_shim() {
  mode=$1; shift
  node "$top/test/sync-shim.mjs" --upstream "http://127.0.0.1:$portA" --port "$shimPort" --mode "$mode" "$@" \
    >"$scratch/shim.url" 2>"$scratch/shim.$mode.log" &
  shim=$!
  await_file "$scratch/shim.url"
}

stop_shim() {
  kill "$shim" 2>/dev/null || :
  wait "$shim" 2>/dev/null || :
  shim=
  rm -f "$scratch/shim.url"
}

# Assert node B's /gossip/poll?since=0 response contains the given text.
feed_serves() {
  url=$(cat "$scratch/urlb")
  base=${url%%/git/*}
  node --input-type=module - "$base" "$1" <<'JS'
import assert from 'node:assert/strict'
const response = await fetch(process.argv[2] + '/gossip/poll?since=0')
assert.equal(response.status, 200)
assert.ok((await response.text()).includes(process.argv[3]))
JS
}

# Print the unpadded Base64url path form of a record ID.
apds_record_file() {
  node -p 'Buffer.from(process.argv[1]).toString("hex")' "$1"
}

post_path() {
  node --input-type=module - "$top" "$1" <<'JS'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const { recordPath } = await import(pathToFileURL(join(process.argv[2], 'core.mjs')))
console.log(recordPath(process.argv[3]))
JS
}

git init -q -b main --object-format=sha1 "$scratch/source"
printf 'v1\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v1
head1=$(git -C "$scratch/source" rev-parse HEAD)

ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" identity --data "$scratch/a" >"$scratch/allowlist"
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" serve --data "$scratch/a" --port "$portA" --enable-push >"$scratch/urla" &
serverA=$!
await_file "$scratch/urla"

# (1) Node B syncs from node A with no Git clone, then serves the same commit.
key_b=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" identity --data "$scratch/b")
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" serve --data "$scratch/b" --port "$portB" >"$scratch/urlb" &
serverB=$!
await_file "$scratch/urlb"
git clone -q "$(cat "$scratch/urlb")" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$head1"

# (2) A development commit published on A reaches B through sync.
printf 'v2\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v2
head2=$(git -C "$scratch/source" rev-parse HEAD)
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" push --data "$scratch/a" --source "$scratch/source" --url "$(cat "$scratch/urla")"
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
git -C "$scratch/clone" fetch -q origin
test "$(git -C "$scratch/clone" rev-parse origin/main)" = "$head2"
git -C "$scratch/clone" merge-base --is-ancestor "$head1" "$head2"
curl -fsS "http://127.0.0.1:$portB/gossip/poll?since=0" | grep -F "$head2"

# (2b) A post published on A replicates to B through sync. B stores it in
# APDS, serves it on /gossip/poll?since=0, and a re-pull stores nothing.
postText='Feed replication reaches node B'
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" post --data "$scratch/a" --text "$postText" >/dev/null
syncOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$syncOut" | grep -F '"posts":1' >/dev/null
curl -fsS "http://127.0.0.1:$apds_port_b/records" | grep -F "$postText" >/dev/null
test ! -d "$scratch/b/posts"
feed_serves "$postText"
again=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$again" | grep -F '"stored":0' >/dev/null
printf '%s' "$again" | grep -F '"fetched":0' >/dev/null
printf '%s' "$again" | grep -F '"posts":0' >/dev/null

restart_b() {
  kill "$serverB" 2>/dev/null || :
  wait "$serverB" 2>/dev/null || :
  serverB=
  rm -rf "$scratch/b/cache"
  rm -f "$scratch/urlb"
  ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" serve --data "$scratch/b" --port "$portB" >"$scratch/urlb" &
  serverB=$!
  await_file "$scratch/urlb"
}

# (3a) A corrupt record offered over sync is rejected; the previous
# selection keeps serving after a restart with the cache deleted.
start_shim tamper-record
if ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$shimPort" 2>"$scratch/reject-record.err"; then
  printf 'Sync accepted a corrupt record\n' >&2
  exit 1
fi
grep -F 'tampered record' "$scratch/shim.tamper-record.log"
stop_shim
restart_b
git clone -q "$(cat "$scratch/urlb")" "$scratch/still-old"
test "$(git -C "$scratch/still-old" rev-parse HEAD)" = "$head2"

# (3b) A corrupt block offered over sync is rejected the same way. A third
# publication gives B new blocks to fetch, so the shim is exercised.
printf 'v3\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v3
head3=$(git -C "$scratch/source" rev-parse HEAD)
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
start_shim tamper-block
if ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$shimPort" 2>"$scratch/reject-block.err"; then
  printf 'Sync accepted a corrupt block\n' >&2
  exit 1
fi
grep -F 'tampered block' "$scratch/shim.tamper-block.log"
grep -F 'Corrupt AndFS block' "$scratch/reject-block.err"
stop_shim
restart_b
git clone -q "$(cat "$scratch/urlb")" "$scratch/still-old-2"
test "$(git -C "$scratch/still-old-2" rev-parse HEAD)" = "$head2"

# Retry after failure selects the new tip.
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
git -C "$scratch/clone" fetch -q origin
test "$(git -C "$scratch/clone" rev-parse origin/main)" = "$head3"
git -C "$scratch/clone" merge-base --is-ancestor "$head2" "$head3"
# The post interleaved with the chain sync is still held and served.
curl -fsS "http://127.0.0.1:$apds_port_b/records" | grep -F "$postText" >/dev/null
feed_serves "$postText"

# (3c) A tampered post offered over sync is rejected; the original post
# and the previous selection keep serving after a restart.
start_shim tamper-post
if ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$shimPort" 2>"$scratch/reject-post.err"; then
  printf 'Sync accepted a tampered post\n' >&2
  exit 1
fi
grep -F 'tampered post' "$scratch/shim.tamper-post.log"
stop_shim
restart_b
git clone -q "$(cat "$scratch/urlb")" "$scratch/still-old-3"
test "$(git -C "$scratch/still-old-3" rev-parse HEAD)" = "$head3"
feed_serves "$postText"

post=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" post --data "$scratch/a" --text "Post composed on A" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" post --data "$scratch/b" --reply-to "$post" --text "Reply composed on B" >/dev/null
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" sync --data "$scratch/a" --url "http://127.0.0.1:$portB" >/dev/null
for attempt in 1 2; do
  ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" sync --data "$scratch/a" --url "http://127.0.0.1:$portB" >/dev/null
  ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
done
for port in "$portA" "$portB"; do
  feed=$(curl -fsS "http://127.0.0.1:$port/gossip/poll?since=0" |
    node -pe 'JSON.parse(require("node:fs").readFileSync(0)).messages.filter((_, i) => i % 2).join("\n")')
  test "$(printf '%s' "$feed" | grep -c 'Post composed on A')" -eq 1
  test "$(printf '%s' "$feed" | grep -c 'Reply composed on B')" -eq 1
  test "$(printf '%s' "$feed" | grep -c "$head2")" -eq 1
done
# (4) Head discovery, direct retrieval, and gap repair (SYNC work order §3).
# Build fixtures on A: a chain p1 -> p2 -> p3, a fork from p1, a legacy
# root from a second author, and a profile. The CLI chains posts from the
# head, so the fork, root, and profile are built programmatically.
p1=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" post --data "$scratch/a" --text "Discovery chain one" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
p2=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" post --data "$scratch/a" --text "Discovery chain two" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
p3=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" post --data "$scratch/a" --text "Discovery chain three" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
fixtures=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node --input-type=module - "$top" "$scratch/a" "$p1" "$p3" <<'JS'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const top = process.argv[2]
const root = process.argv[3]
const p1 = process.argv[4]
const p3 = process.argv[5]
const { authorFromPrivateKey, generatePrivateKey } = await import(pathToFileURL(join(top, 'core.mjs')))
const { createPost } = await import(pathToFileURL(join(top, 'social.mjs')))
const { createProfile } = await import(pathToFileURL(join(top, 'profile.mjs')))
const { loadIdentity } = await import(pathToFileURL(join(top, 'storage.mjs')))
const { storePost } = await import(pathToFileURL(join(top, 'social-store.mjs')))
const identity = await loadIdentity(root)
const fork = async text => {
  const record = await createPost(identity, text, undefined, undefined, { previous: p1 })
  await storePost(root, record)
  return record.id
}
const f1 = await fork('Discovery fork one')
const f2 = await fork('Discovery fork two')
const secondKey = await generatePrivateKey()
const second = { author: await authorFromPrivateKey(secondKey), privateKey: secondKey }
const legacy = await createPost(second, 'Legacy root', undefined, undefined, {})
await storePost(root, legacy)
const profile = await createProfile(identity, 'Discovery Tester', null, p3)
await storePost(root, profile)
console.log(JSON.stringify({ f1, f2, legacy: legacy.id, profile: profile.id, authorA: identity.author, authorB: second.author }))
JS
)
f1=$(printf '%s' "$fixtures" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).f1')
f2=$(printf '%s' "$fixtures" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).f2')
legacy=$(printf '%s' "$fixtures" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).legacy')
profile=$(printf '%s' "$fixtures" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).profile')
authorA=$(printf '%s' "$fixtures" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).authorA')
updateId=$(node -pe 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).updateId' "$scratch/b/selected.json")
syncOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$syncOut" | grep -F '"gaps":[]' >/dev/null

# (4a) The heads inventory lists every tip — both fork tips, legacy root,
# profile (the chain tip: it references p3) — ordered by (author, ID),
# with no git records and no referenced posts.
node --input-type=module - "$portA" "$f1" "$f2" "$legacy" "$profile" "$p1" "$p2" "$p3" "$updateId" <<'JS'
import assert from 'node:assert/strict'
const [port, ...rest] = process.argv.slice(2)
const updateId = rest.pop()
const absent = rest.splice(4)
const present = rest
const response = await fetch(`http://127.0.0.1:${port}/gossip/heads`)
assert.equal(response.status, 200)
assert.equal(response.headers.get('access-control-allow-origin'), '*')
const { heads, nextAfter } = await response.json()
assert.equal(nextAfter, null)
for (const id of present) assert.ok(heads.some(entry => entry.id === id), `missing tip ${id}`)
for (const id of [...absent, updateId]) assert.ok(!heads.some(entry => entry.id === id), `non-tip listed ${id}`)
const sorted = [...heads].sort((a, b) =>
  (a.author < b.author ? -1 : a.author > b.author ? 1 : 0) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
assert.deepEqual(heads, sorted)
JS

# (4b) Pagination: 101 independent roots on a scratch node page as 100 + 1.
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_pag" node "$cli" publish --data "$scratch/pag" --source "$scratch/source" --branch main --port "$pagPort" >/dev/null
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_pag" node --input-type=module - "$top" "$scratch/pag" <<'JS'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const top = process.argv[2]
const root = process.argv[3]
const { createPost } = await import(pathToFileURL(join(top, 'social.mjs')))
const { loadIdentity } = await import(pathToFileURL(join(top, 'storage.mjs')))
const { storePost } = await import(pathToFileURL(join(top, 'social-store.mjs')))
const identity = await loadIdentity(root)
for (let i = 0; i < 101; i++) {
  await storePost(root, await createPost(identity, `Paginated root ${i}`, undefined, undefined, {}))
}
JS
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_pag" node "$cli" serve --data "$scratch/pag" --port "$pagPort" >"$scratch/urlpag" &
serverPag=$!
await_file "$scratch/urlpag"
node --input-type=module - "$pagPort" <<'JS'
import assert from 'node:assert/strict'
const port = process.argv[2]
const first = await (await fetch(`http://127.0.0.1:${port}/gossip/heads`)).json()
assert.equal(first.heads.length, 100)
assert.equal(typeof first.nextAfter, 'string')
const second = await (await fetch(`http://127.0.0.1:${port}/gossip/heads?after=${encodeURIComponent(first.nextAfter)}`)).json()
assert.equal(second.heads.length, 1)
assert.equal(second.nextAfter, null)
assert.equal(new Set([...first.heads, ...second.heads].map(entry => entry.id)).size, 101)
JS
test "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$pagPort/gossip/heads?after=!!!")" = 400

# (4c) Direct retrieval by ID: the exact envelope, CORS, and misses for missing or invalid records.
p2path=$(post_path "$p2")
curl -fsS -D "$scratch/post.headers" "http://127.0.0.1:$portA/posts/$p2path" -o "$scratch/post.body"
grep -i -F 'access-control-allow-origin: *' "$scratch/post.headers" >/dev/null
encodedP2=$(node -p 'encodeURIComponent(process.argv[1])' "$p2")
curl -fsS "http://127.0.0.1:$apds_port_a/records/$encodedP2" >"$scratch/p2.apds"
node -e 'const fs = require("node:fs"); require("node:assert/strict").deepEqual(...process.argv.slice(1).map(file => JSON.parse(fs.readFileSync(file))))' "$scratch/post.body" "$scratch/p2.apds"
p2file=$(apds_record_file "$p2")
p3file=$(apds_record_file "$p3")
test "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$portA/posts/$(post_path 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=')")" = 404
test "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$portA/posts/not-a-hash")" = 404
cp "$scratch/apds-b/$p2file" "$scratch/p2.bak"
printf 'corrupt' > "$scratch/apds-b/$p2file"
test "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$portB/posts/$p2path")" = 404
cp "$scratch/apds-b/$p3file" "$scratch/apds-b/$p2file"
test "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$portB/posts/$p2path")" = 404
cp "$scratch/p2.bak" "$scratch/apds-b/$p2file"

# (4d) A gap the poll cannot repair is repaired by direct retrieval: the
# shim drops p2 from the poll, so only /posts/<id> can bring it back.
rm "$scratch/apds-b/$p2file"
start_shim drop-post --drop-id "$p2"
repairOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$shimPort")
printf '%s' "$repairOut" | grep -F '"posts":1' >/dev/null
printf '%s' "$repairOut" | grep -F '"gaps":[]' >/dev/null
test -s "$scratch/apds-b/$p2file"
grep -F "dropped post $p2" "$scratch/shim.drop-post.log" >/dev/null
stop_shim

# (4e) A gap the peer cannot serve stays flagged and retryable, and the
# pull still succeeds without moving the selection.
cp "$scratch/apds-a/$p2file" "$scratch/p2a.bak"
rm "$scratch/apds-a/$p2file"
rm "$scratch/apds-b/$p2file"
gapOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$gapOut" | grep -F "\"id\":\"$p2\"" >/dev/null
printf '%s' "$gapOut" | grep -F '"reason":"missing"' >/dev/null
test ! -e "$scratch/apds-b/$p2file"
test "$(printf '%s' "$gapOut" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).updateId')" = "$updateId"
cp "$scratch/p2a.bak" "$scratch/apds-a/$p2file"
healOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$healOut" | grep -F '"gaps":[]' >/dev/null
test -s "$scratch/apds-b/$p2file"

# (4f) A head whose advertised author does not match the post is a
# wrong-author gap, and the post is not treated as that author's tip.
# The replacement author is a fixed all-zero key no real identity has:
# the first head's real author varies run to run (fresh random
# identities), so replacing it with key_b is a no-op whenever the first
# head already belongs to B.
start_shim tamper-heads --replace-author 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
wrongOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$shimPort")
printf '%s' "$wrongOut" | grep -F '"reason":"wrong-author"' >/dev/null
grep -F 'tampered heads' "$scratch/shim.tamper-heads.log" >/dev/null
stop_shim

# (5) Poll cursor persistence (SYNC work order §4).
originA="http://127.0.0.1:$portA"
originShim="http://127.0.0.1:$shimPort"
cursor_file="$scratch/b/poll-cursors.json"
cursor_for() {
  node -pe 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]] || ""' "$cursor_file" "$1"
}
selection_update() {
  node -pe 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).updateId' "$1/selected.json"
}

# (5a) The pull resumes from the stored cursor. B already holds a cursor
# for A from the earlier direct syncs; through the shim (a different
# origin) the first sync replays and stores its own cursor, and the
# second sync's first poll arrives carrying it.
test -n "$(cursor_for "$originA")"
start_shim passthrough --log-poll
firstShim=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originShim")
printf '%s' "$firstShim" | grep -F '"stored":0' >/dev/null
printf '%s' "$firstShim" | grep -F '"fetched":0' >/dev/null
printf '%s' "$firstShim" | grep -F '"posts":0' >/dev/null
printf '%s' "$firstShim" | grep -F '"cursorReplay":false' >/dev/null
shimCursor=$(cursor_for "$originShim")
test -n "$shimCursor"
stop_shim
start_shim passthrough --log-poll
resumeOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originShim")
printf '%s' "$resumeOut" | grep -F '"stored":0' >/dev/null
printf '%s' "$resumeOut" | grep -F '"fetched":0' >/dev/null
printf '%s' "$resumeOut" | grep -F '"posts":0' >/dev/null
printf '%s' "$resumeOut" | grep -F '"cursorReplay":false' >/dev/null
encodedCursor=$(node -pe 'encodeURIComponent(process.argv[1])' "$shimCursor")
grep -F "poll /gossip/poll?since=$encodedCursor" "$scratch/shim.passthrough.log" >/dev/null
test "$(cursor_for "$originShim")" = "$shimCursor"
stop_shim

# (5b) A corrupt stored cursor falls back to a full re-page once and the
# pull still completes. A malformed file means replay; a well-formed file
# with a cursor the peer rejects (400) replays once and records
# cursorReplay, and the stored cursor is repaired by the successful pull.
printf 'not json' > "$cursor_file"
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" post --data "$scratch/a" --text 'Post after corrupt cursor' >/dev/null
corruptOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originA")
printf '%s' "$corruptOut" | grep -F '"posts":1' >/dev/null
printf '%s' "$corruptOut" | grep -F '"cursorReplay":false' >/dev/null
test -n "$(cursor_for "$originA")"
node --input-type=module - "$cursor_file" "$originA" <<'JS'
import { writeFileSync } from 'node:fs'
const [file, origin] = process.argv.slice(2)
writeFileSync(file, JSON.stringify({ [origin]: '!!!not-a-cursor' }))
JS
bogusOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originA")
printf '%s' "$bogusOut" | grep -F '"cursorReplay":true' >/dev/null
printf '%s' "$bogusOut" | grep -F '"stored":0' >/dev/null
printf '%s' "$bogusOut" | grep -F '"posts":0' >/dev/null
node --input-type=module - "$top" "$cursor_file" "$originA" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const [top, file, origin] = process.argv.slice(2)
const { parseJson, base64Decode } = await import(pathToFileURL(join(top, 'core.mjs')))
const cursor = JSON.parse(readFileSync(file, 'utf8'))[origin]
const decoded = parseJson(base64Decode(cursor, true))
assert.ok(Array.isArray(decoded) && decoded.length === 2)
assert.ok(Number.isSafeInteger(decoded[0]) && typeof decoded[1] === 'string')
JS

# (5c) Empty and post-only incremental pulls carry no Git metadata: the
# selection does not move, no Git records are stored, and the empty pull
# preserves the prior usable cursor.
beforeUpdate=$(selection_update "$scratch/b")
beforeCursor=$(cursor_for "$originA")
emptyOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originA")
printf '%s' "$emptyOut" | grep -F '"stored":0' >/dev/null
printf '%s' "$emptyOut" | grep -F '"fetched":0' >/dev/null
printf '%s' "$emptyOut" | grep -F '"posts":0' >/dev/null
printf '%s' "$emptyOut" | grep -F '"nextSince":null' >/dev/null
test "$(selection_update "$scratch/b")" = "$beforeUpdate"
test "$(cursor_for "$originA")" = "$beforeCursor"
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" post --data "$scratch/a" --text 'Post-only incremental pull' >/dev/null
postOnlyOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originA")
printf '%s' "$postOnlyOut" | grep -F '"stored":0' >/dev/null
printf '%s' "$postOnlyOut" | grep -F '"fetched":0' >/dev/null
printf '%s' "$postOnlyOut" | grep -F '"posts":1' >/dev/null
test "$(selection_update "$scratch/b")" = "$beforeUpdate"
curl -fsS "http://127.0.0.1:$apds_port_b/records" | grep -F 'Post-only incremental pull' >/dev/null

# (5d) A new Git update whose parent and repository record are held
# locally: the incremental page carries only the new update, and B still
# advances to it.
printf 'v4\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v4
head4=$(git -C "$scratch/source" rev-parse HEAD)
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
updateOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originA")
printf '%s' "$updateOut" | grep -F '"stored":1' >/dev/null
test "$(selection_update "$scratch/b")" = "$(selection_update "$scratch/a")"
git -C "$scratch/clone" fetch -q origin
test "$(git -C "$scratch/clone" rev-parse origin/main)" = "$head4"

# (5e) Gap repair resumes from the stored cursor instead of restarting
# the poll: p2 is deleted from B, and the repair sync's first poll still
# carries the shim cursor while direct retrieval brings p2 back. The
# setup sync replays (the (5b) corrupt-file test wiped the shim cursor)
# and repairs p2 through the poll; p2 is deleted again so the observed
# sync must repair it while resuming.
rm "$scratch/apds-b/$p2file"
start_shim passthrough --log-poll
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originShim" >/dev/null
test -s "$scratch/apds-b/$p2file"
rm "$scratch/apds-b/$p2file"
shimCursor2=$(cursor_for "$originShim")
test -n "$shimCursor2"
stop_shim
start_shim passthrough --log-poll
repairOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originShim")
printf '%s' "$repairOut" | grep -F '"posts":1' >/dev/null
printf '%s' "$repairOut" | grep -F '"gaps":[]' >/dev/null
test -s "$scratch/apds-b/$p2file"
encodedShimCursor2=$(node -pe 'encodeURIComponent(process.argv[1])' "$shimCursor2")
grep -F "poll /gossip/poll?since=$encodedShimCursor2" "$scratch/shim.passthrough.log" >/dev/null
stop_shim

# (5f) A backdated arrival after the cursor advances: a root post signed
# an hour ago is invisible to the resumed poll, but head discovery lists
# it as a tip and direct retrieval fetches it.
lateId=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node --input-type=module - "$top" "$scratch/a" <<'JS'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const top = process.argv[2]
const root = process.argv[3]
const { base64Encode, concat, sha256, signBytes, utf8Encode } = await import(pathToFileURL(join(top, 'core.mjs')))
const { loadIdentity } = await import(pathToFileURL(join(top, 'storage.mjs')))
const { storePost } = await import(pathToFileURL(join(top, 'social-store.mjs')))
const { yaml } = await import(new URL('./vendor/apds/yaml.js', pathToFileURL(join(top, 'apds.mjs'))))
const identity = await loadIdentity(root)
const content = await yaml.create({}, 'Backdated late arrival')
const contentHash = base64Encode(await sha256(utf8Encode(content)))
const payload = utf8Encode(String(Date.now() - 3600000) + contentHash)
const proof = await signBytes(identity.privateKey, payload)
const signature = identity.author + base64Encode(concat(proof, payload))
const id = base64Encode(await sha256(utf8Encode(signature)))
await storePost(root, { id, signature, content })
console.log(id)
JS
)
test -n "$lateId"
lateOut=$(ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" sync --data "$scratch/b" --url "$originA")
printf '%s' "$lateOut" | grep -F '"posts":1' >/dev/null
printf '%s' "$lateOut" | grep -F '"gaps":[]' >/dev/null
curl -fsS "http://127.0.0.1:$apds_port_b/records" | grep -F 'Backdated late arrival' >/dev/null
test -s "$scratch/apds-b/$(apds_record_file "$lateId")"

printf 'PASS: peer sync served %s, propagated %s, rejected corrupt data, and retried to %s.\n' "$head1" "$head2" "$head3"
