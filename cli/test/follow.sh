#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top="$cli_root"
cli="$top/apds.mjs"
scratch=$(mktemp -d)
portA=${ANBOT_TEST_FOLLOW_PORT_A:-18811}
portB=${ANBOT_TEST_FOLLOW_PORT_B:-18812}
portE=${ANBOT_TEST_FOLLOW_PORT_E:-18813}
portD=${ANBOT_TEST_FOLLOW_PORT_D:-18814}
serverA=
serverB=
serverD=
serverE=
cleanup() {
  for pid in "$serverA" "$serverB" "$serverD" "$serverE"; do
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
    fi
  done
  rm -r "$scratch"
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

# Wait until the server log holds the clone URL line, then print it.
# Background sync logs to the same stream, so the first URL line wins.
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

feed_shows() {
  if ! curl -fsS "http://127.0.0.1:$1/gossip/poll?since=0" | grep -qF "$2"; then
    printf 'Feed on %s does not show %s\n' "$1" "$2" >&2
    exit 1
  fi
}

feed_lacks() {
  if curl -fsS "http://127.0.0.1:$1/gossip/poll?since=0" | grep -qF "$2"; then
    printf 'Feed on %s unexpectedly shows %s\n' "$1" "$2" >&2
    exit 1
  fi
}

# Poll E's /gossip/poll?since=0 until it contains the given text (or fail).
await_feed() {
  attempts=0
  until curl -fsS "http://127.0.0.1:$portE/gossip/poll?since=0" 2>/dev/null | grep -qF "$1"; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 40 ]; then
      printf 'Timed out waiting for %s on E /gossip/poll?since=0\n' "$1" >&2
      return 1
    fi
    sleep 0.5
  done
}

git init -q -b main --object-format=sha1 "$scratch/source"
printf 'v1\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v1
head1=$(git -C "$scratch/source" rev-parse HEAD)

node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$portA" >/dev/null
keyA=$(node "$cli" identity --data "$scratch/a")
keyC=$(node "$cli" identity --data "$scratch/c")
printf '%s\n%s\n' "$keyA" "$keyC" >"$scratch/allowlist"
node "$cli" serve --data "$scratch/a" --port "$portA" --enable-push >"$scratch/urla" &
serverA=$!
await_file "$scratch/urla"

postA='Post from author A'
postC='Post from author C'
node "$cli" post --data "$scratch/a" --text "$postA" >/dev/null
node "$cli" post --data "$scratch/c" --url "http://127.0.0.1:$portA" --text "$postC" >/dev/null
feed_shows "$portA" "$postA"
feed_shows "$portA" "$postC"

# (1) CLI round trip: absent list is unrestricted, follow/unfollow are
# no-ops when redundant, malformed keys are rejected, and unfollowing
# with no list creates no list.
out=$(node "$cli" follows --data "$scratch/f")
test "$out" = '{"restricted":false,"authors":[]}'
out=$(node "$cli" follow --data "$scratch/f" --author "$keyA")
test "$out" = "{\"author\":\"$keyA\",\"following\":true}"
out=$(node "$cli" follows --data "$scratch/f")
test "$out" = "{\"restricted\":true,\"authors\":[\"$keyA\"]}"
cp "$scratch/f/follows.json" "$scratch/follows.before"
node "$cli" follow --data "$scratch/f" --author "$keyA" >/dev/null
cmp "$scratch/f/follows.json" "$scratch/follows.before"
node "$cli" unfollow --data "$scratch/f" --author "$keyC" >/dev/null
cmp "$scratch/f/follows.json" "$scratch/follows.before"
for bad in garbage AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 'AA-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='; do
  if node "$cli" follow --data "$scratch/f" --author "$bad" 2>/dev/null; then
    printf 'follow accepted malformed key %s\n' "$bad" >&2
    exit 1
  fi
done
if node "$cli" follow --data "$scratch/f" 2>/dev/null; then
  printf 'follow accepted a missing --author\n' >&2
  exit 1
fi
cmp "$scratch/f/follows.json" "$scratch/follows.before"
node "$cli" unfollow --data "$scratch/f" --author "$keyA" >/dev/null
out=$(node "$cli" follows --data "$scratch/f")
test "$out" = '{"restricted":true,"authors":[]}'
node "$cli" unfollow --data "$scratch/fresh" --author "$keyA" >/dev/null
test ! -e "$scratch/fresh/follows.json"

# (2) B follows A only: sync stores A's post, skips C's, and /gossip/poll?since=0 shows
# only A's. Git sync is unaffected by the list.
node "$cli" follow --data "$scratch/b" --author "$keyA" >/dev/null
node "$cli" identity --data "$scratch/b" >/dev/null
syncOut=$(node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$syncOut" | grep -F '"posts":1' >/dev/null
grep -rF "$postA" "$scratch/b/posts" >/dev/null
if grep -rF "$postC" "$scratch/b/posts" >/dev/null 2>&1; then
  printf 'B stored an unfollowed post\n' >&2
  exit 1
fi
node "$cli" serve --data "$scratch/b" --port "$portB" --enable-push >"$scratch/urlb" &
serverB=$!
await_file "$scratch/urlb"
feed_shows "$portB" "$postA"
feed_lacks "$portB" "$postC"

printf 'v2\n' >"$scratch/source/file.txt"
git -C "$scratch/source" add .
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q -m v2
head2=$(git -C "$scratch/source" rev-parse HEAD)
node "$cli" push --data "$scratch/a" --source "$scratch/source" --url "$(cat "$scratch/urla")"
node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA" >/dev/null
git clone -q "$(cat "$scratch/urlb")" "$scratch/clone"
test "$(git -C "$scratch/clone" rev-parse HEAD)" = "$head2"
# B follows A, so A's signed push announcement reaches B's public poll.
feed_shows "$portB" 'Pushed ['
feed_shows "$portB" "$head2"

# (3) Direct submissions remain public regardless of B's local pull list.
directC='Direct post from C to B'
node "$cli" post --data "$scratch/c" --url "http://127.0.0.1:$portB" --text "$directC" >/dev/null
feed_shows "$portB" "$directC"
node "$cli" unfollow --data "$scratch/b" --author "$keyA" >/dev/null
feed_shows "$portB" "$postA"
feed_shows "$portB" "$directC"

# (5) No list means unrestricted: D replicates and shows everything.
node "$cli" identity --data "$scratch/d" >/dev/null
node "$cli" sync --data "$scratch/d" --url "http://127.0.0.1:$portA" >/dev/null
node "$cli" serve --data "$scratch/d" --port "$portD" >"$scratch/urld" &
serverD=$!
await_file "$scratch/urld"
feed_shows "$portD" "$postA"
feed_shows "$portD" "$postC"

# (6) Background sync honors the list, including the bootstrap pull: E
# follows C only, picks up C's new post on the loop, and never stores
# A's. The push announcement is A's post, so E's feed hides it too,
# while Git sync still works.
node "$cli" follow --data "$scratch/e" --author "$keyC" >/dev/null
node "$cli" identity --data "$scratch/e" >/dev/null
node "$cli" serve --data "$scratch/e" --port "$portE" \
  --sync-from "http://127.0.0.1:$portA" --sync-interval 2 >"$scratch/blog" 2>&1 &
serverE=$!
urle=$(await_url "$scratch/blog")
freshA='Fresh post from A'
freshC='Fresh post from C'
node "$cli" post --data "$scratch/a" --text "$freshA" >/dev/null
node "$cli" post --data "$scratch/c" --url "http://127.0.0.1:$portA" --text "$freshC" >/dev/null
await_feed "$freshC"
feed_lacks "$portE" "$freshA"
if grep -rF "$freshA" "$scratch/e/posts" >/dev/null 2>&1; then
  printf 'E stored an unfollowed post on the loop\n' >&2
  exit 1
fi
feed_lacks "$portE" "$head2"
git clone -q "$urle" "$scratch/clone-e"
test "$(git -C "$scratch/clone-e" rev-parse HEAD)" = "$head2"

# (7) Re-follow recovers skipped history after the poll cursor has passed
# (SYNC work order §7): B follows A again and picks up a post, then
# unfollows A, A posts a chain, B pulls past it storing nothing, then B
# follows A again and the next pull recovers the whole chain from the
# unfiltered head inventory and backward requests — the poll contributes
# nothing (nextSince null) while the recovered posts prove discovery did
# the work. Chain verification runs clean under follows (gaps:[]), and
# the still-unfollowed author's posts stay unstored.
node "$cli" follow --data "$scratch/b" --author "$keyA" >/dev/null
syncOut=$(node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$syncOut" | grep -F '"posts":1' >/dev/null
printf '%s' "$syncOut" | grep -F '"gaps":[]' >/dev/null
grep -rF "$freshA" "$scratch/b/posts" >/dev/null
if grep -rF "$freshC" "$scratch/b/posts" >/dev/null 2>&1; then
  printf 'B stored an unfollowed post on the catch-up pull\n' >&2
  exit 1
fi
node "$cli" unfollow --data "$scratch/b" --author "$keyA" >/dev/null
q1=$(node "$cli" post --data "$scratch/a" --text "Refollow chain one" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
q2=$(node "$cli" post --data "$scratch/a" --text "Refollow chain two" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
syncOut=$(node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$syncOut" | grep -F '"posts":0' >/dev/null
printf '%s' "$syncOut" | grep -F '"gaps":[]' >/dev/null
if grep -rF "Refollow chain" "$scratch/b/posts" >/dev/null 2>&1; then
  printf 'B stored an unfollowed post before re-follow\n' >&2
  exit 1
fi
node "$cli" follow --data "$scratch/b" --author "$keyA" >/dev/null
syncOut=$(node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$syncOut" | grep -F '"posts":2' >/dev/null
printf '%s' "$syncOut" | grep -F '"gaps":[]' >/dev/null
printf '%s' "$syncOut" | grep -F '"nextSince":null' >/dev/null
grep -rF "Refollow chain one" "$scratch/b/posts" >/dev/null
grep -rF "Refollow chain two" "$scratch/b/posts" >/dev/null
feed_shows "$portB" "Refollow chain one"
feed_shows "$portB" "Refollow chain two"

# (8) The same recovery on the background loop path: E unfollows C, C
# posts, the loop ticks past it storing nothing, then E follows C again
# and the loop recovers it. The loop's sync-status proves a pull ran
# after the post existed and before the re-follow.
r1=$(node "$cli" post --data "$scratch/c" --url "http://127.0.0.1:$portA" --text "Loop chain one" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
r2=$(node "$cli" post --data "$scratch/c" --url "http://127.0.0.1:$portA" --text "Loop chain two" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
await_feed "Loop chain two"
grep -rF "Loop chain one" "$scratch/e/posts" >/dev/null
grep -rF "Loop chain two" "$scratch/e/posts" >/dev/null
node "$cli" unfollow --data "$scratch/e" --author "$keyC" >/dev/null
before=$(node -p 'Date.now()')
r3=$(node "$cli" post --data "$scratch/c" --url "http://127.0.0.1:$portA" --text "Loop chain three" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
sleep 5
node -e 'const s = JSON.parse(require("node:fs").readFileSync(process.argv[1])); if (!(s.lastAttemptAt > Number(process.argv[2]))) process.exit(1)' "$scratch/e/sync-status.json" "$before"
if grep -rF "Loop chain three" "$scratch/e/posts" >/dev/null 2>&1; then
  printf 'E stored an unfollowed post on the loop\n' >&2
  exit 1
fi
feed_lacks "$portE" "Loop chain three"
node "$cli" follow --data "$scratch/e" --author "$keyC" >/dev/null
await_feed "Loop chain three"
grep -rF "Loop chain three" "$scratch/e/posts" >/dev/null

# (9) Discovery and ancestor failures stay retryable on the next pull:
# hide a chain ancestor from A, so B's pull flags it as a missing gap
# without failing, then restore it and the next pull repairs the gap.
s1=$(node "$cli" post --data "$scratch/a" --text "Ancestor gap one" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
s2=$(node "$cli" post --data "$scratch/a" --text "Ancestor gap two" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
s3=$(node "$cli" post --data "$scratch/a" --text "Ancestor gap three" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).id')
s2file=$(grep -rl "Ancestor gap two" "$scratch/a/posts")
cp "$s2file" "$scratch/s2.bak"
rm "$s2file"
syncOut=$(node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$syncOut" | grep -F "$s2" >/dev/null
printf '%s' "$syncOut" | grep -F '"reason":"missing"' >/dev/null
grep -rF "Ancestor gap one" "$scratch/b/posts" >/dev/null
grep -rF "Ancestor gap three" "$scratch/b/posts" >/dev/null
if grep -rF "Ancestor gap two" "$scratch/b/posts" >/dev/null 2>&1; then
  printf 'B stored a post whose ancestor fetch 404d\n' >&2
  exit 1
fi
mv "$scratch/s2.bak" "$s2file"
syncOut=$(node "$cli" sync --data "$scratch/b" --url "http://127.0.0.1:$portA")
printf '%s' "$syncOut" | grep -F '"gaps":[]' >/dev/null
grep -rF "Ancestor gap two" "$scratch/b/posts" >/dev/null
feed_shows "$portB" "Ancestor gap two"

printf 'PASS: following filtered incoming sync while public polling stayed unfiltered, kept git sync intact, and background sync honored the list; re-follow recovered skipped history on both the CLI and loop paths, and ancestor gaps stayed retryable on the next pull.\n'
