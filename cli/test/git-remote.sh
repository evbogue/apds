#!/bin/sh
# Plain git clone, push and pull over anproto:// between two people. Each has
# their own APDS relay, and a third relay stands in for a public peer.
# Fixtures stay in the system temporary directory, which the OS clears.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cli="$root/cli/apds.mjs"
scratch=$(mktemp -d)
pids=""
cleanup() { for pid in $pids; do kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; done; }
trap cleanup EXIT
trap 'exit 1' INT TERM
fail() { echo "FAIL: $* (fixtures in $scratch)" >&2; exit 1; }
relay() {
  : >"$scratch/$1.log"
  env -u APDS_PEER APDS_DATA_DIR="$scratch/$1-relay" APDS_HOST=127.0.0.1 APDS_PORT="${2:-0}" node "$root/serve-node.mjs" >"$scratch/$1.log" 2>&1 &
  last_pid=$!
  pids="$pids $last_pid"
  for i in $(seq 1 100); do
    port=$(sed -n 's/.*APDS Node listening on 127\.0\.0\.1:\([0-9]*\).*/\1/p' "$scratch/$1.log")
    [ -z "$port" ] || break
    sleep .1
  done
  test -n "$port" || fail "relay $1 did not start"
}
relay public; public=$port public_pid=$last_pid
relay alice; alice_port=$port
relay bob; bob_port=$port

mkdir "$scratch/bin" "$scratch/alice" "$scratch/bob"
ln -s "$root/cli/git-remote-anproto.mjs" "$scratch/bin/git-remote-anproto"
export PATH="$scratch/bin:$PATH" GIT_CONFIG_NOSYSTEM=1
unset ANPROTO_ANNOUNCE_IDENTITY ANBOT_GIT_PEERS
as() {
  who=$1; shift
  eval "port=\$${who}_port"
  HOME="$scratch/$who" ANBOT_APDS_ORIGIN="http://127.0.0.1:$port" "$@"
}
refused() { if "$@" 2>"$scratch/out"; then fail "accepted: $*"; fi; }
works() { "$@" 2>"$scratch/out" || fail "$*: $(cat "$scratch/out")"; }
says() { grep -q "$1" "$scratch/out" || fail "expected '$1' in: $(cat "$scratch/out")"; }
for who in alice bob; do
  eval "port=\$${who}_port"
  as $who node "$cli" identity --data "$scratch/$who/key" >"$scratch/$who.key"
  cat >"$scratch/$who/.gitconfig" <<CONFIG
[user]
  name = $who
  email = $who@example.invalid
[anproto]
  identity = ~/key
  peer = ws://127.0.0.1:$port
  peer = ws://127.0.0.1:$public
CONFIG
done
commit() { as "$1" git -C "$2" commit -q --allow-empty -m "$3"; }
head_of() { git -C "$1" rev-parse HEAD; }
same() { test "$(head_of "$scratch/$1")" = "$(head_of "$scratch/$2")" || fail "$1 and $2 differ"; }
update() { node -pe 'JSON.parse(require("fs").readFileSync(process.argv[1])).updateId' "$scratch/$1/.local/state/apds-git/$repo/selected.json"; }

# Alice creates a repository.
git init -q -b main "$scratch/a"
commit alice "$scratch/a" One
as alice node "$cli" publish --data "$scratch/alice/seed" --identity-data "$scratch/alice/key" \
  --source "$scratch/a" --branch main --name Fixture --peer "ws://127.0.0.1:$public" >"$scratch/seed.json"
repo=$(node -pe 'Buffer.from(JSON.parse(require("fs").readFileSync(0)).repoId,"base64").toString("base64url")' <"$scratch/seed.json")
url="anproto://$repo"

works as bob git clone -q "$url" "$scratch/b"
same a b
test "$(git -C "$scratch/b" symbolic-ref HEAD)" = refs/heads/main
git -C "$scratch/b" fsck --full --strict >/dev/null 2>&1

commit bob "$scratch/b" Two
refused as bob git -C "$scratch/b" push
says 'not a writer'

# The writer grant travels with the owner's next push.
as alice node "$cli" writers --data "$scratch/alice/seed" --identity-data "$scratch/alice/key" \
  --allow "$(cat "$scratch/bob.key")" >/dev/null
git -C "$scratch/a" remote add origin "$url"
commit alice "$scratch/a" Granted
works as alice git -C "$scratch/a" push -q -u origin main

refused as bob git -C "$scratch/b" push
says 'fetch first'
works as bob git -C "$scratch/b" pull -q --no-rebase --no-edit
before=$(update bob)
works as bob git -C "$scratch/b" push --dry-run
test "$(update bob)" = "$before" || fail 'dry run signed an update'
works as bob git -C "$scratch/b" push -q
test "$(update bob)" != "$before" || fail 'push signed nothing'
signer=$(curl -fsSG "http://127.0.0.1:$bob_port/records/sync" --data-urlencode "id=$(update bob)" |
  node -pe 'JSON.parse(require("fs").readFileSync(0)).records[0].signature.slice(0, 44)')
test "$signer" = "$(cat "$scratch/bob.key")" || fail 'the delegated writer did not sign its update'
works as alice git -C "$scratch/a" pull -q --ff-only
same a b
before=$(update bob)
works as bob git -C "$scratch/b" push
says 'up-to-date'
test "$(update bob)" = "$before"
echo 'PASS: clone, push, pull, dry run, writer grant, and stale push refusal'

refused as bob git -C "$scratch/b" push origin main:other
refused as bob git -C "$scratch/b" push origin :main
refused as bob git -C "$scratch/b" push --force origin main~1:main
git -C "$scratch/b" worktree add -q -b topic "$scratch/topic" 2>/dev/null
commit bob "$scratch/topic" Topic
works as bob git -C "$scratch/topic" push -q origin topic:main
works as bob git -C "$scratch/b" pull -q --ff-only
echo 'PASS: refuses other refs, deletion and rewrites, and pushes from a worktree'

# With the public peer down, the push stays on Bob's relay. The next push
# command delivers the same signed record.
kill "$public_pid"; wait "$public_pid" 2>/dev/null || :
commit bob "$scratch/b" Offline
works as bob git -C "$scratch/b" push
says 'is pending'
before=$(update bob)
journal="$scratch/bob/.local/state/apds-git/$repo/pending.json"
node -e 'const j = require(process.argv[1]); require("node:assert/strict").deepEqual([j.updateId, j.confirmed], [process.argv[2], [true, false]])' "$journal" "$before"
says 'Publication incomplete'
# A newer commit must not replace the unconfirmed signed update.
commit bob "$scratch/b" Newer
refused as bob git -C "$scratch/b" push
says 'Previous publication still pending'
test "$(update bob)" = "$before" || fail 'pending update replaced'

mv "$scratch/public.log" "$scratch/public-first.log"
relay public "$public"
works as bob git -C "$scratch/b" push origin HEAD~1:main
says 'resending the saved update'
test ! -f "$journal" || fail 'confirmed update still pending'
test "$(update bob)" = "$before" || fail 'the update was signed again'
works as bob git -C "$scratch/b" push
works as alice git -C "$scratch/a" pull -q --ff-only
same a b
echo 'PASS: an offline push is delivered later with the same signed record'

# Both writers sign while disconnected. Either one fetches and pushes a merge.
commit alice "$scratch/a" FromAlice
commit bob "$scratch/b" FromBob
works as alice env ANBOT_GIT_PEERS="ws://127.0.0.1:$alice_port" git -C "$scratch/a" push -q
works as bob git -C "$scratch/b" push -q
works as alice git -C "$scratch/a" fetch
other=$(git -C "$scratch/a" for-each-ref --format='%(refname)' 'refs/remotes/origin/main-conflict-*')
test -n "$other" || fail "no conflicting head: $(cat "$scratch/out")"
works as alice git -C "$scratch/a" merge -q --no-edit origin/main "$other"
works as alice git -C "$scratch/a" push -q
works as bob git -C "$scratch/b" pull -q --ff-only
same a b
echo 'PASS: two disconnected pushes are joined by pushing their merge'

works as bob git clone -q "$url" "$scratch/fresh"
same a fresh
git -C "$scratch/fresh" fsck --full --strict >/dev/null 2>&1
as bob node "$cli" clone "$repo" "$scratch/hash" --data "$scratch/bob/hash-state" \
  --peer "ws://127.0.0.1:$bob_port" >/dev/null 2>"$scratch/out" || fail "hash clone: $(cat "$scratch/out")"
same a hash
test "$(git -C "$scratch/hash" remote get-url origin)" = "$url"
test "$(git -C "$scratch/hash" rev-parse --abbrev-ref '@{upstream}')" = origin/main
commit alice "$scratch/a" AfterHashClone
works as alice git -C "$scratch/a" push -q
works as bob git -C "$scratch/hash" pull -q --ff-only
same a hash

# Revoking a writer uses the state that git keeps current, with the owner's key.
as alice node "$cli" writers --data "$scratch/alice/.local/state/apds-git/$repo" \
  --identity-data "$scratch/alice/key" --owner-only >/dev/null
commit alice "$scratch/a" Revoked
works as alice git -C "$scratch/a" push -q
works as bob git -C "$scratch/b" pull -q --ff-only
same a b
commit bob "$scratch/b" AfterRevocation
before=$(update bob)
refused as bob git -C "$scratch/b" push
says 'not a writer'
test "$(update bob)" = "$before" || fail 'a revoked writer signed an update'
works as alice git -C "$scratch/a" pull -q --ff-only
echo 'PASS: a revoked writer is refused, and keeps the history it helped write'

# An empty repository can be cloned, and its owner makes the first push.
as alice node "$cli" init --data "$scratch/alice/empty" --identity-data "$scratch/alice/key" --name Empty --branch main >"$scratch/empty.json"
empty=$(node -pe 'JSON.parse(require("fs").readFileSync(0)).repoHash' <"$scratch/empty.json")
works as alice git clone -q "anproto://$empty" "$scratch/empty"
git -C "$scratch/empty" symbolic-ref HEAD refs/heads/main
commit alice "$scratch/empty" First
works as alice git -C "$scratch/empty" push -q origin main
works as bob git clone -q "anproto://$empty" "$scratch/empty-b"
same empty empty-b
echo 'PASS: empty repository clone and first push'
