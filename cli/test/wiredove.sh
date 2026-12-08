#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top=$cli_root
wiredove=${WIREDOVE_CHECKOUT:-"$top/../../ANapp/shared"}
port=${ANBOT_TEST_WIREDOVE_PORT:-18826}
scratch=$(mktemp -d)
server=
apds_host=
apds_reader=
trap 'for pid in "$server" "$apds_host" "$apds_reader"; do if test -n "$pid"; then kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; fi; done; rm -rf "$scratch"' EXIT
trap 'exit 1' INT TERM
apds=${ANBOT_TEST_APDS_REPO:-"$top/.."}
apds_host_port=${ANBOT_TEST_WIREDOVE_APDS_HOST_PORT:-19141}
apds_reader_port=${ANBOT_TEST_WIREDOVE_APDS_READER_PORT:-19142}
export ANBOT_APDS_ORIGIN="http://127.0.0.1:$apds_host_port"
export WIREDOVE_TEST_READER_APDS="http://127.0.0.1:$apds_reader_port"
env -u APDS_PEER APDS_HOST=127.0.0.1 APDS_PORT="$apds_host_port" APDS_DATA_DIR="$scratch/apds-host" \
  node "$apds/serve-node.mjs" >"$scratch/apds-host.log" 2>&1 &
apds_host=$!
env -u APDS_PEER APDS_HOST=127.0.0.1 APDS_PORT="$apds_reader_port" APDS_DATA_DIR="$scratch/apds-reader" \
  node "$apds/serve-node.mjs" >"$scratch/apds-reader.log" 2>&1 &
apds_reader=$!
for endpoint in "$ANBOT_APDS_ORIGIN" "$WIREDOVE_TEST_READER_APDS"; do
  for attempt in 1 2 3 4 5; do
    if curl -fsS "$endpoint/records" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  curl -fsS "$endpoint/records" >/dev/null
done
git init -q -b main --object-format=sha1 "$scratch/source"
git -C "$scratch/source" -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm Wiredove
node "$top/apds.mjs" publish --data "$scratch/host" --source "$scratch/source" --branch main --port "$port" >/dev/null
node "$top/apds.mjs" serve --data "$scratch/host" --port "$port" > "$scratch/url" &
server=$!
for attempt in 1 2 3 4 5; do
  test ! -s "$scratch/url" || break
  sleep 1
done
cd "$top"
WIREDOVE_CHECKOUT="$wiredove" TEST_ROOT="$scratch" TEST_PORT="$port" node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { initializeStore, loadIdentity, createFsStore, recordPath } from './storage.mjs'
import { createPost, verifySocialRecord } from './social.mjs'
import { createProfile } from './profile.mjs'
import { publishPost, storePost } from './social-store.mjs'
import { pullWiredove, sendWiredove } from './wiredove-sync.mjs'
import { mediaStore } from './media-store.mjs'
import { describeMedia } from './media.mjs'
import { serveWiredoveImage } from './wiredove-image.mjs'
import { renderMarkdown } from './markdown.mjs'

const wiredove = process.env.WIREDOVE_CHECKOUT
const { an } = await import(join(wiredove, 'vendor/anproto/an.js'))
const { default: nacl } = await import(join(wiredove, 'vendor/anproto/lib/nacl-fast-es.js'))
nacl.setPRNG(bytes => crypto.getRandomValues(bytes))
const { yaml } = await import(join(wiredove, 'vendor/apds/yaml.js'))
const { createProtocol } = await import(join(wiredove, 'client/protocol.js'))
const { createWiredoveRelay } = await import(join(wiredove, 'client/relay.js'))
const { loadWiredoveFeed } = await import(join(wiredove, 'client/feed.js'))
const protocol = createProtocol({ an, yaml })
const root = join(process.env.TEST_ROOT, 'host')
const identity = await loadIdentity(root)
const baseURL = 'http://127.0.0.1:' + process.env.TEST_PORT
const relay = createWiredoveRelay({ baseURL })
const first = await publishPost(root, identity, '**first**')
const profile = await createProfile(identity, 'Compatible', null, first)
await storePost(root, profile)
const last = await publishPost(root, identity, 'last')
const chain = await loadWiredoveFeed({ feed: identity.author, relay, protocol })
assert.deepEqual(new Set(chain.map(post => post.id)), new Set([first, profile.id, last]))
assert.equal(chain.find(post => post.id === last).parsed.previous, profile.id)
assert.equal(chain.find(post => post.id === last).parsed.name, 'Compatible')
assert.equal(chain.find(post => post.id === first).parsed.body, '**first**')

const remoteKey = await an.gen()
const remote = await protocol.compose(remoteKey, '**remote**', { name: 'Relay author' })
const bad = await protocol.compose(remoteKey, 'other', { name: 'Relay author' })
assert.deepEqual(await relay.gossip(remote.signature), [remote.contentHash])
await relay.gossip(remote.content)
assert.deepEqual(await relay.gossip(remote.id), [remote.signature])
assert.deepEqual(await relay.gossip(remote.contentHash), [remote.content])
assert.equal((await verifySocialRecord(remote)).text, '**remote**')
await assert.rejects(verifySocialRecord({ ...remote, content: bad.content }))
const next = await protocol.compose(remoteKey, 'next', { previous: remote.id })
await sendWiredove(baseURL, next)
assert.deepEqual(await relay.gossip(next.id), [next.signature])
const png = new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmL8AAAAASUVORK5CYII=', 'base64')])
const item = await describeMedia(png, 'dot.png', 'image/png')
const mediaRecord = await createPost(identity, '', undefined, [item], { previous: last })
const media = mediaStore(root, baseURL)
await media.stage(identity.author, mediaRecord.id, item, png.stream())
assert.equal((await fetch(baseURL + '/blobs/' + item.id)).status, 404)
await media.requireStaged(await verifySocialRecord(mediaRecord))
await storePost(root, mediaRecord)
const block = await fetch(baseURL + '/blobs/' + item.id)
assert.equal(block.status, 200)
const manifest = await block.json()
const chunk = await fetch(baseURL + '/blobs/' + manifest.chunks[0])
assert.deepEqual(await chunk.arrayBuffer(), await png.arrayBuffer())
const remoteImage = await protocol.compose(remoteKey, `![Imported photo](/#${item.id})`)
await storePost(root, remoteImage)
const sources = join(root, 'wiredove-sources')
await mkdir(sources, { recursive: true })
await writeFile(join(sources, recordPath(remoteImage.id)), 'http://127.0.0.1:1')
const imageServer = createServer((request, response) => {
  const params = new URL(request.url, 'http://localhost').searchParams
  return serveWiredoveImage(root, response, params.get('id'), params.get('hash'), baseURL)
})
await new Promise(resolve => imageServer.listen(0, '127.0.0.1', resolve))
try {
  const imageURL = new URL('http://127.0.0.1:' + imageServer.address().port)
  imageURL.search = new URLSearchParams({ id: remoteImage.id, hash: item.id })
  assert.equal((await fetch(imageURL)).status, 200)
  assert.deepEqual(await (await fetch(imageURL)).arrayBuffer(), await png.arrayBuffer())
  imageURL.searchParams.set('hash', manifest.chunks[0])
  assert.equal((await fetch(imageURL)).status, 404)
} finally { await new Promise(resolve => imageServer.close(resolve)) }

const page = await relay.poll(0)
assert.equal(typeof page.nextSince, 'number')
assert(page.messages.includes(remote.signature) && page.messages.includes(remote.content))
assert.deepEqual((await relay.poll(page.nextSince)).messages, [])
const native = await (await fetch(baseURL + '/gossip/poll')).json()
assert(native.records.some(record => record.id === remote.id))
const repo = native.records.find(record => record.content.includes('type: git-repo'))
assert(repo)
const repoIndex = page.messages.indexOf(repo.signature)
assert(repoIndex >= 0)
assert.equal(page.messages[repoIndex + 1], repo.content)
assert.deepEqual(await relay.gossip(repo.id), [repo.signature])
assert.deepEqual(await relay.gossip(await an.hash(repo.content)), [repo.content])

const reader = join(process.env.TEST_ROOT, 'reader')
initializeStore(reader, process.env.TEST_ROOT)
const hostApds = process.env.ANBOT_APDS_ORIGIN
process.env.ANBOT_APDS_ORIGIN = process.env.WIREDOVE_TEST_READER_APDS
const store = createFsStore(reader)
process.env.ANBOT_APDS_ORIGIN = hostApds
const result = await pullWiredove(store, baseURL, { follows: new Set([remote.author]) })
assert.equal(result.posts, 3)
assert.deepEqual(result.gaps, [])
assert.equal(await store.getSelection(), undefined)
const stored = JSON.parse(new TextDecoder().decode(await store.getPost(remote.id)))
assert.equal(stored.content, remote.content)
assert.equal(stored.signature, remote.signature)
assert.equal(await store.getPost(first), undefined)

const legacyImage = 'data:image/png;base64,' + Buffer.from(await png.arrayBuffer()).toString('base64')
const legacyHash = await an.hash(legacyImage)
const legacyProfile = await protocol.compose(remoteKey, '', { name: 'Relay author', image: legacyHash })
await storePost(root, legacyProfile)
let upstreamImage = legacyImage + 'A'
const legacyRelay = createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ messages: [upstreamImage] }))
})
await new Promise(resolve => legacyRelay.listen(0, '127.0.0.1', resolve))
try {
  assert.deepEqual(await relay.gossip(legacyHash), [])
  await writeFile(join(sources, recordPath(legacyProfile.id)), 'http://127.0.0.1:' + legacyRelay.address().port)
  assert.deepEqual(await relay.gossip(legacyHash), [])
  upstreamImage = legacyImage
  assert.deepEqual(await relay.gossip(legacyHash), [legacyImage])
} finally { await new Promise(resolve => legacyRelay.close(resolve)) }

const reply = await createPost(identity, 'reply', remote.id, undefined, { replyAuthor: remote.author })
const parsed = (await protocol.verify(reply.signature, reply.content)).parsed
assert.equal(parsed.reply, remote.id)
assert.equal(parsed.replyto, remote.author)
const rendered = renderMarkdown('**safe** <img src=x onerror=alert(1)> [bad](javascript:alert%281%29)',
  () => undefined)
assert(rendered.includes('<strong>safe</strong>'))
assert(!rendered.includes('<img') && !rendered.includes('href='))
const attributionRoot = join(process.env.TEST_ROOT, 'attribution')
initializeStore(attributionRoot, process.env.TEST_ROOT)
const attributionIdentity = await loadIdentity(attributionRoot, true)
const image = '/#' + 'a'.repeat(43)
const imported = await createPost(attributionIdentity, 'A post with attribution before setting up a profile',
  undefined, undefined, { name: 'Author name', image })
await storePost(attributionRoot, imported)
const child = await publishPost(attributionRoot, attributionIdentity, 'Post after import')
const response = await publishPost(attributionRoot, attributionIdentity, 'Reply after import', child)
for (const id of [child, response]) {
  const stored = await createFsStore(attributionRoot).getPost(id)
  const { name, image: repeatedImage } = await verifySocialRecord(JSON.parse(new TextDecoder().decode(stored)))
  assert.equal(name, 'Author name')
  assert.equal(repeatedImage, image)
}
console.log('PASS: Wiredove clients read ANBot chains and exchange the original signed messages.')
JS
