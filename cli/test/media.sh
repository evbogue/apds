#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

cli=$cli_root/apds.mjs
scratch=$(mktemp -d)
port_a=${ANBOT_TEST_MEDIA_PORT_A:-18823}
port_b=${ANBOT_TEST_MEDIA_PORT_B:-18824}
server_a=
server_b=
apds_a=
apds_b=
apds_checkout=${ANBOT_TEST_APDS_REPO:-"$(dirname "$cli")/.."}
apds_port_a=${ANBOT_TEST_MEDIA_APDS_PORT_A:-19031}
apds_port_b=${ANBOT_TEST_MEDIA_APDS_PORT_B:-19032}
cleanup() {
  for pid in "$server_a" "$server_b" "$apds_a" "$apds_b"; do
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

field() {
  node -pe 'JSON.parse(require("node:fs").readFileSync(0))[process.argv[1]]' "$1"
}

node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { blockId, chunkSize, createManifest, splitChunks, validateManifest } from './core.mjs'
// Expected IDs from Wiredove's AndFS implementation.
const vectors = [
  [0, 'vRaXVAn3jAObGtr1C4nBW0Jo7O76p2D0sVDQzhfz-go'],
  [1, 'bAmSyGnUxMtlEFJAw6N6AwWQClOnp5LpWIpJWOydM3A'],
  [chunkSize, '8148oDPrwSxs1LyPTv_RHNNaHfuuc8Ah5xmfYD3zTJw'],
  [chunkSize + 1, 'ZjItGCmec_ktDAuRVtjnL84Chtkj5xioTOnPYlNn56U'],
  [600000, 'mh8xDfGbgIt9grUnb6L5moqLkRztfhnCYkVgpT4wh_I']
]
for (const [size, expected] of vectors) {
  const input = Uint8Array.from({ length: size }, (_, i) => (i * 73 + 19) % 251)
  const hashes = await Promise.all(splitChunks(input).map(blockId))
  const manifest = createManifest(size, hashes)
  assert.equal(await blockId(manifest), expected)
  assert.deepEqual(validateManifest(manifest).chunks, hashes)
}
assert.throws(() => validateManifest(createManifest(1, ['invalid'])))
JS

export ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_port_a"
replica_apds="http://127.0.0.1:$apds_port_b"
env -u APDS_PEER APDS_HOST=127.0.0.1 APDS_PORT="$apds_port_a" APDS_DATA_DIR="$scratch/apds-a" \
  node "$apds_checkout/serve-node.mjs" >"$scratch/apds-a.log" 2>&1 &
apds_a=$!
env -u APDS_PEER APDS_HOST=127.0.0.1 APDS_PORT="$apds_port_b" APDS_DATA_DIR="$scratch/apds-b" \
  node "$apds_checkout/serve-node.mjs" >"$scratch/apds-b.log" 2>&1 &
apds_b=$!
for endpoint in "$ANBOT_APDS_ORIGIN" "$replica_apds"; do
  for attempt in 1 2 3 4 5; do
    if curl -fsS "$endpoint/records/sync" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  curl -fsS "$endpoint/records/sync" >/dev/null
done

git init -q -b main --object-format=sha1 "$scratch/source"
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m Initial
base_a="http://127.0.0.1:$port_a"
base_b="http://127.0.0.1:$port_b"
node "$cli" publish --data "$scratch/a" --source "$scratch/source" --branch main --port "$port_a" >/dev/null
node "$cli" identity --data "$scratch/author" >/dev/null
node "$cli" serve --data "$scratch/a" --port "$port_a" >"$scratch/a.url" &
server_a=$!
await_url "$scratch/a.url"

node --input-type=module - "$scratch" <<'JS'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const path = process.argv[2]
writeFileSync(join(path, 'photo.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=', 'base64'))
const frames = 160000
const wav = Buffer.alloc(44 + 2 * frames)
wav.write('RIFF', 0)
wav.writeUInt32LE(wav.length - 8, 4)
wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(16000, 24)
wav.writeUInt32LE(32000, 28)
wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34)
wav.write('data', 36)
wav.writeUInt32LE(2 * frames, 40)
for (let i = 0; i < frames; i++) wav.writeInt16LE((i * 101) % 24000 - 12000, 44 + i * 2)
writeFileSync(join(path, 'audio.wav'), wav)
JS

post=$(node "$cli" post --data "$scratch/author" --url "$base_a" --media "$scratch/photo.png" --media "$scratch/audio.wav")
test "$(printf '%s' "$post" | field status)" = published
id=$(printf '%s' "$post" | field id)
slug=$(node -p 'Buffer.from(process.argv[1], "base64").toString("base64url")' "$id")
curl -fsSG "$base_a/raw" --data-urlencode "post=$id" >"$scratch/record.json"
read_media() {
  node --input-type=module -e '
    import {readFileSync} from "node:fs"
    import {yaml} from "./vendor/apds/yaml.js"
    const {content} = JSON.parse(readFileSync(process.argv[1], "utf8"))
    console.log((await yaml.parse(content)).anbot_media[Number(process.argv[2])].id)
  ' "$scratch/record.json" "$1"
}
photo=$(read_media 0)
audio=$(read_media 1)
node "$cli" media --data "$scratch/a" --id "$id" >"$scratch/review.png"
cmp "$scratch/review.png" "$scratch/photo.png"
node "$cli" post --data "$scratch/author" --url "$base_a" --id "$id" | grep -F '"published"'
curl -fsS "$base_a/media/$slug/$photo" >"$scratch/public.png"
cmp "$scratch/photo.png" "$scratch/public.png"

ANBOT_APDS_ORIGIN="$replica_apds" node "$cli" sync --data "$scratch/b" --url "$base_a"
ANBOT_APDS_ORIGIN="$replica_apds" node "$cli" serve --data "$scratch/b" --port "$port_b" >"$scratch/b.url" &
server_b=$!
await_url "$scratch/b.url"
test ! -d "$scratch/b/attachments"
test -s "$scratch/apds-a/andfs-blocks/$audio"
mv "$scratch/a/attachments" "$scratch/a/staged-backup"
second=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).chunks[1]' "$scratch/apds-a/andfs-blocks/$audio")
second_block="$scratch/apds-a/andfs-blocks/$second"
cp "$second_block" "$scratch/second-chunk"
printf 'corrupt' >"$second_block"
test "$(curl -s -o /dev/null -w '%{http_code}' -H 'Range: bytes=-12' "$base_b/media/$slug/$audio")" = 503
test ! -e "$scratch/apds-b/andfs-blocks/$second"
cp "$scratch/second-chunk" "$second_block"
curl -fsS -H 'Range: bytes=262140-262150' -D "$scratch/headers" "$base_b/media/$slug/$audio" >"$scratch/range"
grep -iF 'Content-Range: bytes 262140-262150/320044' "$scratch/headers"
curl -fsS -H 'Range: bytes=-12' "$base_b/media/$slug/$audio" >"$scratch/suffix"
curl -fsS -H 'Range: bytes=320000-' "$base_b/media/$slug/$audio" >"$scratch/open"
test "$(curl -s -o /dev/null -w '%{http_code}' -H 'Range: bytes=320044-' "$base_b/media/$slug/$audio")" = 416
node --input-type=module - "$scratch" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const read = name => readFileSync(join(process.argv[2], name))
const audio = read('audio.wav')
assert.deepEqual(read('range'), audio.subarray(262140, 262151))
assert.deepEqual(read('suffix'), audio.subarray(-12))
assert.deepEqual(read('open'), audio.subarray(320000))
JS

node --input-type=module - "$base_a" "$scratch" <<'JS'
import assert from 'node:assert/strict'
import { openAsBlob } from 'node:fs'
import { join } from 'node:path'
import { describeMedia, uploadMedia } from './media.mjs'
import { createPost } from './social.mjs'
import { loadIdentity } from './storage.mjs'
const [, , origin, scratch] = process.argv
const identity = await loadIdentity(join(scratch, 'author'))
const file = await openAsBlob(join(scratch, 'audio.wav'))
const item = await describeMedia(file, 'audio.wav', 'audio/wav')
const record = await createPost(identity, 'Interrupted upload fixture', undefined, [item])
const submit = () => fetch(origin + '/posts', { method: 'POST',
  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record) })
await assert.rejects(uploadMedia(identity, record, item, file.slice(0, 22), origin))
assert.equal((await submit()).status, 422)
await uploadMedia(identity, record, item, file, origin)
assert.equal((await submit()).status, 201)
assert.equal((await submit()).status, 200)
JS

kill "$server_a"
wait "$server_a" 2>/dev/null || :
server_a=
curl -fsS "$base_b/media/$slug/$audio" >"$scratch/offline.wav"
cmp "$scratch/audio.wav" "$scratch/offline.wav"
printf 'PASS: private staging, signed retry, verified peer ranges, and durable APDS media.\n'
