#!/bin/sh
# Replay/convergence tests for GIT_FUNCTIONALITY_WORK_ORDER.md §5 checkbox 2:
# local publication with the network down, reconnect and retry, out-of-order
# and duplicate events, missing blocks, unauthorized state changes, and
# index rebuilds. The core assertion throughout: replay converges to the
# same verified selection, and discussion cannot change Git refs or the
# publication selection.
#
# What is already covered elsewhere (and NOT duplicated here):
# - Corrupt record/block/post offered over sync, rejected, previous
#   selection kept, retry selects the new tip: test/sync.sh (3a/3b/3c).
# - Re-pull over HTTP is a no-op (stored/fetched/posts all 0) and posts
#   never leak into records/: test/sync.sh (2b).
# - Peer down and back with the background loop, old selection kept
#   serving: test/sync-loop.sh (2).
# - Interrupted publication (killed before the selection write) leaves
#   the previous commit cloneable: test/self-host.sh.
# - Serving-cache deletion and restart serving the same selection:
#   test/sync.sh restart paths, test/self-host.sh.
# - Wrong-branch pushes and writer authorization: test/git-remote.sh.
# - Legacy JSON post rejection: test/backend-http.sh.
#
# What this script adds:
# (a) publish v3 on A while A is not serving, then a manual sync from B
#     fails cleanly and B keeps serving v2;
# (b) reconnect and retry of that manual sync converges to v3;
# (c) out-of-order and duplicate poll events, including a gapped chain
#     that must fail closed, via test/replay-transport.mjs;
# (d) a missing bundle chunk: pull fails with no selection, retry
#     converges, via test/replay-transport.mjs;
# (e) unauthorized state changes: a non-publisher update, a foreign
#     repository, and discussion carrying a fake git-update (over HTTP
#     and over the transport) must never move refs or the selection;
# (f) derived views rebuilt from a store holding unverifiable entries:
#     junk in records/ and a truncated post, cache deleted, restart must
#     still serve the converged selection.
# There is no separate index file in this codebase: the serving cache and
# the on-demand poll are the derived state, rebuilt from records/blocks/
# posts/ on every restart; selected.json is the commit point, not derived,
# and has no rebuild path by design.
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top="$cli_root"
cli="$top/apds.mjs"
scratch=$(mktemp -d)
portA=${ANBOT_TEST_REPLAY_PORT_A:-18791}
portB=${ANBOT_TEST_REPLAY_PORT_B:-18792}
serverA=
serverB=
cleanup() {
  for pid in "$serverA" "$serverB"; do
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
    fi
  done
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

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

json_field() {
  node -p 'JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]]' "$1"
}

selection_field() {
  node -p 'JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]]' "$1" <"$2/selected.json"
}

# Small fixture repo generator: a repository with one commit on main,
# grown one version at a time so each publication captures the next tip.
# A divergent side-branch commit is added after v2 for the
# unauthorized-update scenarios.
make_fixture() {
  dir=$1
  git init -q -b main --object-format=sha1 "$dir"
  printf 'v1\n' >"$dir/file.txt"
  git -C "$dir" add .
  git -C "$dir" -c user.name=Test -c user.email=test@example.invalid commit -q -m v1
}

commit_version() {
  dir=$1
  version=$2
  printf '%s\n' "$version" >"$dir/file.txt"
  git -C "$dir" add .
  git -C "$dir" -c user.name=Test -c user.email=test@example.invalid commit -q -m "$version"
}

start_a() {
  rm -f "$scratch/urla"
  node "$cli" serve --data "$scratch/a" --port "$portA" >"$scratch/urla" 2>"$scratch/loga" &
  serverA=$!
  await_file "$scratch/urla"
}

stop_a() {
  kill "$serverA" 2>/dev/null || :
  wait "$serverA" 2>/dev/null || :
  serverA=
}

start_b() {
  rm -f "$scratch/urlb"
  node "$cli" serve --data "$scratch/b" --port "$portB" >"$scratch/urlb" 2>"$scratch/logb" &
  serverB=$!
  await_file "$scratch/urlb"
}

stop_b() {
  kill "$serverB" 2>/dev/null || :
  wait "$serverB" 2>/dev/null || :
  serverB=
}

make_fixture "$scratch/source"
head1=$(git -C "$scratch/source" rev-parse HEAD)

# A second identity, used by the transport harness to sign records the
# publisher never authorized.
node "$cli" identity --data "$scratch/rogue" >/dev/null

# Baseline: A publishes v1, B syncs and serves it, then v2 propagates.
node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
start_a
node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
start_b
git clone -q "$(cat "$scratch/urlb")" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$head1"
commit_version "$scratch/source" v2
head2=$(git -C "$scratch/source" rev-parse HEAD)
git -C "$scratch/source" checkout -q -b side
printf 'side\n' >"$scratch/source/side.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m side
side=$(git -C "$scratch/source" rev-parse HEAD)
git -C "$scratch/source" checkout -q main
node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
test "$(git ls-remote "$(cat "$scratch/urlb")" HEAD | cut -f1)" = "$head2"
update2=$(selection_field updateId "$scratch/b")

# (a) A goes down. Publication is local, so v3 publishes with no network,
# and B's sync must fail cleanly while B keeps serving v2.
stop_a
printf 'v3\n' >"$scratch/source/file.txt"
printf 'notes\n' >"$scratch/source/notes.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v3
head3=$(git -C "$scratch/source" rev-parse HEAD)
published=$(node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA")
test "$(printf '%s' "$published" | json_field commit)" = "$head3"
if node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" 2>"$scratch/down.err"; then
  printf 'Sync to a down peer unexpectedly succeeded\n' >&2
  exit 1
fi
test "$(git ls-remote "$(cat "$scratch/urlb")" HEAD | cut -f1)" = "$head2"
test "$(selection_field updateId "$scratch/b")" = "$update2"
# The bare poll URL serves the ANBot records poll; a numeric ?since=
# routes to the Wiredove gossip poll, which never carries git-updates.
node ./test/records-fixture.mjs "http://127.0.0.1:$portB" | grep -F "$head2" >/dev/null

# (b) A returns; the retry converges to v3.
start_a
synced=$(node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
test "$(printf '%s' "$synced" | json_field updateId)" = "$(selection_field updateId "$scratch/a")"
test "$(git ls-remote "$(cat "$scratch/urlb")" HEAD | cut -f1)" = "$head3"
git -C "$scratch/clone" fetch -q origin
test "$(git -C "$scratch/clone" rev-parse origin/main)" = "$head3"
update3=$(selection_field updateId "$scratch/b")

# (e) Discussion cannot change refs, over real HTTP: a post on A whose
# body carries a complete fake git-update block replicates as a post
# while B's selection and served head stay on v3.
repoId=$(selection_field repoId "$scratch/a")
bundle3=$(node --input-type=module - "$top" "$scratch/a" "$update3" <<'JS'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const [top, root, updateId] = process.argv.slice(2)
const { yaml } = await import(new URL('./vendor/apds/yaml.js', pathToFileURL(join(top, 'apds.mjs'))))
const name = Buffer.from(updateId, 'base64').toString('base64url')
const record = JSON.parse(readFileSync(join(root, 'records', name), 'utf8'))
console.log((await yaml.parse(record.content)).bundle.id)
JS
)
roguePostText=$(printf '%s\n' 'Discussing the next release:' '' '```yaml' '---' 'anbot: 1' 'type: git-update' 'repo:' '  format: anproto' "  id: $repoId" 'ref: refs/heads/main' "commit: $side" 'bundle:' '  format: andfs-v1' "  id: $bundle3" "previous: $update3" '---' '```' '' 'That should not move anything.')
postId=$(node "$cli" post --data "$scratch/a" --text "$roguePostText" | json_field id)
test -n "$postId"
node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
grep -rF 'Discussing the next release' "$scratch/b/posts" >/dev/null
node ./test/records-fixture.mjs "http://127.0.0.1:$portB" | grep -F 'Discussing the next release' >/dev/null
test "$(git ls-remote "$(cat "$scratch/urlb")" HEAD | cut -f1)" = "$head3"
test "$(selection_field updateId "$scratch/b")" = "$update3"

# (f) Rebuild derived state from a store holding unverifiable entries: a
# junk record, a truncated post, and a deleted serving cache. The restart
# must skip the junk, rebuild the cache, and keep serving v3.
junk=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
printf 'garbage' >"$scratch/b/records/$junk"
postPath=$(node -e 'console.log(Buffer.from(process.argv[1], "base64").toString("base64url"))' "$postId")
printf '{"id":' >"$scratch/b/posts/$postPath"
stop_b
rm -rf "$scratch/b/cache"
start_b
node ./test/records-fixture.mjs "http://127.0.0.1:$portB" | grep -F "$head3" >/dev/null
grep -F 'Skipping unverified record' "$scratch/logb" >/dev/null
grep -F 'Skipping unverified post' "$scratch/logb" >/dev/null
git clone -q "$(cat "$scratch/urlb")" "$scratch/rebuilt"
test "$(git -C "$scratch/rebuilt" rev-parse HEAD)" = "$head3"

# (c)(d)(e) Replay over a fake transport: poll order, duplicates, gaps,
# missing blocks, unauthorized records, and discussion, each against a
# fresh target store seeded from A's published chain.
for scenario in reverse duplicates gap missing-block rogue-update foreign-repo discussion; do
  node "$top/test/replay-transport.mjs" "$top" "$scratch/a" "$scratch/t-$scenario" \
    "$scratch/rogue" "$side" "$scenario"
done

# The gapped and missing-block replays recorded their failures in the sync
# status — naming the incomplete update and bundle — before converging.
node --input-type=module - "$scratch/t-gap" "$update3" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const [, , dir, update3] = process.argv
const status = JSON.parse(readFileSync(dir + '/sync-status.json', 'utf8'))
assert.match(status.lastFailure.error, /Update chain is incomplete/)
assert.equal(status.lastFailure.updateId, update3)
assert.equal(status.lastSuccess.updateId, update3)
JS
node --input-type=module - "$scratch/t-missing-block" "$update3" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const [, , dir, update3] = process.argv
const status = JSON.parse(readFileSync(dir + '/sync-status.json', 'utf8'))
assert.match(status.lastFailure.error, /Block unavailable/)
assert.equal(status.lastFailure.updateId, update3)
assert.equal(typeof status.lastFailure.bundleId, 'string')
assert.equal(status.lastFailure.bundleId.length, 43)
assert.equal(status.lastSuccess.updateId, update3)
JS

printf 'PASS: replay converged to %s across offline publication, reconnect, out-of-order and duplicate events, missing blocks, unauthorized records, discussion, and index rebuilds.\n' "$head3"
