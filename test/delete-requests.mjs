import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { an } from '../lib/an.js'
import { parseDeleteRequests } from '../lib/delete-requests.js'

async function launch(t, env) {
  const child = spawn(process.execPath, ['serve-node.mjs'], {
    env: { PATH: process.env.PATH, APDS_PORT: '0', APDS_REPLICATE_MS: '200', ...env },
  })
  let output = ''
  child.stdout.on('data', text => { output += text })
  child.stderr.on('data', text => { output += text })
  const stop = () => new Promise(resolve => {
    if (child.exitCode !== null) return resolve()
    child.once('exit', resolve)
    child.kill('SIGTERM')
  })
  t.after(stop)
  for (let attempt = 0; attempt < 200; attempt++) {
    const port = output.match(/listening on 127\.0\.0\.1:(\d+)/)?.[1]
    if (port) return { origin: 'http://127.0.0.1:' + port, stop }
    if (child.exitCode !== null) break
    await delay(50)
  }
  throw Error(output)
}

async function signed(content) {
  const signature = await an.sign(await an.hash(content), await an.gen())
  return { id: await an.hash(signature), signature, content }
}
const post = (origin, record) => fetch(origin + '/records', { method: 'POST', body: JSON.stringify(record) })
const ids = async origin => (await (await fetch(origin + '/records/sync')).json()).ids
const get = (origin, path) => fetch(origin + path).then(response => response.text())

test('a relay deletes listed records, refuses them and publishes the request', async t => {
  const root = await mkdtemp(join(tmpdir(), 'apds-delete-requests-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'requests.json')
  const spam = await signed('duplicate')
  const twin = await signed('duplicate')
  const alone = await signed('only spam uses this body')
  const kept = await signed('a real post')
  const listed = [spam.id, alone.id]
  await writeFile(file, JSON.stringify({ requests: [{ reason: 'Accidental', ids: listed }] }))

  const data = join(root, 'relay')
  const before = await launch(t, { APDS_DATA_DIR: data })
  for (const record of [spam, twin, alone, kept]) assert.equal((await post(before.origin, record)).status, 201)
  assert.deepEqual((await (await fetch(before.origin + '/delete-requests')).json()).requests, [])
  await before.stop()

  // Another relay still holds everything and keeps offering it.
  const source = await launch(t, { APDS_DATA_DIR: join(root, 'source') })
  const late = await signed('replication canary')
  for (const record of [spam, alone, late]) assert.equal((await post(source.origin, record)).status, 201)

  const settings = { APDS_DATA_DIR: data, APDS_DELETE_REQUESTS: file, APDS_PEER: source.origin.replace('http', 'ws') }
  const relay = await launch(t, settings)
  const response = await fetch(relay.origin + '/delete-requests')
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.deepEqual(await response.json(), { version: 1, requests: [{ reason: 'Accidental', ids: listed }] })
  assert.equal((await fetch(relay.origin + '/delete-requests', { method: 'POST', body: '{}' })).status, 405)

  for (let attempt = 0; attempt < 100 && !(await ids(relay.origin)).includes(late.id); attempt++) await delay(50)
  async function check(origin) {
    assert.deepEqual(new Set(await ids(origin)), new Set([twin.id, kept.id, late.id]))
    const all = JSON.parse(await get(origin, '/all'))
    assert.ok(!all.some(row => listed.includes(row.hash)))
    for (const id of listed) assert.equal((await fetch(origin + '/blobs/' + encodeURIComponent(id))).status, 404)
    assert.equal((await fetch(origin + '/blobs/' + encodeURIComponent(await an.hash(alone.content)))).status, 404)
    assert.equal(await get(origin, '/blobs/' + encodeURIComponent(await an.hash(twin.content))), 'duplicate')
  }
  await check(relay.origin)

  assert.equal((await post(relay.origin, spam)).status, 410)
  // Legacy gossip sends the body first, then the signature.
  for (const body of [alone.content, alone.signature]) {
    assert.equal((await fetch(relay.origin + '/gossip', { method: 'POST', body })).status, 200)
  }
  await check(relay.origin)
  await relay.stop()
  await check((await launch(t, settings)).origin)
})

test('malformed request files are rejected', async () => {
  const id = 'A'.repeat(43) + '='
  for (const requests of [undefined, [{ ids: [], reason: 'x' }], [{ ids: ['short'], reason: 'x' }],
    [{ ids: [id] }], [{ ids: [id], reason: ' ' }], [null]]) {
    assert.throws(() => parseDeleteRequests(JSON.stringify({ requests })))
  }
  const [request] = parseDeleteRequests(await readFile(new URL('../delete-requests.json', import.meta.url), 'utf8'))
  assert.equal(request.ids.length, 6)
})
