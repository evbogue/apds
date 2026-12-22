import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openAndfsBlocks } from '../lib/andfs-blocks.mjs'

test('block jobs survive restart and concurrent consumers share a verified delivery', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'apds-shared-block-queue-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const bytes = Buffer.from('shared content')
  const hash = createHash('sha256').update(bytes).digest('base64url')
  const path = 'http://localhost/andfs/blocks/' + hash
  let blocks = openAndfsBlocks(directory)
  assert.equal((await blocks(new Request(path, { method: 'POST' }), false)).status, 403)
  assert.equal((await blocks(new Request(path, { method: 'POST' }), true)).status, 202)
  assert.deepEqual(await readdir(join(directory, 'block-queue')), [hash])

  blocks = openAndfsBlocks(directory)
  let failedCalls = 0, deliveryCalls = 0
  const a = blocks.fetchBlock(hash, [async () => {
    failedCalls++
    return Buffer.from('corrupt')
  }])
  const b = blocks.fetchBlock(hash, [async () => {
    deliveryCalls++
    return bytes
  }])
  assert.deepEqual(await Promise.all([a, b]), [bytes, bytes])
  assert.equal(failedCalls, 1)
  assert.equal(deliveryCalls, 1)
  assert.deepEqual(await readdir(join(directory, 'block-queue')), [])
  assert.deepEqual(Buffer.from(await (await blocks(new Request(path), true)).arrayBuffer()), bytes)
})

test('expired failed requests yield background slots to later blocks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'apds-fair-queue-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const blocks = openAndfsBlocks(directory)
  const bytes = Buffer.from('later')
  const digest = data => createHash('sha256').update(data).digest('base64url')
  const target = digest(bytes)
  for (let i = 0; i < 6; i++) blocks.enqueueBlock(digest(String(i)))
  blocks.enqueueBlock(target)
  const provider = async hash => {
    if (hash === target) return bytes
    throw Error('offline')
  }
  await blocks.retryQueued([provider])
  assert.equal(blocks.readLocal(target), undefined)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 6000)
  await blocks.retryQueued([provider])
  assert.deepEqual(Buffer.from(blocks.readLocal(target)), bytes)
})
