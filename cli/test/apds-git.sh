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
writer_origin=http://127.0.0.1:$writer_store
peer_origin=http://127.0.0.1:$peer_store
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
wait_http "$writer_origin/gossip/poll"
wait_http "$peer_origin/gossip/poll"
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
grep -q 'must fast-forward' "$scratch/rewrite.log"
git -C "$scratch/source" update-ref refs/heads/main "$expected" "$rewritten"
clone=$(node -p 'require(process.argv[1]).cloneUrl' "$scratch/publication.json")
repo_id=${clone##*/}
repo_id=${repo_id%.git}
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" publish --data "$scratch/another" \
  --source "$scratch/source" --branch main --name another > "$scratch/another.json"
peer_ws="ws://127.0.0.1:$writer_store"
node "$cli" discover --peer "$peer_ws" | node -e '
  const repos = JSON.parse(require("node:fs").readFileSync(0))
  if (repos.length !== 2 || !repos.some(repo => repo.id === process.argv[1])) process.exit(1)
' -- "$repo_id"
GIT_ALLOW_PROTOCOL= ANBOT_APDS_ORIGIN="$peer_origin" node "$seed/cli/apds.mjs" sync --data "$scratch/peer" --peer "$peer_ws" --repo "$repo_id"
kill "$writer_apds_pid"
wait "$writer_apds_pid" 2>/dev/null || :
ANBOT_APDS_ORIGIN="$peer_origin" node "$seed/cli/apds.mjs" serve --data "$scratch/peer" --port "$peer_git" --headless &
pids="$pids $!"
wait_http "http://127.0.0.1:$peer_git/sync/status"
git clone --quiet "http://127.0.0.1:$peer_git/git/${clone##*/}" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$expected"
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
