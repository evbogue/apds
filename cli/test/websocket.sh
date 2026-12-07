#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top=$cli_root
cli="$top/apds.mjs"
scratch=$(mktemp -d)
portA=${ANBOT_TEST_WEBSOCKET_PORT_A:-18810}
portB=${ANBOT_TEST_WEBSOCKET_PORT_B:-18811}
serverA=
serverB=
cleanup() {
  for pid in "$serverA" "$serverB"; do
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

# Print "updateId receiptId announcementId" for each push a node holds,
# newest first.
announcements() {
  node --input-type=module - "$top" "$1" <<'JS'
import { pathToFileURL } from 'node:url'
const [, , root, data] = process.argv
const { readPushAnnouncements } = await import(pathToFileURL(root + '/repository.mjs'))
for (const entry of await readPushAnnouncements(data)) {
  // The announcement is the signed git-push record itself, carried on
  // the entry as `record`; there is no `announcementId` field.
  console.log(`${entry.updateId} ${entry.receiptId} ${entry.record.id}`)
}
JS
}

# Wait until the node holds the given announcement ID (or fail).
await_announcement() {
  attempts=0
  until announcements "$1" 2>/dev/null | grep -qF " $3"; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge "$2" ]; then
      printf 'Timed out waiting for announcement %s on %s\n' "$3" "$1" >&2
      return 1
    fi
    sleep 0.25
  done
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

commit_working() {
  git -C "$scratch/working" add .
  git -C "$scratch/working" -c user.name=Test -c user.email=test@example.invalid commit -q -m "$1"
  git -C "$scratch/working" rev-parse HEAD
}

git init -q -b main --object-format=sha1 "$scratch/source"
printf 'v1\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v1
head1=$(git -C "$scratch/source" rev-parse HEAD)

node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
node "$cli" identity --data "$scratch/agent" >/dev/null
node "$cli" serve --data "$scratch/a" --port "$portA" --enable-push >"$scratch/urla" 2>&1 &
serverA=$!
urla=$(await_url "$scratch/urla")
grep -qF 'live gossip listening on /gossip/live' "$scratch/urla"

# B syncs from A with a 60s interval: anything arriving in seconds must
# have come over the live channel, not the loop.
node "$cli" serve --data "$scratch/b" --port "$portB" \
  --sync-from "http://127.0.0.1:$portA" --sync-interval 60 >"$scratch/blog" 2>&1 &
serverB=$!
urlb=$(await_url "$scratch/blog")
git clone -q "$urlb" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$head1"

# The live subscription must be up before the push, or the test proves
# nothing about the channel.
attempts=0
until grep -qF "live: connected to http://127.0.0.1:$portA" "$scratch/blog"; do
  attempts=$((attempts + 1))
  if [ "$attempts" -ge 40 ]; then
    printf 'B never connected its live feed\n' >&2
    exit 1
  fi
  sleep 0.25
done

now_ms() { node -p 'Date.now()'; }

# (1) Live delivery: push v2 to A and the signed announcement must reach
# B in seconds, far inside the 60s loop interval.
git clone -q "$urla" "$scratch/working"
printf 'v2\n' >"$scratch/working/file.txt"
head2=$(commit_working v2)
start=$(now_ms)
node "$cli" push --data "$scratch/agent" --source "$scratch/working" --url "$urla" >/dev/null
read _update2 receipt2 announcement2 <<EOF
$(announcements "$scratch/a" | head -n 1)
EOF
test -n "$announcement2"
await_announcement "$scratch/b" 40 "$announcement2"
elapsed2=$(( $(now_ms) - start ))
test "$elapsed2" -lt 10000
grep -qF "live: stored $receipt2" "$scratch/blog"
await_commit "$head2"

# (2) Catch-up: B goes down, v3 is pushed, B rejoins and catches up.
kill "$serverB" 2>/dev/null || :
wait "$serverB" 2>/dev/null || :
serverB=
printf 'v3\n' >"$scratch/working/file.txt"
head3=$(commit_working v3)
node "$cli" push --data "$scratch/agent" --source "$scratch/working" --url "$urla" >/dev/null
read _update3 _receipt3 announcement3 <<EOF
$(announcements "$scratch/a" | head -n 1)
EOF
test -n "$announcement3"
node "$cli" serve --data "$scratch/b" --port "$portB" \
  --sync-from "http://127.0.0.1:$portA" --sync-interval 60 >"$scratch/blog2" 2>&1 &
serverB=$!
urlb=$(await_url "$scratch/blog2")
start=$(now_ms)
await_announcement "$scratch/b" 60 "$announcement3"
elapsed3=$(( $(now_ms) - start ))
test "$elapsed3" -lt 15000
await_commit "$head3"

printf 'PASS: live push announcement reached B in %sms (60s loop interval), catch-up after rejoin in %sms.\n' "$elapsed2" "$elapsed3"
