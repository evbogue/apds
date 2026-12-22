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
wait_http() {
  for attempt in 1 2 3 4 5; do
    if curl -fsS "$1" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  curl -fsS "$1" >/dev/null
}
git init -q -b main "$scratch/source"
echo 'APDS bundle fixture' > "$scratch/source/fixture.txt"
git -C "$scratch/source" add fixture.txt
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
env -u APDS_PEER APDS_DATA_DIR="$scratch/peer-apds" APDS_PORT="$peer_store" node "$apds/serve-node.mjs" > "$scratch/peer-apds.log" &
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
repo_id=${clone##*/}
repo_id=${repo_id%.git}
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" publish --data "$scratch/another" \
  --source "$scratch/source" --branch main --name another --identity-data "$scratch/writer" > "$scratch/another.json"
peer_ws="ws://127.0.0.1:$writer_store"
node "$cli" discover --peer "$peer_ws" | node -e '
  const repos = JSON.parse(require("node:fs").readFileSync(0))
  if (repos.length !== 2 || !repos.some(repo => repo.id === process.argv[1]) ||
      repos[0].publisher !== repos[1].publisher) process.exit(1)
' -- "$repo_id"
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" sync --data "$scratch/peer" --peer "$peer_ws" "--repo=$repo_id"
peer_key=$(ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" identity --data "$scratch/peer")
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" writers --data "$scratch/writer" --allow "$peer_key"
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" sync --data "$scratch/peer" --peer "$peer_ws" "--repo=$repo_id"
echo 'Contributed by another Git author' >> "$scratch/source/fixture.txt"
git -C "$scratch/source" add fixture.txt
git -C "$scratch/source" -c user.name=Contributor -c user.email=contributor@example.invalid commit -qm second
expected=$(git -C "$scratch/source" rev-parse HEAD)
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" publish --data "$scratch/peer" \
  --source "$scratch/source" --branch main > "$scratch/contribution.json"
test "$(node -p 'require(process.argv[1]).repoId' "$scratch/contribution.json")" = \
  "$(node -p 'require(process.argv[1]).repoId' "$scratch/publication.json")"
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" sync --data "$scratch/writer" \
  --peer "ws://127.0.0.1:$peer_store" "--repo=$repo_id"
test "$(node -p 'require(process.argv[1]).updateId' "$scratch/writer/selected.json")" = \
  "$(node -p 'require(process.argv[1]).updateId' "$scratch/contribution.json")"
# Two writers race from the same update. Keep the served ref until an
# ordinary Git merge names the other signed update.
git -C "$scratch/source" branch owner-tip "$expected"
git -C "$scratch/source" checkout --quiet owner-tip
printf 'owner\n' > "$scratch/source/owner.txt"
git -C "$scratch/source" add owner.txt
git -C "$scratch/source" -c user.name=Owner -c user.email=owner@example.invalid commit -qm owner
git -C "$scratch/source" branch -f main owner-tip
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" publish --data "$scratch/writer" \
  --source "$scratch/source" --branch main > "$scratch/owner-tip.json"
git -C "$scratch/source" checkout --quiet -b contributor-tip "$expected"
printf 'contributor\n' > "$scratch/source/contributor.txt"
git -C "$scratch/source" add contributor.txt
git -C "$scratch/source" -c user.name=Contributor -c user.email=contributor@example.invalid commit -qm contributor
git -C "$scratch/source" branch -f main contributor-tip
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" publish --data "$scratch/peer" \
  --source "$scratch/source" --branch main > "$scratch/contributor-tip.json"
if ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" sync --data "$scratch/writer" \
    --peer "ws://127.0.0.1:$peer_store" "--repo=$repo_id" > "$scratch/error" 2>&1; then
  echo 'Conflicting writers unexpectedly changed selection' >&2
  exit 1
fi
grep -q 'Conflicting writer updates' "$scratch/error"
test "$(node -p 'require(process.argv[1]).updateId' "$scratch/writer/selected.json")" = \
  "$(node -p 'require(process.argv[1]).updateId' "$scratch/owner-tip.json")"
git -C "$scratch/source" checkout --quiet owner-tip
git -C "$scratch/source" -c user.name=Owner -c user.email=owner@example.invalid merge --quiet --no-edit contributor-tip
git -C "$scratch/source" branch -f main owner-tip
expected=$(git -C "$scratch/source" rev-parse HEAD)
other_update=$(node -p 'require(process.argv[1]).updateId' "$scratch/contributor-tip.json")
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" publish --data "$scratch/writer" \
  --source "$scratch/source" --branch main --merge-update "$other_update"
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" sync --data "$scratch/peer" --peer "$peer_ws" "--repo=$repo_id"
if ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" writers --data "$scratch/peer" --owner-only > "$scratch/error" 2>&1; then
  echo 'Independent writer unexpectedly changed the owner policy' >&2
  exit 1
fi
grep -q 'Only the repository owner' "$scratch/error"
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" sync --data "$scratch/stale-writer" --peer "$peer_ws" "--repo=$repo_id"
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" writers --data "$scratch/writer" --owner-only
approved=$(node -p 'require(process.argv[1]).updateId' "$scratch/writer/selected.json")
git -C "$scratch/source" -c user.name=Contributor -c user.email=contributor@example.invalid commit --allow-empty -qm stale
git -C "$scratch/source" branch -f main HEAD
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" publish --data "$scratch/stale-writer" \
  --identity-data "$scratch/peer" --source "$scratch/source" --branch main
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" sync --data "$scratch/writer" \
  --peer "ws://127.0.0.1:$peer_store" "--repo=$repo_id"
test "$(node -p 'require(process.argv[1]).updateId' "$scratch/writer/selected.json")" = "$approved"
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" sync --data "$scratch/peer" --peer "$peer_ws" "--repo=$repo_id"
if ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" publish --data "$scratch/peer" \
    --source "$scratch/source" --branch main > "$scratch/error" 2>&1; then
  echo 'Revoked writer unexpectedly published an update' >&2
  exit 1
fi
grep -q 'not a writer for this ref' "$scratch/error"
ANBOT_APDS_ORIGIN="$writer_origin" node "$cli" serve --data "$scratch/writer" \
  --port "$writer_git" --headless --enable-push &
pids="$pids $!"
wait_http "http://127.0.0.1:$writer_git/sync/status"
if ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" push --data "$scratch/peer" \
    --source "$scratch/source" --branch main --url "$clone" > "$scratch/error" 2>&1; then
  echo 'Revoked writer bypassed policy through the shared writer' >&2
  exit 1
fi
grep -q 'Push access denied' "$scratch/error"
kill "$writer_apds_pid"
wait "$writer_apds_pid" 2>/dev/null || :
ANBOT_APDS_ORIGIN="$peer_origin" node "$cli" serve --data "$scratch/peer" --port "$peer_git" --headless &
pids="$pids $!"
wait_http "http://127.0.0.1:$peer_git/sync/status"
git clone --quiet "http://127.0.0.1:$peer_git/git/${clone##*/}" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$expected"
git -C "$scratch/clone" fsck --full --no-dangling
for state in writer peer; do
  test ! -e "$scratch/$state/records"
  test ! -e "$scratch/$state/blocks"
done
echo 'PASS: WebSocket discovery and replication, APDS-backed clone with writer offline'
