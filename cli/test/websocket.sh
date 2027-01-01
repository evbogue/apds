#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top=$cli_root
cli="$top/apds.mjs"
scratch=$(mktemp -d)
portA=${ANBOT_TEST_WEBSOCKET_PORT_A:-18810}
portB=${ANBOT_TEST_WEBSOCKET_PORT_B:-18811}
apds_port_a=${ANBOT_TEST_WEBSOCKET_APDS_PORT_A:-18812}
apds_port_b=${ANBOT_TEST_WEBSOCKET_APDS_PORT_B:-18813}
serverA=
serverB=
relayA=
relayB=
cleanup() {
  for pid in "$serverA" "$serverB" "$relayA" "$relayB"; do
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

on_a() { ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" "$@"; }
on_b() { ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" "$@"; }

# Wait until the text appears in the file (or fail).
await_line() {
  attempts=0
  until grep -qF "$2" "$1"; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge "$3" ]; then
      printf 'Timed out waiting for "%s" in %s\n' "$2" "$1" >&2
      return 1
    fi
    sleep 0.25
  done
}

APDS_DATA_DIR="$scratch/apds-a" APDS_HOST=127.0.0.1 APDS_PORT="$apds_port_a" node "$top/../serve-node.mjs" >"$scratch/relay-a" 2>&1 &
relayA=$!
APDS_DATA_DIR="$scratch/apds-b" APDS_HOST=127.0.0.1 APDS_PORT="$apds_port_b" node "$top/../serve-node.mjs" >"$scratch/relay-b" 2>&1 &
relayB=$!
for port in "$apds_port_a" "$apds_port_b"; do
  for attempt in $(seq 1 50); do
    curl -fsS "http://127.0.0.1:$port/records/sync" >/dev/null 2>&1 && break
    sleep 0.1
  done
done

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
  git -C "$scratch/source" add .
  git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m "$1"
  git -C "$scratch/source" rev-parse HEAD
}

# Publish the source on A and print the signed update ID.
publish_a() {
  on_a node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main |
    node -pe 'JSON.parse(require("node:fs").readFileSync(0)).updateId'
}

git init -q -b main --object-format=sha1 "$scratch/source"
printf 'v1\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v1
head1=$(git -C "$scratch/source" rev-parse HEAD)

publish_a >/dev/null
on_a node "$cli" identity --data "$scratch/agent" >/dev/null
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a" node "$cli" serve --data "$scratch/a" --port "$portA" >"$scratch/urla" 2>&1 &
serverA=$!
urla=$(await_url "$scratch/urla")
grep -qF 'live gossip listening on /gossip/live' "$scratch/urla"

# B syncs from A with a 60s interval: anything arriving in seconds must
# have come over the live channel, not the loop.
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" serve --data "$scratch/b" --port "$portB" \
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

# (1) Live delivery: submit a post to A and it must reach B in seconds, far
# inside the 60s loop interval.
start=$(now_ms)
post=$(on_a node "$cli" post --data "$scratch/agent" --url "${urla%/git/*}" --text 'Live post' |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
await_line "$scratch/blog" "live: stored $post" 40
elapsed2=$(( $(now_ms) - start ))
test "$elapsed2" -lt 10000

# (2) Catch-up: B goes down, v2 is published on A, B rejoins and catches up.
kill "$serverB" 2>/dev/null || :
wait "$serverB" 2>/dev/null || :
serverB=
printf 'v2\n' >"$scratch/source/file.txt"
head2=$(commit_working v2)
publish_a >/dev/null
start=$(now_ms)
ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_b" node "$cli" serve --data "$scratch/b" --port "$portB" \
  --sync-from "http://127.0.0.1:$portA" --sync-interval 60 >"$scratch/blog2" 2>&1 &
serverB=$!
urlb=$(await_url "$scratch/blog2")
await_commit "$head2"
elapsed3=$(( $(now_ms) - start ))
test "$elapsed3" -lt 15000

printf 'PASS: live post reached B in %sms (60s loop interval), Git catch-up after rejoin in %sms.\n' "$elapsed2" "$elapsed3"
