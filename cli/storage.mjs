import {
  closeSync, createReadStream, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync
} from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  authorFromPrivateKey, blockId, chunkSize, createManifest,
  envelopeTimestamp, exportPrivateKeyPkcs8, generatePrivateKey,
  importPrivateKey, maxChunks, maxManifest, parseJson, pemDecodePkcs8, pemEncodePkcs8,
  recordAuthor, recordPath, requireThat, utf8Encode, validateManifest, verifyBlock
} from './core.mjs'
import { apdsGitStore } from './apds-git-store.mjs'
import { createGitRecord, isGitRecordType, peekRecordType, verifyGitRecord } from './git-records.mjs'
import { updateParents } from './git-writers.mjs'
import { verifySocialRecord } from './social.mjs'
import { createAndFS, MAX_MANIFEST } from './vendor/andfs/andfs.js'

export { parseJson, recordPath, requireThat } from './core.mjs'

export function syncDirectory(directory) {
  const fd = openSync(directory, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function persist(directory, name, bytes, replace = false) {
  const temporary = mkdtempSync(join(directory, '.write-'))
  const staged = join(temporary, 'data')
  const target = join(directory, name)
  let installed = true
  try {
    writeFileSync(staged, bytes, { mode: 0o600, flush: true })
    if (replace) {
      renameSync(staged, target)
    } else {
      try {
        linkSync(staged, target)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        installed = false
      }
    }
    syncDirectory(directory)
    return installed
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

export function initializeStore(root, parent) {
  mkdirSync(root, { mode: 0o700, recursive: true })
  syncDirectory(parent)
  mkdirSync(join(root, 'cache'), { mode: 0o700, recursive: true })
  syncDirectory(root)
}

export function readOptional(path) {
  try {
    return readFileSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

export async function loadIdentity(root, create = false) {
  const path = join(root, 'identity.pem')
  let pem = readOptional(path)
  if (!pem && create) {
    const key = await generatePrivateKey()
    persist(root, 'identity.pem', pemEncodePkcs8(await exportPrivateKeyPkcs8(key)))
    pem = readFileSync(path)
  }
  requireThat(pem, 'Publish a repository before starting this node')
  const privateKey = await importPrivateKey(pemDecodePkcs8(pem))
  return { author: await authorFromPrivateKey(privateKey), privateKey }
}

// Git data lives in APDS. The local node keeps its selection and social state.
export function createFsStore(root) {
  const origin = process.env.ANBOT_APDS_ORIGIN
  const apdsStore = () => {
    requireThat(origin, 'Set ANBOT_APDS_ORIGIN to a running local APDS instance for public records and blocks')
    return apdsGitStore(origin)
  }
  return {
    getRecord: id => apdsStore().getRecord(id),
    putRecord: (id, bytes) => apdsStore().putRecord(id, bytes),
    getBlock: (hash, maxSize) => apdsStore().getBlock(hash, maxSize),
    putBlock: (hash, bytes) => apdsStore().putBlock(hash, bytes),
    async getPost(id) {
      const bytes = await apdsStore().getPublicRecord(id)
      if (!bytes || isGitRecordType(await peekRecordType(parseJson(bytes).content))) return undefined
      return bytes
    },
    async putPost(id, bytes) {
      const record = parseJson(bytes)
      requireThat(record.id === id, 'APDS record ID mismatch')
      await verifySocialRecord(record)
      return apdsStore().publishPublicRecord(record)
    },
    publicRecords: () => apdsStore().publicRecords(),
    async getSelection() {
      const bytes = readOptional(join(root, 'selected.json'))
      return bytes && parseJson(bytes)
    },
    async putSelection(selection, expected) {
      if (expected !== undefined) {
        const bytes = readOptional(join(root, 'selected.json'))
        const current = bytes && parseJson(bytes)
        requireThat(current?.updateId === expected?.updateId && current?.policyId === expected?.policyId,
          'Selection changed while syncing. Retry.')
      }
      persist(root, 'selected.json', JSON.stringify(selection), true)
    }
  }
}

// Per-peer poll cursors (SYNC_IMPLEMENTATION_WORK_ORDER.md §4), stored
// at poll-cursors.json in the data directory: one JSON map from normalized
// peer origin to the last usable non-null nextSince seen on a successful
// pull. A missing or malformed file means "no cursor": the next pull does
// a full re-page. The cursor is efficiency only; correctness never
// depends on it, so a failed pull never moves it and a stale one is
// harmless. Throws on write failure — callers that must never fail a
// pull guard the call themselves, like recordSyncAttempt.
export function normalizePollOrigin(origin) {
  return new URL(origin).origin
}

export function readPollCursors(root) {
  const bytes = readOptional(join(root, 'poll-cursors.json'))
  if (!bytes) return {}
  try {
    const parsed = parseJson(bytes)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const cursors = {}
    for (const [origin, cursor] of Object.entries(parsed)) {
      if (typeof cursor === 'string' && cursor) cursors[origin] = cursor
    }
    return cursors
  } catch {
    return {}
  }
}

export function readPollCursor(root, origin) {
  return readPollCursors(root)[normalizePollOrigin(origin)] ?? null
}

export function recordPollCursor(root, origin, cursor) {
  requireThat(typeof cursor === 'string' && cursor, 'Invalid poll cursor')
  const cursors = readPollCursors(root)
  cursors[normalizePollOrigin(origin)] = cursor
  persist(root, 'poll-cursors.json', JSON.stringify(cursors), true)
  return cursors
}

// Durable last-pull status, stored at sync-status.json next to
// selected.json. A failed pull never clobbers the last success, and a
// corrupt or missing file reads as "never pulled" rather than throwing,
// so the status endpoint stays available on a fresh or damaged node.
export function readSyncStatus(root) {
  const empty = { lastAttemptAt: null, lastSuccess: null, lastFailure: null }
  const bytes = readOptional(join(root, 'sync-status.json'))
  if (!bytes) return empty
  try {
    const parsed = parseJson(bytes)
    if (!parsed || typeof parsed !== 'object') return empty
    return {
      lastAttemptAt: typeof parsed.lastAttemptAt === 'number' ? parsed.lastAttemptAt : null,
      lastSuccess: parsed.lastSuccess && typeof parsed.lastSuccess === 'object' ? parsed.lastSuccess : null,
      lastFailure: parsed.lastFailure && typeof parsed.lastFailure === 'object' ? parsed.lastFailure : null
    }
  } catch {
    return empty
  }
}

// Record one pull outcome. Success carries the pull result; failure
// carries the error message plus the incomplete update/bundle ids when
// the failure context provided them. Throws on write failure — callers
// that must never fail a pull guard the call themselves.
export function recordSyncAttempt(root, outcome) {
  const status = readSyncStatus(root)
  const now = Date.now()
  status.lastAttemptAt = now
  if (outcome.ok) {
    status.lastSuccess = {
      at: now, repoId: outcome.repoId, ref: outcome.ref, updateId: outcome.updateId,
      stored: outcome.stored, fetched: outcome.fetched, posts: outcome.posts,
      gaps: Array.isArray(outcome.gaps) ? outcome.gaps : []
    }
  } else {
    status.lastFailure = {
      at: now,
      error: String(outcome.error?.message ?? outcome.error ?? 'Sync failed'),
      updateId: outcome.updateId ?? null,
      bundleId: outcome.bundleId ?? null
    }
  }
  persist(root, 'sync-status.json', JSON.stringify(status), true)
  return status
}

export async function writeGitRecord(root, identity, fields, body = '') {
  const record = await createGitRecord(identity, fields, body)
  await createFsStore(root).putRecord(record.id, utf8Encode(JSON.stringify(record)))
  return record.id
}

export async function readGitRecord(root, author, id) {
  const bytes = await createFsStore(root).getRecord(id)
  requireThat(bytes, 'Invalid record')
  const record = parseJson(bytes)
  requireThat(record?.id === id, 'Invalid record')
  return (await verifyGitRecord(record, author)).body
}

// The author claimed by a stored record, without verifying it. Serving
// uses this to find the repository's publisher key, then verifies the
// record against that key; signing still uses the local identity.
export async function readRecordAuthor(root, id) {
  const bytes = await createFsStore(root).getRecord(id)
  requireThat(bytes, 'Invalid record')
  return recordAuthor(parseJson(bytes))
}

// Enumerate the selected signed Git history from APDS.
export async function listVerifiedRecords(root) {
  const store = createFsStore(root)
  const selection = await store.getSelection()
  if (!selection) return []
  const records = new Map()
  const read = async id => {
    requireThat(!records.has(id), 'Cyclic or duplicate Git record')
    const bytes = await store.getRecord(id)
    requireThat(bytes, 'Missing APDS Git record: ' + id)
    const record = parseJson(bytes)
    const { timestamp, body } = await verifyGitRecord(record, recordAuthor(record))
    records.set(id, { record, timestamp, body })
    return body
  }
  await read(selection.repoId)
  for (let id = selection.policyId; id != null;) {
    id = (await read(id)).previousPolicy
  }
  const pending = [selection.updateId]
  while (pending.length) {
    const id = pending.pop()
    if (records.has(id)) continue
    const update = await read(id)
    if (update.pushId && !records.has(update.pushId)) await read(update.pushId)
    pending.push(...updateParents(update))
  }
  return [...records.values()]
}

// Every stored post that verifies, with its signer-asserted payload
// timestamp. Unverifiable entries are skipped and logged, like records,
// so a bad post is never served. The caller orders the result.
export async function listVerifiedPosts(root) {
  const verified = []
  for await (const record of createFsStore(root).publicRecords()) {
    try {
      const post = await verifySocialRecord(record)
      verified.push({ record, timestamp: post.timestamp, post })
    } catch {
      // The shared inventory also contains Git and other ANProto records.
    }
  }
  return verified
}

function bundleFileSystem(root) {
  const store = createFsStore(root)
  return createAndFS({
    store: {
      get: id => store.getBlock(id, MAX_MANIFEST),
      put: (id, bytes) => store.putBlock(id, bytes)
    }
  })
}

export async function storeBundle(root, path) {
  const input = Readable.toWeb(createReadStream(path))
  const { manifestHash } = await bundleFileSystem(root).add(input)
  return manifestHash
}

export async function recoverBundle(root, id, path) {
  const file = await open(path, 'wx', 0o600)
  try {
    await pipeline(bundleFileSystem(root).read(id), file.createWriteStream())
  } catch (error) {
    await file.close()
    await unlink(path)
    throw error
  }
}
