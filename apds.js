import { isDigest, partitionStore } from './lib/partition-store.js'
import { decode } from './lib/base64.js'
import { cachekv } from './lib/cachekv.js'
import { human } from './lib/human.js'
import { vb } from './lib/vb.js'
import { an } from './lib/an.js'

let db
let hashLog = []
let openedLog = []
let newMessages = false
let sort = true
let revision = 0
let recordReset = 0
let openEnvelope = an.open

// Entries whose signatures have already been verified, keyed by sig hash.
// A stored record is immutable under its content hash, so a signature
// verified once never needs re-verifying; rebuilds only verify new
// entries and fill in content that arrived after its signature.
const verified = new Map()
// Body digest -> verified records still waiting for that body.
const pendingBodies = new Map()
let mutationQueue = Promise.resolve()
const serialize = action => {
  const result = mutationQueue.then(action)
  mutationQueue = result.catch(() => {})
  return result
}
const rememberPending = entry => {
  if (entry.text !== undefined) return
  const digest = entry.opened.substring(13)
  let records = pendingBodies.get(digest)
  if (!records) pendingBodies.set(digest, records = new Set())
  records.add(entry)
}
const reindexPending = () => {
  pendingBodies.clear()
  for (const entry of verified.values()) rememberPending(entry)
}

export const apds = {}

const verifyEntry = async (hash) => {
  try {
    const sig = await apds.get(hash)
    if (!sig) { return null }
    const inspected = await apds.inspectRecord(sig, hash)
    if (!inspected) return null
    const { opened } = inspected
    const contentHash = opened.substring(13)
    let text = await apds.get(contentHash)
    if (text !== undefined) {
      const contentSig = await apds.hash(text)
      if (contentSig !== contentHash) {
        console.warn('hashlog integrity: content hash mismatch', hash)
        await db.rm(contentHash)
        text = undefined
      }
    }
    return { hash, sig, author: sig.substring(0, 44), opened, text, ts: opened.substring(0, 13) }
  } catch (err) { /* ignore per-entry */ return null }
}

// Fill in content for an entry whose signature arrived before its
// content. The signature itself was already verified; only the content
// lookup and its hash check are repeated.
const fillContent = async (entry) => {
  try {
    const contentHash = entry.opened.substring(13)
    const text = await apds.get(contentHash)
    if (text === undefined) { return entry }
    const contentSig = await apds.hash(text)
    if (contentSig !== contentHash) {
      console.warn('hashlog integrity: content hash mismatch', entry.hash)
      await db.rm(contentHash)
      return entry
    }
    return { ...entry, text }
  } catch (err) { return entry }
}

const rebuildOpenedLog = async () => {
  const startedAt = revision
  const hashes = [...hashLog]
  const newArray = []

  await Promise.all(hashes.map(async (hash) => {
    let entry = verified.get(hash)
    if (entry) {
      if (entry.text === undefined) {
        entry = await fillContent(entry)
        if (!entry) { return }
      }
    } else {
      entry = await verifyEntry(hash)
      if (!entry) { return }
    }
    newArray.push(entry)
  }))

  newArray.sort((a, b) => a.ts - b.ts)
  const newLog = newArray.map(msg => msg.hash)

  // Never publish results from a rebuild that raced a write or purge.
  if (revision !== startedAt) return
  verified.clear()
  for (const entry of newArray) verified.set(entry.hash, entry)
  reindexPending()
  hashLog = newLog
  openedLog = newArray
  newMessages = true
  sort = false
}

apds.ensureOpenLog = () => serialize(async () => {
  if (sort) await rebuildOpenedLog()
})

apds.start = async (appId, store, privateStore, openSignature = an.open) => {
  openEnvelope = openSignature
  if (store) db = store
  if (!store && 'indexedDB' in globalThis) {
    try {
      const { idbkv } = await import('./lib/idbkv.js')
      db = await idbkv(appId)
      const migrationFlag = 'cachekv_migrated_v1'
      const migrationDone = await db.get(migrationFlag)
      if (!migrationDone) {
        const legacy = await cachekv(appId)
        const migrated = []
        if (legacy && legacy.keys) {
          const keys = await legacy.keys()
          for (const key of keys) {
            if (key === migrationFlag) continue
            const value = await legacy.get(key)
            if (value === undefined) continue
            const existing = await db.get(key)
            if (existing === undefined) {
              await db.put(key, value)
            }
            await legacy.rm(key)
            migrated.push(key)
          }
        }
        await db.put(migrationFlag, new Date().toISOString())
        if (migrated.length) {
          console.log('apds: migrated cachekv to IndexedDB', migrated.join(', '))
        }
      }
    } catch (err) {
      console.warn('IndexedDB unavailable, falling back to Cache API', err)
    }
  }
  if (!db) {
    db = await cachekv(appId)
  }
  
  if (!privateStore && !store) {
    if ('indexedDB' in globalThis) {
      try {
        const { idbkv } = await import('./lib/idbkv.js')
        privateStore = await idbkv(appId + '-private-v1')
      } catch (err) {
        console.warn('Private IndexedDB unavailable, falling back to Cache API', err)
      }
    }
    if (!privateStore) privateStore = await cachekv(appId + '-private-v1')
  }
  if (privateStore) db = partitionStore(db, privateStore)

  setInterval(async () => {
    if (newMessages) {
      await db.put('hashlog', JSON.stringify(hashLog))
      await db.put('openedlog', JSON.stringify(openedLog))
      newMessages = false
    } 
  }, 1000)
  
  const getHashLog = await db.get('hashlog')
  const getOpenedLog = await db.get('openedlog')
  if (getHashLog) {
    hashLog = JSON.parse(getHashLog)
  }
  if (getOpenedLog) {
    openedLog = JSON.parse(getOpenedLog)
  }
  
  setInterval(async () => {
    if (sort) {
      await apds.ensureOpenLog()
    }
  }, 20000)
}

apds.generate = async () => {
  const genkey = await an.gen()
  return genkey
}

apds.keypair = async () => {
  const keypair = await db.get('keypair')
  if (keypair) {
    return keypair
  }
}

apds.pubkey = async () => {
  const keypair = await apds.keypair()
  if (keypair) {
    return keypair.substring(0, 44)
  }
}

apds.privkey = async () => {
  const keypair = await apds.keypair()
  if (keypair) {
    return keypair.substring(44)
  }
}

apds.deletekey = async () => {
  db.rm('keypair')
}

apds.clear = async () => {
  db.clear()
}

apds.hash = async (data) => { return await an.hash(data) }

apds.sign = async (data) => {
  const hash = await apds.hash(data)
  const signature = await an.sign(hash, await apds.keypair())
  const { id } = await apds.commitRecord({ signature, content: data })
  await db.put('previous', id)
  return id
}

apds.open = async (msg) => {
  try {
    if (msg.endsWith('==')) {
      return await openEnvelope(msg)
    } //else {
      //console.log('NOT A VALID SIGNATURE ' + msg)
    //}
  } catch (err) {
    //console.log('Not a valid ANProto message')
  }
}

// Cache only verified immutable signatures, with a fixed bound. Sharing the
// in-flight promise prevents duplicate verification by concurrent callers.
const signatureChecks = new Map()
const maxSignatureChecks = 2048
apds.inspectRecord = async (signature, expectedId) => {
  if (typeof signature !== 'string' ||
      !/^[A-Za-z0-9+/]{43}=[A-Za-z0-9+/]{162}==$/.test(signature)) return null
  let pending = signatureChecks.get(signature)
  if (!pending) {
    pending = (async () => {
      const opened = await apds.open(signature)
      if (typeof opened !== 'string' || !/^\d{13}[A-Za-z0-9+/]{43}=$/.test(opened)) return null
      return Object.freeze({ id: await apds.hash(signature), opened })
    })()
    signatureChecks.set(signature, pending)
    if (signatureChecks.size > maxSignatureChecks) signatureChecks.delete(signatureChecks.keys().next().value)
  }
  const result = await pending
  if (!result && signatureChecks.get(signature) === pending) signatureChecks.delete(signature)
  return result && (expectedId === undefined || result.id === expectedId) ? result : null
}

import { yaml } from './lib/yaml.js'

apds.parseYaml = async (doc) => {
  return await yaml.parse(doc)
}

apds.createYaml = async (obj, content) => {
  return await yaml.create(obj, content)
}

const isHash = (value) => typeof value === 'string' && value.length === 44

const extractImagesFromBody = (body) => {
  if (!body) { return [] }
  const matches = body.match(/!\[.*?\]\((.*?)\)/g)
  if (!matches) { return [] }
  const hashes = []
  for (const image of matches) {
    const src = image.match(/!\[.*?\]\((.*?)\)/)?.[1]
    if (isHash(src)) { hashes.push(src) }
  }
  return hashes
}

apds.compose = async (content, metadata = {}) => {
  const fields = { ...metadata }
  const previous = await db.get('previous')
  if (previous) fields.previous = previous

  for (const field of ['name', 'image']) {
    const saved = await db.get(field)
    if (!Object.hasOwn(fields, field) && typeof saved === 'string') fields[field] = saved
  }
  if (!Object.hasOwn(fields, 'name') || !Object.hasOwn(fields, 'image')) {
    const author = await apds.pubkey()
    const history = author ? [...await apds.query(author)].sort((a, b) => Number(b.ts) - Number(a.ts)) : []
    for (const row of history) {
      if (row.author !== author) continue
      const parsed = await apds.parseYaml(row.text || '')
      if (!parsed || typeof parsed.type === 'string' && parsed.type.startsWith('git-')) continue
      for (const field of ['name', 'image']) {
        if (!Object.hasOwn(fields, field) && typeof parsed[field] === 'string') fields[field] = parsed[field]
      }
      if (Object.hasOwn(fields, 'name') && Object.hasOwn(fields, 'image')) break
    }
  }

  return apds.sign(Object.keys(fields).length ? await apds.createYaml(fields, content) : content)
}

const storeContent = async (data, hash) => {
  // Gossip also stores a signature as a plain blob before adding it.
  if (forgotten.has(hash)) return false
  const stored = await db.get(hash)
  const written = stored !== data
  if (written) {
    await db.put(hash, data)
    revision++
  }
  const waiting = pendingBodies.get(hash)
  if (waiting) {
    for (const entry of waiting) entry.text = data
    pendingBodies.delete(hash)
    newMessages = true
  }
  return written
}

apds.make = data => serialize(async () => {
  const hash = await apds.hash(data)
  await storeContent(data, hash)
  return hash
})

apds.get = async (hash) => {
  const blob = await db.get(hash)

  return blob
}

// Only digest-addressed bytes that match their key may cross a public route.
apds.getPublic = async (key) => {
  if (!isDigest(key)) return undefined
  const value = await db.get(key)
  if (typeof value !== 'string' || await apds.hash(value) !== key) return undefined
  return value
}

apds.put = async (key, value) => {
  await db.put(key, value)
}

apds.rm = async (key) => {
  await db.rm(key)
}

// The relay can receive a complete envelope or the two pieces independently.
async function commitRecord(signature, inspected, content) {
  const { id, opened } = inspected
  const contentHash = opened.slice(13)
  if (forgotten.has(id)) {
    // Gossip can deliver the body before the signature that identifies it.
    await removeUnusedBodies([contentHash])
    return { id, written: false, added: false, contentHash, contentWritten: false, missingBody: false }
  }
  let contentWritten = false
  if (content !== undefined) {
    if (typeof content !== 'string' || await apds.hash(content) !== contentHash) {
      throw Error('Invalid APDS record body')
    }
    contentWritten = await storeContent(content, contentHash)
  } else {
    content = await apds.getPublic(contentHash)
  }
  const written = await storeContent(signature, id)
  const added = !verified.has(id) && !hashLog.includes(id)
  if (added) {
    if (db.flushOnAdd) await db.put('hashlog', JSON.stringify([...hashLog, id]))
    hashLog.push(id)
    const entry = { hash: id, sig: signature, opened, text: content,
      author: signature.slice(0, 44), ts: opened.slice(0, 13) }
    openedLog.push(entry)
    verified.set(id, entry)
    rememberPending(entry)
    revision++
    newMessages = true
    sort = true
  }
  return { id, written, added, contentHash, contentWritten, missingBody: content === undefined }
}

apds.commitRecord = ({ id, signature, content }) => serialize(async () => {
  const inspected = await apds.inspectRecord(signature, id)
  if (!inspected || typeof content !== 'string') throw Error('Invalid APDS record')
  return commitRecord(signature, inspected, content)
})

apds.ingest = data => serialize(async () => {
  const inspected = await apds.inspectRecord(data)
  if (inspected) return commitRecord(data, inspected)
  const id = await apds.hash(data)
  return { id, written: await storeContent(data, id) }
})

apds.add = signature => serialize(async () => {
  const inspected = await apds.inspectRecord(signature)
  if (inspected && (await commitRecord(signature, inspected)).added) return true
})

// Records this node agreed to delete. Later deliveries are refused until the
// process restarts, so callers keep the list and pass it again after start.
const forgotten = new Set()
apds.isForgotten = id => forgotten.has(id)

// Identical bodies share one blob. Keep it while another record needs it.
const removeUnusedBodies = async digests => {
  if (sort) await rebuildOpenedLog()
  const used = new Set(openedLog.map(entry => entry.opened?.substring(13)))
  for (const digest of digests) if (!used.has(digest)) await db.rm(digest)
}

apds.forget = ids => serialize(async () => {
  const targets = new Set([...ids].filter(isDigest))
  const bodies = new Set()
  let removed = 0
  for (const id of targets) {
    forgotten.add(id)
    const signature = await db.get(id)
    if (signature === undefined) continue
    const inspected = await apds.inspectRecord(signature, id)
    if (inspected) bodies.add(inspected.opened.substring(13))
    await db.rm(id)
    removed++
  }
  if (!removed && !hashLog.some(id => targets.has(id))) return { removed }

  revision++
  hashLog = hashLog.filter(id => !targets.has(id))
  openedLog = openedLog.filter(entry => !targets.has(entry.hash))
  for (const id of targets) verified.delete(id)
  reindexPending()
  await removeUnusedBodies(bodies)
  await db.put('hashlog', JSON.stringify(hashLog))
  await db.put('openedlog', JSON.stringify(openedLog))
  recordReset++
  return { removed }
})

apds.purgeAuthor = author => serialize(async () => {
  if (!author || author.length !== 44) {
    return { removed: 0, blobs: 0 }
  }
  const targets = openedLog.filter(msg => msg.author === author)
  if (!targets.length) {
    return { removed: 0, blobs: 0 }
  }

  const hashesToRemove = new Set()
  const blobsToRemove = new Set()

  for (const msg of targets) {
    if (!msg || !msg.hash) { continue }
    hashesToRemove.add(msg.hash)
    const opened = msg.opened || (msg.sig ? await apds.open(msg.sig) : null)
    const contentHash = opened && opened.length > 13 ? opened.substring(13) : null
    const content = msg.text || (contentHash ? await apds.get(contentHash) : null)
    if (contentHash && isHash(contentHash)) {
      blobsToRemove.add(contentHash)
    }
    if (content) {
      const parsed = await apds.parseYaml(content)
      if (parsed?.image && isHash(parsed.image)) {
        blobsToRemove.add(parsed.image)
      }
      const bodyImages = extractImagesFromBody(parsed?.body)
      bodyImages.forEach(hash => blobsToRemove.add(hash))
    }
  }

  // Invalidate all cached references, including records by other authors.
  // Shared bodies are removed and surviving signatures become pending.
  revision++
  for (const hash of blobsToRemove) {
    await db.rm(hash)
  }
  for (const hash of hashesToRemove) {
    await db.rm(hash)
  }

  if (hashesToRemove.size) {
    revision++
    hashLog = hashLog.filter(hash => !hashesToRemove.has(hash))
    openedLog = openedLog.filter(msg => msg.author !== author).map(msg =>
      blobsToRemove.has(msg.opened?.substring(13)) ? { ...msg, text: undefined } : msg)
    const previouslyVerified = new Set(verified.keys())
    verified.clear()
    for (const entry of openedLog) {
      if (previouslyVerified.has(entry.hash)) verified.set(entry.hash, entry)
    }
    reindexPending()
    newMessages = true
    sort = true
    await db.put('hashlog', JSON.stringify(hashLog))
    await db.put('openedlog', JSON.stringify(openedLog))
  }

  recordReset++
  return { removed: hashesToRemove.size, blobs: blobsToRemove.size }
})

apds.getHashLog = async () => { return hashLog }

apds.getRecordRevision = () => revision

apds.getRecordReset = () => recordReset

apds.getOpenedLog = async () => { return openedLog }

apds.query = async (query) => {
  if (!openedLog[0]) { return [] }
  if (!query) { return openedLog }
  if (query.startsWith('?')) {
    const search = query.substring(1).replace(/%20/g, ' ').toUpperCase()
    const result = openedLog.filter(msg => msg.text && msg.text.toUpperCase().includes(search))
    return result
  }
  const result = openedLog.filter(msg => msg.author == query || msg.hash == query)
  return result
}

apds.getPubkeys = async () => {
  const arr = await apds.query()
  const newSet = new Set()
  for (const msg of arr) {
    newSet.add(msg.author)
  }
  const newArr = [...newSet]
  return newArr
}

apds.getLatest = async (pubkey) => {
  const q = openedLog.filter(msg => msg.author === pubkey)
  return q[q.length -1]
}

apds.human = async (ts) => {
  return await human(new Date(parseInt(ts)))
}

apds.visual = async (pubkey) => {
  return vb(decode(pubkey), 256)
}
