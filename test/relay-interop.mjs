import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { readRecordSyncPage } from '../lib/record-sync.js'
import { an } from '../lib/an.js'
import { encode, decode } from '../lib/base64.js'
import nacl from '../lib/nacl-fast-es.js'

async function waitFor(check, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await check()
    if (result) return result
    await delay(50)
  }
  assert.fail(description)
}

async function launch(t, runtime, env) {
  const child = runtime === 'node'
    ? spawn(process.execPath, ['serve-node.mjs'], { env })
    : spawn('deno', ['run', '--no-lock', '-A', 'serve.js'], { env })
  let output = ''
  let failure
  const stop = () => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null || failure) return resolve()
    child.once('exit', resolve)
    child.kill('SIGTERM')
  })
  t.after(stop)
  child.on('error', error => { failure = error })
  child.stdout.on('data', text => { output += text })
  child.stderr.on('data', text => { output += text })
  const { port, publicKey } = await waitFor(() => {
    if (failure) throw failure
    if (child.exitCode !== null) assert.fail(output)
    const port = output.match(/listening on (?:http:\/\/)?127\.0\.0\.1:(\d+)/i)?.[1]
    const publicKey = output.match(/pubkey: (\S+)/)?.[1]
    return port && publicKey && { port, publicKey }
  }, `${runtime} did not start`)
  return { http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}`, publicKey, stop, logs: () => output, connected: () => output.includes('CONNECTED!') }
}

async function record(keypair, label) {
  let body = label
  let hash = await an.hash(body)
  // Exercise slash-containing hashes in the shared blob route and Node store.
  while (!hash.includes('/')) {
    body += '!'
    hash = await an.hash(body)
  }
  return { body, hash, signature: await an.sign(hash, keypair) }
}

async function publish(relay, ...messages) {
  for (const body of messages) {
    const response = await fetch(relay.http + '/gossip', { method: 'POST', body })
    assert.equal(response.status, 200)
    await response.json()
  }
}

async function verify(relay, { body, hash, signature }) {
  await waitFor(async () => {
    const response = await fetch(relay.http + '/records/sync?id=' + encodeURIComponent(await an.hash(signature)))
    assert.equal(response.status, 200)
    const { records } = await response.json()
    return records.some(record => record.signature === signature && record.content === body)
  }, `record did not reach ${relay.http}`)
  const blob = await fetch(relay.http + '/blobs/' + encodeURIComponent(hash))
  assert.equal(blob.status, 200)
  assert.equal(await blob.text(), body)
  const timeline = await fetch(relay.http + '/all')
  assert.ok((await timeline.json()).some(item => item.sig === signature && item.text === body))
}

for (const [first, second] of [['deno', 'node'], ['node', 'deno']]) {
  test(`${second} dials ${first} and both replicate signed records`, { timeout: 30000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'apds-interop-'))
    const env = {
      ...process.env,
      APDS_DATA_DIR: directory,
      APDS_HOST: '127.0.0.1',
      APDS_PORT: '0',
      APDS_NAMESPACE: 'apds-interop-' + randomUUID(),
      APDS_PEER: ''
    }
    try {
      const listener = await launch(t, first, env)
      const keypair = await an.gen()
      const fromListener = await record(keypair, first + ' payload')
      const fromDialer = await record(keypair, second + ' payload')
      // The receiving relay must fetch this blob by hash after the signature arrives.
      await publish(listener, fromListener.body)
      const dialer = await launch(t, second, { ...env, APDS_PEER: listener.ws })
      await waitFor(() => listener.connected() && dialer.connected(), 'peers did not connect')
      await publish(listener, fromListener.signature)
      await verify(dialer, fromListener)
      await publish(dialer, fromDialer.body, fromDialer.signature)
      await verify(listener, fromDialer)
      for (const relay of [listener, dialer]) {
        await new Promise((resolve, reject) => {
          const socket = new WebSocket(relay.ws + '/unused-publisher', { handshakeTimeout: 3000 })
          socket.once('error', reject)
          socket.once('open', () => {
            socket.close()
            reject(Error('Unknown path accepted a WebSocket upgrade'))
          })
          socket.once('unexpected-response', (_request, response) => {
            response.resume()
            if (response.statusCode === 404) resolve()
            else reject(Error('Expected HTTP 404, got ' + response.statusCode))
          })
        })
        const preflight = await fetch(relay.http + '/gossip', { method: 'OPTIONS' })
        assert.equal(preflight.status, 204)
        assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
        const share = await fetch(relay.http + '/share')
        assert.equal(share.status, 200)
        assert.match(share.headers.get('content-type'), /^text\/html/)
        await share.text()
      }
      const node = first === 'node' ? listener : dialer
      const deno = first === 'deno' ? listener : dialer
      await deno.stop()
      await node.stop()
      const reopened = await launch(t, 'node', env)
      assert.equal(reopened.publicKey, node.publicKey)
      await verify(reopened, fromListener)
      await verify(reopened, fromDialer)
      await reopened.stop()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}


test('Node relay retries a peer that is offline at startup', { timeout: 15000 }, async t => {
  const reserved = createServer()
  await new Promise(resolve => reserved.listen(0, '127.0.0.1', resolve))
  const { port } = reserved.address()
  await new Promise(resolve => reserved.close(resolve))
  const directory = await mkdtemp(join(tmpdir(), 'apds-reconnect-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = { ...process.env, APDS_HOST: '127.0.0.1', APDS_GIT_REPOS: '' }
  const dialer = await launch(t, 'node', {
    ...env, APDS_DATA_DIR: join(directory, 'dialer'), APDS_PORT: '0',
    APDS_PEER: `ws://127.0.0.1:${port}`
  })
  await waitFor(() => dialer.logs().includes('Retrying in 1s'), 'missing retry diagnostic')
  assert.match(dialer.logs(), /WebSocket handshake failed for ws:\/\/127\.0\.0\.1:/)
  assert.equal(dialer.connected(), false)
  const listener = await launch(t, 'node', {
    ...env, APDS_DATA_DIR: join(directory, 'listener'), APDS_PORT: String(port), APDS_PEER: ''
  })
  await waitFor(() => listener.connected() && dialer.connected(), 'peer did not reconnect')
  assert.match(dialer.logs(), /CONNECTED! upstream peer/)
  const item = await record(await an.gen(), 'signed after reconnect')
  await publish(listener, item.body, item.signature)
  await verify(dialer, item)
  await dialer.stop()
  await listener.stop()
})

test('record inventory resumes after restart and includes late records', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'apds-records-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = { ...process.env, APDS_HOST: '127.0.0.1', APDS_PORT: '0',
    APDS_DATA_DIR: directory, APDS_PEER: '', APDS_GIT_REPOS: '' }
  let server = await launch(t, 'node', env)
  const key = await an.gen()
  async function signed(content, timestamp) {
    const message = new TextEncoder().encode(String(timestamp) + await an.hash(content))
    const signature = key.slice(0, 44) + encode(nacl.sign(message, decode(key.slice(44))))
    return { id: await an.hash(signature), signature, content }
  }
  const timestamp = 1700000000000
  const records = []
  for (let index = 0; index < 101; index++) records.push(await signed('Record ' + index, timestamp))
  const late = await signed('Late record', timestamp - 3600000)
  assert.equal((await an.open(records[100].signature)).slice(0, 13), String(timestamp))

  for (const item of records) {
    const response = await fetch(server.http + '/records', { method: 'POST', body: JSON.stringify(item) })
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { id: item.id, saved: true })
  }
  const read = cursor => readRecordSyncPage(async params => (await (await fetch(server.http + '/records/sync?' + params)).json()), cursor)
  const first = await read()
  assert.deepEqual(first.records, records.slice(0, 100))
  assert.equal(first.more, true)
  await publish(server, late.signature)
  const second = await read(first.cursor)
  assert.deepEqual(second.records, records.slice(100))
  assert.equal(second.more, false)
  await server.stop()
  server = await launch(t, 'node', env)
  await publish(server, late.content)
  // The opaque cursor may reset across restart; replay safely and reach the late body.
  let resumed = await read(second.cursor)
  const replay = [...resumed.records]
  while (resumed.more) {
    resumed = await read(resumed.cursor)
    replay.push(...resumed.records)
  }
  assert.ok(replay.some(record => record.id === late.id))
  const lookup = await fetch(server.http + '/records/sync?id=' + encodeURIComponent(late.id))
  assert.deepEqual((await lookup.json()).records, [late])
  assert.equal((await fetch(server.http + '/records')).status, 405)
  assert.equal((await fetch(server.http + '/records/' + encodeURIComponent(late.id))).status, 404)
  assert.equal((await fetch(server.http + '/gossip/poll?since=0')).status, 404)
  const duplicate = await fetch(server.http + '/records', { method: 'POST', body: JSON.stringify(late) })
  assert.equal(duplicate.status, 200)
  const denied = await fetch(server.http + '/records', {
    method: 'POST', headers: { origin: 'https://example.com' }, body: JSON.stringify(late)
  })
  assert.equal(denied.status, 403)
  await server.stop()
})


test('head discovery returns one latest signed record per author without history', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'apds-heads-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const relay = await launch(t, 'node', { ...process.env, APDS_HOST: '127.0.0.1', APDS_PORT: '0', APDS_DATA_DIR: directory, APDS_PEER: '', APDS_GIT_REPOS: '' })
  const a = await an.gen()
  const b = await an.gen()
  async function signed(key, content, timestamp) {
    const message = new TextEncoder().encode(String(timestamp) + await an.hash(content))
    const signature = key.slice(0, 44) + encode(nacl.sign(message, decode(key.slice(44))))
    return { content, signature, id: await an.hash(signature) }
  }
  const old = await signed(a, 'older', 1700000000000)
  const latest = await signed(a, 'newer', 1700000000001)
  const other = await signed(b, 'other', 1700000000002)
  for (const item of [old, latest, other]) await publish(relay, item.content, item.signature)
  const response = await fetch(relay.http + '/gossip/heads')
  assert.equal(response.status, 200)
  const { heads } = await response.json()
  assert.deepEqual(new Set(heads.map(head => head.id)), new Set([latest.id, other.id]))
  assert.ok(heads.every(head => !('content' in head) && !('signature' in head)))
  await relay.stop()
})


test('fresh node replicates complete records and recovers a late predecessor on restart', { timeout: 30000 }, async t => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'apds-replicate-source-'))
  const freshDir = await mkdtemp(join(tmpdir(), 'apds-replicate-fresh-'))
  t.after(() => rm(sourceDir, { recursive: true, force: true }))
  t.after(() => rm(freshDir, { recursive: true, force: true }))
  const source = await launch(t, 'node', { ...process.env, APDS_HOST: '127.0.0.1', APDS_PORT: '0', APDS_DATA_DIR: sourceDir, APDS_PEER: '', APDS_GIT_REPOS: '' })
  const a = await an.gen()
  const b = await an.gen()
  async function signed(key, content, timestamp) {
    const message = new TextEncoder().encode(String(timestamp) + await an.hash(content))
    const signature = key.slice(0, 44) + encode(nacl.sign(message, decode(key.slice(44))))
    return { content, signature, id: await an.hash(signature) }
  }
  const old = await signed(a, '---\nname: A\n---\nolder post', 1700000000000)
  const latest = await signed(a, `---\nname: A\nprevious: ${old.id}\n---\nlatest post`, 1700000000001)
  const other = await signed(b, '---\nname: B\n---\nother author', 1700000000002)
  const repository = await signed(b, '---\nanbot: 1\ntype: git-repo\nname: shared-sync-fixture\n---\n', 1700000000003)
  const photo = await signed(a, '---\nname: A\n---\nPhoto ![image](/#' + 'a'.repeat(43) + ')', 1699999999999)
  for (const item of [latest, other, repository, photo]) await publish(source, item.content, item.signature)
  // The peer already has the head but not its older predecessor.
  const fresh = await launch(t, 'node', { ...process.env, APDS_HOST: '127.0.0.1', APDS_PORT: '0', APDS_DATA_DIR: freshDir, APDS_PEER: source.ws, APDS_GIT_REPOS: '' })
  await waitFor(async () => {
    const params = new URLSearchParams()
    for (const item of [latest, other, repository, photo]) params.append('id', item.id)
    const { records } = await (await fetch(fresh.http + '/records/sync?' + params)).json()
    return [latest, other, repository, photo].every(item =>
      records.some(record => record.signature === item.signature && record.content === item.content))
  }, 'fresh node did not replicate heads')
  const inventory = await (await fetch(fresh.http + '/records/sync')).json()
  assert.deepEqual(new Set(inventory.ids), new Set([latest.id, other.id, repository.id, photo.id]))
  const exact = await (await fetch(fresh.http + '/records/sync?' + new URLSearchParams({ id: repository.id }))).json()
  assert.deepEqual(exact.records, [repository])
  await fresh.stop()
  await publish(source, old.content, old.signature)
  const resumed = await launch(t, 'node', { ...process.env, APDS_HOST: '127.0.0.1', APDS_PORT: '0', APDS_DATA_DIR: freshDir, APDS_PEER: source.ws, APDS_GIT_REPOS: '' })
  await waitFor(async () => {
    const response = await fetch(resumed.http + '/records/sync?id=' + encodeURIComponent(old.id))
    const { records } = await response.json()
    return records?.some(record => record.id === old.id && record.signature === old.signature && record.content === old.content)
  }, 'previously missed older signed record was not recovered')
  await resumed.stop()
  await source.stop()
})


test('Node relay shuts down cleanly with peering disabled', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'apds-shutdown-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const child = spawn(process.execPath, ['serve-node.mjs'], { env: {
    ...process.env, APDS_DATA_DIR: directory, APDS_HOST: '127.0.0.1', APDS_PORT: '0', APDS_PEER: '', APDS_GIT_REPOS: ''
  } })
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
  let output = ''
  child.stdout.on('data', text => { output += text })
  child.stderr.on('data', text => { output += text })
  await waitFor(() => output.includes('APDS Node listening'), 'relay did not start')
  await waitFor(() => output.includes('[peer] Offline mode'), 'missing offline status')
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  child.kill('SIGTERM')
  assert.deepEqual(await exit, { code: 0, signal: null }, output)
})
