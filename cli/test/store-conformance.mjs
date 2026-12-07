// Conformance checks for the store interface.
//
// The memory store is a dumb byte holder, so the full synthetic
// conformance runs against it unchanged. The filesystem store keeps
// only the selection on disk: posts, Git records, and AndFS blocks
// all live in APDS, and the store refuses those operations without
// an APDS origin. APDS verifies every record, post, and block before
// storing it, so synthetic IDs and bytes can never satisfy those
// operations. The APDS leg therefore uses a real signed Git record,
// a real signed social post, and a real AndFS bundle, and store.sh
// starts a disposable relay for it. The browser store cannot run
// under Node; test/browser.sh covers it in a real browser.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  authorFromPrivateKey, base64Encode, blockId, chunkSize, createManifest,
  generatePrivateKey, maxManifest, recordPath, splitChunks
} from '../core.mjs'
import { memoryStore } from '../store.mjs'
import { createFsStore, initializeStore } from '../storage.mjs'
import { createGitRecord } from '../git-records.mjs'
import { createPost } from '../social.mjs'

// IDs whose standard Base64 contains '+' and '/', which must never reach a
// file name: record keys use the Base64url form.
const recordId = base64Encode(new Uint8Array(32).fill(0xfb))
const otherId = base64Encode(new Uint8Array(32).fill(0x01))
const postId = base64Encode(new Uint8Array(32).fill(0x04))
const blockHash = base64Encode(new Uint8Array(32).fill(0x02), true)
const encode = text => new TextEncoder().encode(text)

assert.match(recordPath(recordId), /^[A-Za-z0-9_-]+$/)

async function checkStore(store, label) {
  assert.equal(await store.getRecord(recordId), undefined, `${label}: missing record`)
  assert.equal(await store.getBlock(blockHash, 10), undefined, `${label}: missing block`)
  assert.equal(await store.getPost(postId), undefined, `${label}: missing post`)
  assert.equal(await store.getSelection(), undefined, `${label}: missing selection`)
  await assert.rejects(store.getRecord('bogus'), /Invalid encoding/, `${label}: bad record id`)
  await assert.rejects(store.getBlock('bogus', 10), /Invalid encoding/, `${label}: bad block hash`)
  await assert.rejects(store.getPost('bogus'), /Invalid encoding/, `${label}: bad post id`)

  const recordBytes = encode('{"id":"x"}')
  assert.equal(await store.putRecord(recordId, recordBytes), true, `${label}: first record put`)
  const read = await store.getRecord(recordId)
  assert.deepEqual(read, recordBytes, `${label}: record round-trip`)
  read[0] = 0
  assert.deepEqual(await store.getRecord(recordId), recordBytes, `${label}: record get copies`)
  recordBytes[0] = 0
  assert.notEqual((await store.getRecord(recordId))[0], 0, `${label}: record put copies`)
  assert.equal(await store.putRecord(recordId, encode('other')), false, `${label}: record no-overwrite`)
  assert.notEqual((await store.getRecord(recordId))[0], 0, `${label}: record kept`)

  const blockBytes = new Uint8Array([1, 2, 3, 4, 5])
  assert.equal(await store.putBlock(blockHash, blockBytes), true, `${label}: first block put`)
  assert.deepEqual(await store.getBlock(blockHash, 5), blockBytes, `${label}: block round-trip`)
  await assert.rejects(store.getBlock(blockHash, 4), /Block exceeds size limit/, `${label}: size cap`)
  assert.equal(await store.putBlock(blockHash, new Uint8Array([9])), false, `${label}: block no-overwrite`)
  assert.deepEqual(await store.getBlock(blockHash, 5), blockBytes, `${label}: block kept`)

  const postBytes = encode('{"id":"post"}')
  assert.equal(await store.putPost(postId, postBytes), true, `${label}: first post put`)
  const postRead = await store.getPost(postId)
  assert.deepEqual(postRead, postBytes, `${label}: post round-trip`)
  postRead[0] = 0
  assert.deepEqual(await store.getPost(postId), postBytes, `${label}: post get copies`)
  postBytes[0] = 0
  assert.notEqual((await store.getPost(postId))[0], 0, `${label}: post put copies`)
  assert.equal(await store.putPost(postId, encode('other')), false, `${label}: post no-overwrite`)
  assert.notEqual((await store.getPost(postId))[0], 0, `${label}: post kept`)
  // Posts live in their own namespace: the same ID as a record is separate.
  assert.equal(await store.putPost(recordId, encode('post-bytes')), true, `${label}: post shares id space`)
  assert.deepEqual(await store.getPost(recordId), encode('post-bytes'), `${label}: post separate from record`)
  assert.notDeepEqual(await store.getRecord(recordId), encode('post-bytes'), `${label}: record untouched by post`)

  const selection = { repoId: recordId, ref: 'refs/heads/main', updateId: otherId }
  await store.putSelection(selection)
  assert.deepEqual(await store.getSelection(), selection, `${label}: selection round-trip`)
  const got = await store.getSelection()
  got.ref = 'refs/heads/other'
  assert.equal((await store.getSelection()).ref, 'refs/heads/main', `${label}: selection get copies`)
  const replaced = { repoId: otherId, ref: 'refs/heads/main', updateId: recordId }
  await store.putSelection(replaced)
  assert.deepEqual(await store.getSelection(), replaced, `${label}: selection replace`)
}

// The filesystem store's only local half is the selection. Posts live
// in APDS now, so the local leg checks the selection plus the
// rejections for synthetic post bytes: the ID check runs before any
// publish, so no APDS write ever happens for those.
async function checkLocalStore(store, label) {
  assert.equal(await store.getPost(postId), undefined, `${label}: missing post`)
  assert.equal(await store.getSelection(), undefined, `${label}: missing selection`)
  await assert.rejects(store.getPost('bogus'), /Invalid encoding/, `${label}: bad post id`)
  await assert.rejects(store.putPost(postId, encode('not json')), SyntaxError, `${label}: post bytes must be JSON`)
  await assert.rejects(store.putPost(postId, encode('{"id":"post"}')), /APDS record ID mismatch/, `${label}: post id must match the record`)

  const selection = { repoId: recordId, ref: 'refs/heads/main', updateId: otherId }
  await store.putSelection(selection)
  assert.deepEqual(await store.getSelection(), selection, `${label}: selection round-trip`)
  const got = await store.getSelection()
  got.ref = 'refs/heads/other'
  assert.equal((await store.getSelection()).ref, 'refs/heads/main', `${label}: selection get copies`)
  const replaced = { repoId: otherId, ref: 'refs/heads/main', updateId: recordId }
  await store.putSelection(replaced)
  assert.deepEqual(await store.getSelection(), replaced, `${label}: selection replace`)
}

// The filesystem store's APDS-backed halves, with real verified data.
async function checkApdsStore(store, label) {
  // A real signed record: APDS verifies the signature and the ID before
  // storing, so synthetic bytes can never pass this leg.
  const privateKey = await generatePrivateKey()
  const identity = { author: await authorFromPrivateKey(privateKey), privateKey }
  const record = await createGitRecord(identity, { anbot: 1, type: 'git-repo', name: 'conformance' })
  const recordBytes = encode(JSON.stringify(record))
  assert.equal(await store.getRecord(record.id), undefined, `${label}: missing record`)
  const recordInput = new Uint8Array(recordBytes)
  assert.equal(await store.putRecord(record.id, recordInput), true, `${label}: first record put`)
  const read = await store.getRecord(record.id)
  assert.deepEqual(read, recordBytes, `${label}: record round-trip`)
  read[0] = 0
  assert.deepEqual(await store.getRecord(record.id), recordBytes, `${label}: record get copies`)
  recordInput[0] = 0
  assert.notEqual((await store.getRecord(record.id))[0], 0, `${label}: record put copies`)
  assert.equal(await store.putRecord(record.id, encode(JSON.stringify(record))), false, `${label}: record no-overwrite`)
  assert.notEqual((await store.getRecord(record.id))[0], 0, `${label}: record kept`)
  await assert.rejects(store.getRecord('bogus'), /Invalid encoding/, `${label}: bad record id`)
  // Git records are invisible to the post operations: getPost only
  // serves social records.
  assert.equal(await store.getPost(record.id), undefined, `${label}: git record is not a post`)

  // A real signed social post round-trips through the post operations.
  const post = await createPost(identity, 'conformance post', undefined, undefined, { name: 'Conformance' })
  const postBytes = encode(JSON.stringify(post))
  assert.equal(await store.getPost(post.id), undefined, `${label}: missing post`)
  const postInput = new Uint8Array(postBytes)
  assert.equal(await store.putPost(post.id, postInput), true, `${label}: first post put`)
  const postRead = await store.getPost(post.id)
  assert.deepEqual(postRead, postBytes, `${label}: post round-trip`)
  postRead[0] = 0
  assert.deepEqual(await store.getPost(post.id), postBytes, `${label}: post get copies`)
  postInput[0] = 0
  assert.notEqual((await store.getPost(post.id))[0], 0, `${label}: post put copies`)
  assert.equal(await store.putPost(post.id, encode(JSON.stringify(post))), false, `${label}: post no-overwrite`)
  assert.notEqual((await store.getPost(post.id))[0], 0, `${label}: post kept`)
  await assert.rejects(store.putPost(post.id, encode(JSON.stringify(record))), /APDS record ID mismatch/, `${label}: post id must match the record`)
  await assert.rejects(store.getPost('bogus'), /Invalid encoding/, `${label}: bad post id`)

  // A real AndFS bundle: the manifest and its chunk both verify under
  // their hashes, so they store and round-trip through APDS.
  const bundleBytes = encode('conformance bundle fixture')
  const chunks = splitChunks(bundleBytes)
  const chunkHashes = []
  for (const chunk of chunks) chunkHashes.push(await blockId(chunk))
  const manifestBytes = createManifest(bundleBytes.length, chunkHashes)
  const manifestHash = await blockId(manifestBytes)
  assert.equal(await store.getBlock(manifestHash, maxManifest), undefined, `${label}: missing block`)
  const manifestInput = new Uint8Array(manifestBytes)
  assert.equal(await store.putBlock(manifestHash, manifestInput), true, `${label}: first block put`)
  assert.deepEqual(await store.getBlock(manifestHash, maxManifest), manifestBytes, `${label}: block round-trip`)
  const manifestRead = await store.getBlock(manifestHash, maxManifest)
  manifestRead[0] = 0
  assert.deepEqual(await store.getBlock(manifestHash, maxManifest), manifestBytes, `${label}: block get copies`)
  manifestInput[0] = 0
  assert.deepEqual(await store.getBlock(manifestHash, maxManifest), manifestBytes, `${label}: block put copies`)
  await assert.rejects(store.getBlock(manifestHash, 4), /Block exceeds size limit/, `${label}: size cap`)
  assert.equal(await store.putBlock(manifestHash, manifestBytes), false, `${label}: block no-overwrite`)
  assert.deepEqual(await store.getBlock(manifestHash, maxManifest), manifestBytes, `${label}: block kept`)
  await assert.rejects(store.putBlock(manifestHash, encode('tampered')), /Invalid APDS block/, `${label}: block hash mismatch`)
  await assert.rejects(store.getBlock('bogus', 10), /Invalid encoding/, `${label}: bad block hash`)
  assert.equal(await store.putBlock(chunkHashes[0], chunks[0]), true, `${label}: chunk put`)
  assert.deepEqual(await store.getBlock(chunkHashes[0], chunkSize), chunks[0], `${label}: chunk round-trip`)
}

await checkStore(memoryStore(), 'memory')

const root = mkdtempSync(join(tmpdir(), 'anbot-store-'))
try {
  initializeStore(root, tmpdir())
  const fsStore = createFsStore(root)
  await checkLocalStore(fsStore, 'fs')

  // Post, record, and block operations refuse without an APDS origin.
  const savedOrigin = process.env.ANBOT_APDS_ORIGIN
  delete process.env.ANBOT_APDS_ORIGIN
  const offlineStore = createFsStore(root)
  await assert.rejects(async () => offlineStore.getRecord(recordId), /Set ANBOT_APDS_ORIGIN/, 'fs: record read needs APDS')
  await assert.rejects(async () => offlineStore.putRecord(recordId, encode('{"id":"x"}')), /Set ANBOT_APDS_ORIGIN/, 'fs: record write needs APDS')
  await assert.rejects(async () => offlineStore.getBlock(blockHash, 10), /Set ANBOT_APDS_ORIGIN/, 'fs: block read needs APDS')
  await assert.rejects(async () => offlineStore.putBlock(blockHash, new Uint8Array([1])), /Set ANBOT_APDS_ORIGIN/, 'fs: block write needs APDS')
  await assert.rejects(async () => offlineStore.getPost(postId), /Set ANBOT_APDS_ORIGIN/, 'fs: post read needs APDS')
  if (savedOrigin !== undefined) process.env.ANBOT_APDS_ORIGIN = savedOrigin

  if (savedOrigin !== undefined) {
    await checkApdsStore(fsStore, 'fs-apds')
  }

  // The filesystem store keeps only the selection on disk. Posts,
  // records, and blocks all live in APDS.
  assert.equal(existsSync(join(root, 'posts')), false, 'fs: no local post files')
  assert.equal(existsSync(join(root, 'records')), false, 'fs: no local record files')
  assert.equal(existsSync(join(root, 'blocks')), false, 'fs: no local block files')
  const diskSelection = { repoId: otherId, ref: 'refs/heads/main', updateId: recordId }
  await fsStore.putSelection(diskSelection)
  assert.equal(readFileSync(join(root, 'selected.json'), 'utf8'), JSON.stringify(diskSelection))
} finally {
  rmSync(root, { recursive: true, force: true })
}
