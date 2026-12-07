#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top="$cli_root"
cli="$top/apds.mjs"
scratch=$(mktemp -d)
portA=${ANBOT_TEST_SYNC_LOOP_PORT_A:-18801}
portB=${ANBOT_TEST_SYNC_LOOP_PORT_B:-18802}
shimPort=${ANBOT_TEST_SYNC_LOOP_SHIM_PORT:-18803}
serverA=
serverB=
shim=
cleanup() {
  for pid in "$serverA" "$serverB" "$shim"; do
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
    fi
  done
  rm -r "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# Wait until the server log holds the clone URL line, then print it.
await_url() {
  attempts=0
  until url=$(grep -m1 '^http://' "$1" 2>/dev/null); do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 100 ]; then
      printf 'Timed out waiting for a URL in %s\n' "$1" >&2
      return 1
    fi
    sleep 0.1
  done
  printf '%s' "$url"
}

# Poll B's clone until origin/main reaches the given commit (or fail).
await_commit() {
  attempts=0
  until git -C "$scratch/clone" fetch -q origin 2>/dev/null &&
    test "$(git -C "$scratch/clone" rev-parse origin/main)" = "$1"; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 40 ]; then
      printf 'Timed out waiting for %s on B\n' "$1" >&2
      return 1
    fi
    sleep 0.5
  done
}

# Poll B's /gossip/poll?since=0 until it contains the given text (or fail).
await_feed() {
  attempts=0
  until curl -fsS "http://127.0.0.1:$portB/gossip/poll?since=0" 2>/dev/null | grep -qF "$1"; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 40 ]; then
      printf 'Timed out waiting for %s on B /gossip/poll?since=0\n' "$1" >&2
      return 1
    fi
    sleep 0.5
  done
}

# Flag validation fails before any server starts.
if node "$cli" serve --data "$scratch/c" --sync-interval 5 2>/dev/null; then
  printf 'serve accepted --sync-interval without --sync-from\n' >&2
  exit 1
fi
for bad in 0 86401 abc; do
  if node "$cli" serve --data "$scratch/c" --sync-from "http://127.0.0.1:9" --sync-interval "$bad" 2>/dev/null; then
    printf 'serve accepted --sync-interval %s\n' "$bad" >&2
    exit 1
  fi
done
if node "$cli" serve --data "$scratch/c" --sync-from "notaurl" 2>/dev/null; then
  printf 'serve accepted an invalid --sync-from URL\n' >&2
  exit 1
fi

# A peer that is down at startup with no selection fails startup: the node
# has nothing to serve.
if node "$cli" serve --data "$scratch/d" --port "$portB" --sync-from "http://127.0.0.1:9" 2>/dev/null; then
  printf 'serve started with no selection and an unreachable peer\n' >&2
  exit 1
fi

git init -q -b main --object-format=sha1 "$scratch/source"
printf 'v1\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v1
head1=$(git -C "$scratch/source" rev-parse HEAD)

node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
node "$cli" serve --data "$scratch/a" --port "$portA" >"$scratch/urla" 2>&1 &
serverA=$!
await_url "$scratch/urla" >/dev/null

# (1) B starts with no data directory at all: serve --sync-from bootstraps
# from A, then the loop picks up a new commit and a new post on its own.
node "$cli" serve --data "$scratch/b" --port "$portB" \
  --sync-from "http://127.0.0.1:$portA" --sync-interval 2 >"$scratch/blog" 2>&1 &
serverB=$!
urlb=$(await_url "$scratch/blog")
git clone -q "$urlb" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$head1"

printf 'v2\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v2
head2=$(git -C "$scratch/source" rev-parse HEAD)
node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
post2='Loop replication reaches node B'
node "$cli" post --data "$scratch/a" --text "$post2" >/dev/null
await_commit "$head2"
await_feed "$post2"
grep -F 'sync: update' "$scratch/blog" >/dev/null

# (2) The peer goes down: the loop logs failures, B keeps serving the old
# selection, and B recovers when the peer returns.
kill "$serverA" 2>/dev/null || :
wait "$serverA" 2>/dev/null || :
serverA=
sleep 5
git clone -q "$urlb" "$scratch/still-old"
test "$(git -C "$scratch/still-old" rev-parse HEAD)" = "$head2"
curl -fsS "http://127.0.0.1:$portB/gossip/poll?since=0" | grep -F "$post2" >/dev/null
grep -F 'sync failed' "$scratch/blog" >/dev/null

# The failed loop ticks recorded the failure in B's sync status, and the
# CLI sync against the dead peer records the same shape; the last success
# still points at v2.
if node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" 2>/dev/null; then
  printf 'CLI sync succeeded against a dead peer\n' >&2
  exit 1
fi
node --input-type=module - "$scratch/b" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const status = JSON.parse(readFileSync(process.argv[2] + '/sync-status.json', 'utf8'))
const selection = JSON.parse(readFileSync(process.argv[2] + '/selected.json', 'utf8'))
assert.equal(typeof status.lastAttemptAt, 'number')
assert.equal(status.lastSuccess.updateId, selection.updateId)
assert.equal(typeof status.lastFailure.error, 'string')
assert.ok(status.lastFailure.error.length > 0)
assert.ok(status.lastFailure.at > status.lastSuccess.at)
JS

node "$cli" serve --data "$scratch/a" --port "$portA" >"$scratch/urla2" 2>&1 &
serverA=$!
await_url "$scratch/urla2" >/dev/null
printf 'v3\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v3
head3=$(git -C "$scratch/source" rev-parse HEAD)
node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
post3='Loop replication recovers with the peer'
node "$cli" post --data "$scratch/a" --text "$post3" >/dev/null
await_commit "$head3"
await_feed "$post3"

# A CLI sync after recovery succeeds and the status flips to success.
node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
node --input-type=module - "$scratch/b" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const status = JSON.parse(readFileSync(process.argv[2] + '/sync-status.json', 'utf8'))
const selection = JSON.parse(readFileSync(process.argv[2] + '/selected.json', 'utf8'))
assert.equal(status.lastSuccess.updateId, selection.updateId)
assert.ok(status.lastSuccess.at > status.lastFailure.at)
JS

# (3) A slow peer with a short interval never runs two pulls at once: the
# shim delays every response 3s while B ticks every 1s.
kill "$serverB" 2>/dev/null || :
wait "$serverB" 2>/dev/null || :
serverB=
node "$top/test/sync-shim.mjs" --upstream "http://127.0.0.1:$portA" --port "$shimPort" \
  --mode delay --delay-ms 3000 >"$scratch/shim.url" 2>"$scratch/shim.log" &
shim=$!
await_url "$scratch/shim.url" >/dev/null
node "$cli" serve --data "$scratch/b" --port "$portB" \
  --sync-from "http://127.0.0.1:$shimPort" --sync-interval 1 >"$scratch/blog2" 2>&1 &
serverB=$!
urlb=$(await_url "$scratch/blog2")
sleep 8
grep -F 'in-flight: 1' "$scratch/shim.log" >/dev/null
if grep -F 'in-flight: 2' "$scratch/shim.log" >/dev/null; then
  printf 'Two pulls overlapped against the slow peer\n' >&2
  exit 1
fi
grep -F 'skipping tick' "$scratch/blog2" >/dev/null
git clone -q "$urlb" "$scratch/still-serving"
test "$(git -C "$scratch/still-serving" rev-parse HEAD)" = "$head3"

# (4) Background ticks reuse the persisted cursor, and a failed pull keeps
# the last good cursor (SYNC work order §4). Restart B against A directly
# so the loop's peer origin is A.
kill "$serverB" 2>/dev/null || :
wait "$serverB" 2>/dev/null || :
serverB=
node "$cli" serve --data "$scratch/b" --port "$portB" \
  --sync-from "http://127.0.0.1:$portA" --sync-interval 2 >"$scratch/blog4" 2>&1 &
serverB=$!
urlb=$(await_url "$scratch/blog4")
cursor_for() {
  node -pe 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]] || ""' "$scratch/b/poll-cursors.json" "$1"
}
# Wait for a successful tick so the cursor for A is fresh.
attempts=0
until grep -qF 'sync: update' "$scratch/blog4"; do
  attempts=$((attempts + 1))
  if [ "$attempts" -ge 40 ]; then
    printf 'Timed out waiting for a loop tick in blog4\n' >&2
    exit 1
  fi
  sleep 0.5
done
originA="http://127.0.0.1:$portA"
goodCursor=$(cursor_for "$originA")
test -n "$goodCursor"
# Kill A: failed ticks must not move the cursor.
kill "$serverA" 2>/dev/null || :
wait "$serverA" 2>/dev/null || :
serverA=
sleep 5
test "$(cursor_for "$originA")" = "$goodCursor"
grep -F 'sync failed' "$scratch/blog4" >/dev/null
# Restart A and publish v4; the loop recovers and the cursor advances.
node "$cli" serve --data "$scratch/a" --port "$portA" >"$scratch/urla4" 2>&1 &
serverA=$!
await_url "$scratch/urla4" >/dev/null
printf 'v4\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v4
head4=$(git -C "$scratch/source" rev-parse HEAD)
node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
post4='Loop cursor advances after recovery'
node "$cli" post --data "$scratch/a" --text "$post4" >/dev/null
await_commit "$head4"
await_feed "$post4"
newCursor=$(cursor_for "$originA")
test -n "$newCursor"
test "$newCursor" != "$goodCursor"

printf 'PASS: background sync bootstrapped %s, propagated %s and %s, survived a dead peer, and never overlapped pulls.\n' "$head1" "$head2" "$head3"
