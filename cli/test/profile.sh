#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

cli=$cli_root/apds.mjs
scratch=$(mktemp -d)
port_a=${ANBOT_TEST_PROFILE_PORT_A:-18821}
port_b=${ANBOT_TEST_PROFILE_PORT_B:-18822}
server_a=
server_b=
cleanup() {
  for pid in "$server_a" "$server_b"; do
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; fi
  done
  rm -r "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

await_url() {
  for attempt in 1 2 3 4 5; do
    if test -s "$1"; then return; fi
    sleep 1
  done
  return 1
}

json_field() {
  node -pe 'JSON.parse(require("node:fs").readFileSync(0))[process.argv[1]]' "$1"
}

git init -q -b main --object-format=sha1 "$scratch/source"
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m Initial
node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$port_a"
author=$(node "$cli" identity --data "$scratch/author")
node "$cli" serve --data "$scratch/a" --port "$port_a" >"$scratch/a.url" &
server_a=$!
await_url "$scratch/a.url"
base_a="http://127.0.0.1:$port_a"
base_b="http://127.0.0.1:$port_b"

node -e 'require("node:fs").writeFileSync(process.argv[1], Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=", "base64"))' "$scratch/avatar.png"
profile=$(node "$cli" profile --data "$scratch/author" --url "$base_a" --name 'Avatar test <name>' --avatar "$scratch/avatar.png")
test "$(printf '%s' "$profile" | json_field status)" = published
profile_id=$(printf '%s' "$profile" | json_field id)
avatar=$(curl -fsSG "$base_a/profiles" --data-urlencode "author=$author" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).avatar.id')
slug=$(node -p 'Buffer.from(process.argv[1], "base64").toString("base64url")' "$profile_id")
media="/media/$slug/$avatar"
author_query=$(node -p 'encodeURIComponent(process.argv[1])' "$author")
test "$(curl -s -o /dev/null -w '%{http_code}' "$base_a/blocks/$avatar")" = 404
curl -fsS "$base_a$media" -o "$scratch/fetched.png"
cmp "$scratch/avatar.png" "$scratch/fetched.png"
curl -fsSI "$base_a$media" | grep -iF 'Content-Type: image/png'
post=$(node "$cli" post --data "$scratch/author" --url "$base_a" --text 'A post with a profile' | json_field id)
node ./test/records-fixture.mjs "$base_a" | grep -Fq 'Avatar test <name>'

node "$cli" sync --data "$scratch/b" --url "$base_a"
node "$cli" serve --data "$scratch/b" --port "$port_b" >"$scratch/b.url" &
server_b=$!
await_url "$scratch/b.url"
curl -fsS "$base_b$media" -o "$scratch/peer.png"
cmp "$scratch/avatar.png" "$scratch/peer.png"

replacement=$(node "$cli" profile --data "$scratch/author" --url "$base_a" --name 'New name without photo' --remove-avatar)
test "$(curl -fsS "$base_a/profiles?author=$author_query" | json_field avatar)" = null

kill "$server_a"
wait "$server_a" 2>/dev/null || :
server_a=
curl -fsS "$base_b$media" -o "$scratch/peer-offline.png"
cmp "$scratch/avatar.png" "$scratch/peer-offline.png"
printf 'PASS: the public poll served the signed profile and a peer cached the exact photo.\n'
