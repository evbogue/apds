import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { an } from '../lib/an.js'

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
  return { http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}`, publicKey, stop, connected: () => output.includes('CONNECTED!') }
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
    const response = await fetch(relay.http + '/gossip/poll?since=0')
    assert.equal(response.status, 200)
    const { messages, nextSince } = await response.json()
    return nextSince > 0 && messages.includes(signature) && messages.includes(body)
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
  await delay(300)
  const listener = await launch(t, 'node', {
    ...env, APDS_DATA_DIR: join(directory, 'listener'), APDS_PORT: String(port), APDS_PEER: ''
  })
  await waitFor(() => listener.connected() && dialer.connected(), 'peer did not reconnect')
  const item = await record(await an.gen(), 'signed after reconnect')
  await publish(listener, item.body, item.signature)
  await verify(dialer, item)
  await dialer.stop()
  await listener.stop()
})
