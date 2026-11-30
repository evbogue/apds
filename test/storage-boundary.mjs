import assert from 'node:assert/strict'
import { test } from 'node:test'
import { partitionStore } from '../lib/partition-store.js'
import { createRelay } from '../relay-server.js'

const memory = initial => {
  const data = new Map(Object.entries(initial ?? {}))
  return { data, get: key => data.get(key), put: (key, value) => data.set(key, value), rm: key => data.delete(key), clear: () => data.clear() }
}

test('private state migrates separately and cannot reappear after deletion', async () => {
  const legacy = memory({ keypair: 'fake-private-key', hashlog: '[]' })
  const privateStore = memory()
  const store = partitionStore(legacy, privateStore)
  assert.equal(await store.get('keypair'), 'fake-private-key')
  assert.equal(privateStore.data.get('keypair'), 'fake-private-key')
  assert.equal(legacy.data.has('keypair'), false)
  await store.rm('keypair')
  assert.equal(await store.get('keypair'), undefined)
})

test('public directory and gossip do not fall through to private keys', async t => {
  const secret = 'fake-private-value'
  const apds = {
    start: async () => {}, pubkey: async () => 'public',
    get: async () => secret, getPublic: async () => undefined,
    ensureOpenLog: async () => {}, query: async () => [], getLatest: async () => undefined
  }
  const relay = await createRelay({ apds, serveStatic: async () => new Response('Not found', { status: 404 }) })
  t.after(() => relay.stop())
  for (const path of ['/keypair', '/hashlog', '/blobs/keypair']) {
    const response = await relay.handle(new Request('http://localhost' + path))
    assert.notEqual(await response.text(), secret)
    assert.ok(response.status >= 400)
  }
})
