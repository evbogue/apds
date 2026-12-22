#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"
repo=$cli_root
apds=${ANBOT_TEST_APDS_REPO:-"$repo/.."}
scratch=$(mktemp -d)
pids=
cleanup() {
  for pid in $pids; do kill "$pid" 2>/dev/null || :; done
  wait 2>/dev/null || :
  rm -rf "$scratch"
}
trap cleanup EXIT
writer_store=${ANBOT_TEST_WRITER_APDS_PORT:-18991}
peer_store=${ANBOT_TEST_PEER_APDS_PORT:-18992}
writer_git=${ANBOT_TEST_WRITER_GIT_PORT:-18993}
peer_git=${ANBOT_TEST_PEER_GIT_PORT:-18994}
fresh_store=${ANBOT_TEST_FRESH_APDS_PORT:-18997}
writer_origin=http://127.0.0.1:$writer_store
peer_origin=http://127.0.0.1:$peer_store
fresh_origin=http://127.0.0.1:$fresh_store
cli="$repo/apds.mjs"
seed="$scratch/seed"
mkdir "$scratch/seed-source"
sh "$repo/../bootstrap/export-seed.sh" > "$scratch/seed.tar"
tar -xf "$scratch/seed.tar" -C "$scratch/seed-source"
git -C "$scratch/seed-source" init -q -b main
git -C "$scratch/seed-source" add .
git -C "$scratch/seed-source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm seed
git clone -q --no-local "$scratch/seed-source" "$seed"
git -C "$seed" remote remove origin
rm -rf "$scratch/seed-source" "$scratch/seed.tar"
test ! -e "$seed/test"
test ! -e "$seed/index.html"
(cd "$seed" && npm ci --offline --omit=optional --no-audit --no-fund)
wait_http() {
  for attempt in 1 2 3 4 5; do
    if curl -fsS "$1" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  curl -fsS "$1" >/dev/null
}
mkdir "$scratch/source"
git -C "$repo/.." archive HEAD > "$scratch/source.tar"
tar -xf "$scratch/source.tar" -C "$scratch/source"
rm "$scratch/source.tar"
git init -q -b main "$scratch/source"
echo 'APDS bundle fixture' > "$scratch/source/fixture.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm first
expected=$(git -C "$scratch/source" rev-parse HEAD)
if env -u ANBOT_APDS_ORIGIN node "$cli" publish --data "$scratch/no-apds" \
  --source "$scratch/source" --branch main > "$scratch/error" 2>&1; then
  echo 'Publish unexpectedly worked without APDS' >&2
  exit 1
fi
grep -q ANBOT_APDS_ORIGIN "$scratch/error"
test ! -e "$scratch/no-apds/selected.json"
env -u APDS_PEER APDS_DATA_DIR="$scratch/writer-apds" APDS_PORT="$writer_store" node "$apds/serve-node.mjs" > "$scratch/writer-apds.log" &
writer_apds_pid=$!
pids="$writer_apds_pid"
env -u APDS_PEER APDS_DATA_DIR="$scratch/peer-apds" APDS_PORT="$peer_store" node "$seed/serve-node.mjs" > "$scratch/peer-apds.log" &
pids="$pids $!"
wait_http "$writer_origin/records/sync"
wait_http "$peer_origin/records/sync"
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" publish --data "$scratch/writer" \
  --source "$scratch/source" --branch main --port "$writer_git" > "$scratch/publication.json"
tree=$(git -C "$scratch/source" rev-parse 'HEAD^{tree}')
rewritten=$(printf 'unrelated history\n' | git -C "$scratch/source" -c user.name=Fixture \
  -c user.email=fixture@example.invalid commit-tree "$tree")
git -C "$scratch/source" update-ref refs/heads/main "$rewritten" "$expected"
if ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" publish --data "$scratch/writer" \
    --source "$scratch/source" --branch main > "$scratch/rewrite.log" 2>&1; then
  echo 'Non-fast-forward publication unexpectedly succeeded' >&2
  exit 1
fi
grep -Eq 'must fast-forward|Not a valid commit name' "$scratch/rewrite.log"
git -C "$scratch/source" update-ref refs/heads/main "$expected" "$rewritten"
clone=$(node -p 'require(process.argv[1]).cloneUrl' "$scratch/publication.json")
first_update=$(node -p 'require(process.argv[1]).updateId' "$scratch/publication.json")
repo_id=${clone##*/}
repo_id=${repo_id%.git}
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" publish --data "$scratch/another" \
  --source "$scratch/source" --branch main --name another > "$scratch/another.json"
peer_ws="ws://127.0.0.1:$writer_store"
node "$cli" discover --peer "$peer_ws" | node -e '
  const repos = JSON.parse(require("node:fs").readFileSync(0))
  if (repos.length !== 2 || !repos.some(repo => repo.id === process.argv[1])) process.exit(1)
' -- "$repo_id"
shim_port=${ANBOT_TEST_BLOCK_SHIM_PORT:-18996}
node "$repo/test/andfs-transport-shim.mjs" "$writer_origin" "$shim_port" > "$scratch/shim.log" &
pids="$pids $!"
wait_http "http://127.0.0.1:$shim_port/records/sync"
GIT_ALLOW_PROTOCOL= ANBOT_APDS_ORIGIN="$peer_origin" node "$seed/cli/apds.mjs" sync --data "$scratch/peer" \
  --peer "ws://127.0.0.1:$shim_port" "--repo=$repo_id"
grep -qF 'Dropped WebSocket on AndFS block request' "$scratch/shim.log"
ANBOT_APDS_ORIGIN="$peer_origin" node "$seed/cli/apds.mjs" serve --data "$scratch/peer" --port "$peer_git" --headless &
pids="$pids $!"
wait_http "http://127.0.0.1:$peer_git/sync/status"
reader_pid=$!
reader_origin=http://127.0.0.1:$peer_git
endpoint="$reader_origin"
if [ -n "${ANBOT_TEST_APP_REPO:-}" ]; then
  gateway_port=${ANBOT_TEST_GATEWAY_PORT:-18995}
  env -u ANPROTO_GIT_REPOSITORIES -u WORKSPACE_GIT_UPSTREAM \
    DATA_DIR="$scratch/app" APDS_ORIGIN="$peer_origin" PORT="$gateway_port" \
    ANPROTO_GIT_UPSTREAM="$reader_origin" ANPROTO_GIT_REPO="$repo_id" \
    node "$ANBOT_TEST_APP_REPO/serve-app-node.js" &
  pids="$pids $!"
  endpoint=http://127.0.0.1:$gateway_port
fi
git_url="$endpoint/git/$repo_id.git"
commit_url="$endpoint/api/git/$repo_id/commit"
wait_http "$commit_url?rev=$expected"
test "$(git ls-remote "$git_url" refs/heads/main | cut -f1)" = "$expected"
bundle_url="$reader_origin/api/git/$repo_id/bundle"
test "$(curl -sS -o /dev/null -w '%{http_code}' "$bundle_url?rev=$expected")" = 400
unknown_update=$(printf '%043d' 0)
test "$(curl -sS -o /dev/null -w '%{http_code}' "$bundle_url?rev=update:$unknown_update")" = 404
start_fresh() {
  env -u APDS_PEER APDS_DATA_DIR="$scratch/fresh-apds" APDS_PORT="$fresh_store" \
    node "$seed/serve-node.mjs" > "$scratch/fresh-apds.log" &
  fresh_pid=$!
  pids="$pids $fresh_pid"
  wait_http "$fresh_origin/records/sync"
}
start_fresh
ANBOT_APDS_ORIGIN="$fresh_origin" ANBOT_GIT_PEERS="ws://127.0.0.1:$peer_store" \
  node "$seed/cli/apds.mjs" clone "$repo_id" "$scratch/pull-checkout" --data "$scratch/pull-state"
test "$(git -C "$scratch/pull-checkout" rev-parse HEAD)" = "$expected"

ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" serve --data "$scratch/writer" \
  --port "$writer_git" --enable-push > "$scratch/writer.log" &
writer_git_pid=$!
pids="$pids $writer_git_pid"
wait_http "http://127.0.0.1:$writer_git/sync/status"
echo 'Second revision' >> "$scratch/source/fixture.txt"
printf '\000\001\002\377' > "$scratch/source/payload.bin"
git -C "$scratch/source" add fixture.txt payload.bin
git -C "$scratch/source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm second
next=$(git -C "$scratch/source" rev-parse HEAD)
tree=$(git -C "$scratch/source" rev-parse 'HEAD^{tree}')
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" push --data "$scratch/writer" \
  --source "$scratch/source" --branch main --url "$clone"
update=$(node -p 'require(process.argv[1]).updateId' "$scratch/writer/selected.json")
record_url=$(node -p 'encodeURIComponent(process.argv[1])' "$update")
bundle=$(curl -fsS "$writer_origin/records/sync?id=$record_url" | node --input-type=module -e '
  import { readFileSync } from "node:fs"
  import { verifyGitRecord } from "./git-records.mjs"
  import { recordAuthor } from "./core.mjs"
  const { records: [record] } = JSON.parse(readFileSync(0, "utf8"))
  const { body } = await verifyGitRecord(record, recordAuthor(record))
  if (body.commit !== process.argv[1] || body.ref !== "refs/heads/main") process.exit(1)
  console.log(body.bundle.id)
' "$next")
manifest="$scratch/writer-apds/andfs-blocks/$bundle"
mv "$manifest" "$scratch/held-manifest"
if ANBOT_APDS_ORIGIN="$peer_origin" node "$seed/cli/apds.mjs" sync --data "$scratch/peer" \
    --peer "$peer_ws" "--repo=$repo_id" > "$scratch/pending.log" 2>&1; then
  echo 'Sync unexpectedly succeeded without the new manifest' >&2
  exit 1
fi
grep -F "$bundle" "$scratch/pending.log"
curl -fsS "$peer_origin/records/sync?id=$record_url" >/dev/null
test "$(git ls-remote "$git_url" refs/heads/main | cut -f1)" = "$expected"
test "$(curl -sS -o "$scratch/status.json" -w '%{http_code}' "$commit_url?rev=$next")" = 409
test "$(node -p 'require(process.argv[1]).error' "$scratch/status.json")" = pending
printf 'corrupt test manifest\n' > "$manifest"
if ANBOT_APDS_ORIGIN="$fresh_origin" ANBOT_GIT_PEERS="$peer_ws" node "$seed/cli/apds.mjs" clone \
    "$repo_id" "$scratch/fresh-clone" --data "$scratch/fresh-state" > "$scratch/fresh-pending.log" 2>&1; then
  echo 'Fresh clone unexpectedly succeeded with a corrupt manifest' >&2
  exit 1
fi
test ! -e "$scratch/fresh-clone"
grep -F "$bundle" "$scratch/fresh-pending.log"
node -e 'const assert = require("node:assert/strict"); const status = require(process.argv[1]);
  assert.deepEqual(status.lastFailure.missing, { id: process.argv[2], kind: "manifest" });
  assert.equal(status.lastFailure.pendingRevision.selectedUpdateId, null)' "$scratch/fresh-state/sync-status.json" "$bundle"
kill "$fresh_pid"
wait "$fresh_pid" 2>/dev/null || :

mv "$scratch/held-manifest" "$manifest"
ANBOT_APDS_ORIGIN="$peer_origin" node "$seed/cli/apds.mjs" sync --data "$scratch/peer" --peer "$peer_ws" "--repo=$repo_id"
kill "$writer_git_pid" "$writer_apds_pid" "$reader_pid"
wait "$writer_git_pid" "$writer_apds_pid" "$reader_pid" 2>/dev/null || :
start_fresh
ANBOT_APDS_ORIGIN="$fresh_origin" ANBOT_GIT_PEERS="ws://127.0.0.1:$peer_store" \
  node "$seed/cli/apds.mjs" clone "$repo_id" "$scratch/fresh-clone" --data "$scratch/fresh-state"
test "$(git -C "$scratch/fresh-clone" rev-parse HEAD)" = "$next"
cmp "$scratch/source/payload.bin" "$scratch/fresh-clone/payload.bin"
git -C "$scratch/fresh-clone" fsck --full --no-dangling
ANBOT_APDS_ORIGIN="$fresh_origin" ANBOT_GIT_PEERS="ws://127.0.0.1:$peer_store" \
  node "$seed/cli/apds.mjs" clone "$first_update" "$scratch/pinned-clone" --data "$scratch/pinned-state"
test "$(git -C "$scratch/pinned-clone" rev-parse HEAD)" = "$expected"
test -z "$(git -C "$scratch/pinned-clone" symbolic-ref -q HEAD || :)"
(cd "$scratch/pull-checkout"; ANBOT_APDS_ORIGIN="$fresh_origin" ANBOT_GIT_PEERS="ws://127.0.0.1:$peer_store" \
  node "$seed/cli/apds.mjs" pull)
test "$(git -C "$scratch/pull-checkout" rev-parse HEAD)" = "$next"
rm -rf "$scratch/peer/cache"
ANBOT_APDS_ORIGIN="$peer_origin" node "$seed/cli/apds.mjs" serve --data "$scratch/peer" --port "$peer_git" --headless &
pids="$pids $!"
wait_http "$commit_url?rev=$next"
test "$(git ls-remote "$git_url" refs/heads/main | cut -f1)" = "$next"
curl -fsS "$endpoint/git/$repo_id/commit/$next/raw/fixture.txt" > "$scratch/served-fixture"
cmp "$scratch/source/fixture.txt" "$scratch/served-fixture"
printf 'Verified %s refs/heads/main %s -> %s (update %s, manifest %s)\n' "$repo_id" "$expected" "$next" "$update" "$bundle"
git clone --quiet "$git_url" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$next"
test "$(git -C "$scratch/clone" rev-parse 'HEAD^{tree}')" = "$tree"
cmp "$scratch/source/fixture.txt" "$scratch/clone/fixture.txt"
git -C "$scratch/clone" fsck --full --no-dangling
(cd "$scratch/clone" && npm ci --offline --omit=optional --no-audit --no-fund &&
  node --check serve-node.mjs && node cli/apds.mjs --help >/dev/null)
for state in writer peer; do
  test ! -e "$scratch/$state/records"
  test ! -e "$scratch/$state/blocks"
done
echo 'PASS: Isolated seed, WebSocket discovery and replication, APDS-backed clone with writer offline'
