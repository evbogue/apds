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
    parseYaml: async () => ({ andfs: id, mime: 'audio/ogg', media_size: data.length })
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

test('a long video copies in resumable slices and its poster is replicated first', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apds-video-slices-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const hash = bytes => createHash('sha256').update(bytes).digest('base64url')
  const size = 256 * 1024
  const served = new Map()
  const add = chunks => {
    for (const chunk of chunks) served.set(hash(chunk), chunk)
    const manifest = Buffer.from(JSON.stringify({ andfs: 1, chunkSize: size,
      size: chunks.reduce((sum, chunk) => sum + chunk.length, 0), chunks: chunks.map(hash) }))
    served.set(hash(manifest), manifest)
    return hash(manifest)
  }
  // More chunks than the previous 16 KiB manifest limit could describe.
  const repeated = Buffer.alloc(size, 7)
  const video = add([Buffer.concat([Buffer.from('\0\0\0\x14ftypqt  '), Buffer.alloc(size - 12)]),
    ...Array(398).fill(repeated), Buffer.from('last chunk')])
  const poster = add([Buffer.from([255, 216, 255, 1])])
  const mediaSize = 399 * size + 10
  const apds = {
    ensureOpenLog: async () => {},
    query: async () => [{ hash: 'video-record', author: Buffer.alloc(32).toString('base64'), text: 'fixture' }],
    parseYaml: async () => ({ andfs: video, mime: 'video/quicktime', media_size: mediaSize, poster: '/#' + poster }),
  }
  const saved = []
  const create = options => createGitGossip({ apds, blocks: openAndfsBlocks(dir), repositories: [], mediaSliceMs: 0,
    media: async request => { saved.push(await request.json()); return new Response(null, { status: 201 }) },
    imageJobs: openDirectoryStore(join(dir, 'jobs')), ...options })
  let gossip = create()
  const peer = { readyState: 1, send(frame) {
    const id = Buffer.from(frame).toString('ascii', 6, 49)
    queueMicrotask(() => void gossip.receive(Buffer.concat([Buffer.from('AFS1BK' + id), served.get(id)]), peer))
  } }
  await gossip.scanImages([peer])
  await gossip.scanImages([peer])
  assert.deepEqual(saved.map(row => row.andfs), [poster])
  assert.equal(gossip.imageStatus().pending, 1)
  // A restarted relay continues from its saved position.
  gossip = create({ mediaSliceMs: 60000 })
  await gossip.scanImages([peer])
  assert.deepEqual(saved[1], { andfs: video, author: Buffer.alloc(32).toString('base64'), mime: 'video/quicktime', media_size: mediaSize })
  assert.equal(gossip.imageStatus().pending, 0)
})

test('media beyond the quota or free disk space stays pending', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apds-video-quota-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const data = Buffer.from('OggS fixture')
  const hash = bytes => createHash('sha256').update(bytes).digest('base64url')
  const manifest = Buffer.from(JSON.stringify({ andfs: 1, chunkSize: 256 * 1024, size: data.length, chunks: [hash(data)] }))
  const id = hash(manifest)
  for (const [name, options] of [['quota', { mediaQuota: 5 }], ['space', { hasSpace: () => false }]]) {
    const blocks = openAndfsBlocks(join(dir, name))
    await blocks(new Request('http://localhost/andfs/blocks/' + id, { method: 'PUT', body: manifest }), true)
    const gossip = createGitGossip({ blocks, repositories: [], media: async () => assert.fail('must not store'),
      apds: { ensureOpenLog: async () => {}, query: async () => [{ hash: 'r', author: Buffer.alloc(32).toString('base64'), text: 'x' }],
        parseYaml: async () => ({ andfs: id, mime: 'audio/ogg', media_size: data.length }) },
      imageJobs: openDirectoryStore(join(dir, name, 'jobs')), ...options })
    await gossip.scanImages([{ readyState: 1, send() {} }])
    assert.equal(gossip.imageStatus().retrying, 1)
  }
})
