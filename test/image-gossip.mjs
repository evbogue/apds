import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitGossip } from '../lib/git-gossip.mjs'
import { openDirectoryStore } from '../lib/durable-node.mjs'
import { openAndfsBlocks } from '../lib/andfs-blocks.mjs'

test('offline or corrupt peers leave images pending without storing bad blocks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apds-image-invalid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const id = createHash('sha256').update('expected manifest').digest('base64url')
  const apds = {
    ensureOpenLog: async () => {},
    query: async () => [{ hash: 'record-id', author: Buffer.alloc(32).toString('base64'), text: 'fixture' }],
    parseYaml: async () => ({ body: `![test](/#${id})` }),
  }
  const blocks = openAndfsBlocks(dir)
  let metadataWrites = 0
  const gossip = createGitGossip({ apds, blocks, repositories: [],
    media: async () => { metadataWrites++; return new Response(null, { status: 201 }) },
    imageJobs: openDirectoryStore(join(dir, 'image-jobs')) })
  await gossip.scanImages(new Set())
  assert.equal(gossip.imageStatus().pending, 1)
  const peer = { readyState: 1, send(frame) {
    const hash = Buffer.from(frame).toString('ascii', 6, 49)
    queueMicrotask(() => void gossip.receive(Buffer.concat([Buffer.from('AFS1BK' + hash), Buffer.from('corrupt')]), peer))
  } }
  await gossip.scanImages(new Set([peer]))
  assert.equal(gossip.imageStatus().retrying, 1)
  assert.equal((await blocks(new Request('http://localhost/andfs/blocks/' + id), false)).status, 404)
  assert.equal(metadataWrites, 0)
})

test('a stalled Git scan does not prevent image discovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apds-image-scheduling-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const id = createHash('sha256').update('image').digest('base64url')
  let calls = 0
  const apds = {
    ensureOpenLog: () => ++calls === 1 ? new Promise(() => {}) : Promise.resolve(),
    query: async () => [{ hash: 'record', author: Buffer.alloc(32).toString('base64'), text: 'fixture' }],
    parseYaml: async () => ({ body: `![test](/#${id})` }),
  }
  const gossip = createGitGossip({ apds, blocks: openAndfsBlocks(dir), repositories: ['A'.repeat(43)],
    media: async () => new Response(null), imageJobs: openDirectoryStore(join(dir, 'jobs')) })
  void gossip.scan(new Set([{ readyState: 1 }]))
  await gossip.scanImages(new Set())
  assert.equal(gossip.imageStatus().pending, 1)
})

test('signed audio attachments use the shared AndFS block queue', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apds-attachment-queue-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const data = Buffer.from('OggS fixture')
  const hash = bytes => createHash('sha256').update(bytes).digest('base64url')
  const chunk = hash(data)
  const manifest = Buffer.from(JSON.stringify({ andfs: 1, chunkSize: 256 * 1024, size: data.length, chunks: [chunk] }))
  const id = hash(manifest)
  const author = Buffer.alloc(32).toString('base64')
  const apds = {
    ensureOpenLog: async () => {},
    query: async () => [{ hash: 'attachment', author, text: 'fixture' }],
    parseYaml: async () => ({ anbot_media: [{ id, mime: 'audio/ogg', size: data.length }] })
  }
  const blocks = openAndfsBlocks(dir)
  let saved
  const gossip = createGitGossip({ apds, blocks, repositories: [],
    media: async request => { saved = await request.json(); return new Response(null, { status: 201 }) },
    imageJobs: openDirectoryStore(join(dir, 'metadata-jobs')) })
  await gossip.scanImages([])
  assert.deepEqual(await readdir(join(dir, 'block-queue')), [id])
  const peer = { readyState: 1, send(frame) {
    const requested = Buffer.from(frame).toString('ascii', 6, 49)
    const bytes = new Map([[id, manifest], [chunk, data]]).get(requested)
    queueMicrotask(() => void gossip.receive(Buffer.concat([Buffer.from('AFS1BK' + requested), bytes]), peer))
  } }
  await gossip.scanImages([peer])
  assert.deepEqual(saved, { andfs: id, author, mime: 'audio/ogg', media_size: data.length })
  assert.deepEqual(await readdir(join(dir, 'block-queue')), [])
})
