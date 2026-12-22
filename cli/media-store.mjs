import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { base64Decode, base64Encode, blockId, chunkSize, createManifest, decodeHash, maxManifest,
  parseJson, recordPath, requireThat, validateManifest, verifyBlock } from './core.mjs'
import { peekGrantPurpose, verifyUploadGrant } from './upload-grants.mjs'
import { matchesMedia, maxMediaBytes, maxPostMediaBytes, requireMediaBudget, validateMedia } from './media.mjs'
import { verifySocialRecord } from './social.mjs'
import { createFsStore, persist, readOptional, syncDirectory } from './storage.mjs'

const stagingAge = 24 * 60 * 60 * 1000
const pathPattern = /^[A-Za-z0-9_-]{43}$/

function budget(name, fallback) {
  const value = Number(process.env[name] ?? fallback)
  requireThat(Number.isSafeInteger(value) && value > 0 && value <= 16384, 'Invalid ' + name)
  return value * 1024 * 1024
}

function directories(path) {
  if (!existsSync(path)) return []
  return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => entry.name)
}

function readGrant(request) {
  const header = request.headers['x-anbot-upload']
  requireThat(typeof header === 'string' && header.length <= 4096, 'Invalid upload authorization')
  return parseJson(base64Decode(header, true))
}

export async function isPostMediaUpload(request) {
  try { return (await peekGrantPurpose(readGrant(request).content)) === 'post-media' } catch { return false }
}

function byteRange(header, size) {
  if (!header || header.includes(',') || !header.startsWith('bytes=')) return [0, size - 1, 200]
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] === '' ? Math.max(0, size - Number(match[2])) : Number(match[1])
  const end = !match[1] || !match[2] ? size - 1 : Math.min(size - 1, Number(match[2]))
  return start < size && start <= end ? [start, end, 206] : null
}

async function limitedResponse(response, limit) {
  requireThat(response.ok && response.body, 'Media block unavailable from peer')
  const parts = []
  let size = 0
  for await (const part of response.body) {
    size += part.length
    requireThat(size <= limit, 'Media block exceeds size limit')
    parts.push(part)
  }
  return Buffer.concat(parts, size)
}

export function rememberMediaSource(root, id, origin) {
  const directory = join(root, 'media-sources')
  const key = recordPath(id)
  if (readOptional(join(directory, key))) return
  mkdirSync(directory, { mode: 0o700, recursive: true })
  syncDirectory(root)
  persist(directory, key, origin)
}

export function mediaStore(root, origin, wiredoveMediaOrigin) {
  const parent = join(root, 'attachments')
  const store = createFsStore(root)
  const stagingLimit = budget('ANBOT_MEDIA_STAGING_MIB', 256)
  const diskLimit = budget('ANBOT_MEDIA_DISK_MIB', 512)
  const authorLimit = budget('ANBOT_MEDIA_AUTHOR_MIB', 64)
  const transfers = new Map()
  const pendingFetch = new Map()

  const folderFor = (author, id, item) => join(parent, recordPath(author), recordPath(id) + '.' + item.id)

  function reserve(author, id, item, upload) {
    const authorKey = recordPath(author)
    const authorFolder = join(parent, authorKey)
    const folder = folderFor(author, id, item)
    let disk = 0, staged = 0, own = 0
    for (const name of directories(parent).filter(name => name.startsWith('.upload-'))) {
      const temporary = join(parent, name)
      if (Date.now() - statSync(temporary).mtimeMs > stagingAge) {
        rmSync(temporary, { recursive: true, force: true })
      }
    }
    for (const key of directories(parent).filter(key => pathPattern.test(key))) {
      const directory = join(parent, key)
      for (const name of directories(directory)) {
        const [recordKey, manifest] = name.split('.')
        if (!pathPattern.test(recordKey) || !pathPattern.test(manifest)) continue
        const location = join(directory, name)
        if (location === folder) continue
        const submitted = existsSync(join(root, 'posts', recordKey))
        if (!submitted && Date.now() - statSync(location).mtimeMs > stagingAge) {
          rmSync(location, { recursive: true, force: true })
          continue
        }
        const raw = readOptional(join(location, 'manifest'))
        if (!raw) continue
        const { size } = validateManifest(raw)
        disk += size
        if (!submitted) {
          staged += size
          if (key === authorKey) own += size
        }
      }
    }
    for (const entry of transfers.values()) {
      disk += entry.size
      if (entry.upload) {
        staged += entry.size
        if (entry.author === author) own += entry.size
      }
    }
    requireThat(disk + item.size <= diskLimit && (!upload ||
      (staged + item.size <= stagingLimit && own + item.size <= authorLimit)),
    'Media storage quota reached')
    mkdirSync(authorFolder, { mode: 0o700, recursive: true })
    syncDirectory(root)
    syncDirectory(parent)
    return folder
  }

  async function checkManifest(bytes, item) {
    requireThat(await verifyBlock(bytes, item.id), 'Attachment manifest hash mismatch')
    const manifest = validateManifest(bytes)
    requireThat(manifest.size === item.size, 'Attachment size does not match its manifest')
    return manifest
  }

  async function stage(author, id, item, incoming) {
    validateMedia(item)
    requireThat(item.size <= maxMediaBytes, 'Attachment is too large')
    const folder = folderFor(author, id, item)
    const existing = readOptional(join(folder, 'manifest'))
    if (existing) {
      const manifest = await checkManifest(existing, item)
      if (manifest.chunks.every(hash => existsSync(join(folder, hash)))) {
        await readChunk({ item, folder }, manifest, 0, false)
        return
      }
    }
    requireThat(!transfers.has(folder) && transfers.size < 4, 'Attachment upload is busy. Retry shortly.')
    reserve(author, id, item, true)
    transfers.set(folder, { size: item.size, author, upload: true })
    let temporary
    try {
      temporary = mkdtempSync(join(parent, '.upload-'))
      let size = 0, used = 0
      const chunks = []
      const buffer = Buffer.allocUnsafe(chunkSize)
      async function saveChunk() {
        const bytes = buffer.subarray(0, used)
        if (!chunks.length) requireThat(matchesMedia(bytes, item.mime), 'File format does not match its media type')
        const hash = await blockId(bytes)
        persist(temporary, hash, bytes)
        chunks.push(hash)
        used = 0
      }
      for await (const part of incoming) {
        size += part.length
        requireThat(size <= item.size, 'Upload exceeds the signed size')
        let offset = 0
        while (offset < part.length) {
          const count = Math.min(chunkSize - used, part.length - offset)
          buffer.set(part.subarray(offset, offset + count), used)
          offset += count
          used += count
          if (used === chunkSize) await saveChunk()
        }
      }
      requireThat(size === item.size, 'Upload does not match the signed size')
      if (used) await saveChunk()
      const manifest = createManifest(size, chunks)
      await checkManifest(manifest, item)
      persist(temporary, 'manifest', manifest)
      if (existsSync(folder)) {
        for (const hash of chunks) persist(folder, hash, readOptional(join(temporary, hash)))
      } else {
        renameSync(temporary, folder)
        syncDirectory(join(parent, recordPath(author)))
      }
    } finally {
      if (temporary) rmSync(temporary, { recursive: true, force: true })
      transfers.delete(folder)
    }
  }

  async function approved(profileKey, manifestId) {
    const id = base64Encode(decodeHash(profileKey, 32, true))
    const bytes = await store.getPost(id)
    if (!bytes) return null
    const record = parseJson(bytes)
    const post = await verifySocialRecord(record)
    if (post.type === 'profile') return null
    const item = post.media?.find(entry => entry.id === manifestId)
    if (!item || post.id !== id || !post.wiredove || item.size > maxMediaBytes ||
        post.media.reduce((total, entry) => total + entry.size, 0) > maxPostMediaBytes) return null
    return { id, item, folder: folderFor(post.author, id, item), author: post.author,
      source: readOptional(join(root, 'media-sources', profileKey))?.toString(),
      wiredoveSource: readOptional(join(root, 'wiredove-sources', profileKey))?.toString() }
  }

  async function fetchBlock(access, hash, limit) {
    await store.enqueueBlock(hash)
    if (access.wiredoveSource) {
      const url = new URL('/blobs/' + hash, wiredoveMediaOrigin ?? access.wiredoveSource)
      return limitedResponse(await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) }), limit)
    }
    requireThat(access.source, 'No configured source has this attachment')
    const url = new URL('/blocks/' + hash, access.source)
    url.searchParams.set('post', recordPath(access.id))
    url.searchParams.set('media', access.item.id)
    return limitedResponse(await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) }), limit)
  }

  function oncePerBlock(key, load) {
    if (!pendingFetch.has(key)) {
      requireThat(pendingFetch.size < 32, 'Media fetch is busy. Retry shortly.')
      pendingFetch.set(key, load().finally(() => pendingFetch.delete(key)))
    }
    return pendingFetch.get(key)
  }

  async function manifestBytes(access, remote) {
    const path = join(access.folder, 'manifest')
    const durable = await store.getBlock(access.item.id, maxManifest)
    if (durable) return durable
    const historical = readOptional(path)
    if (historical || !remote) return historical
    return oncePerBlock(path, async () => {
      const bytes = await fetchBlock(access, access.item.id, maxManifest)
      await checkManifest(bytes, access.item)
      await store.putBlock(access.item.id, bytes)
      return bytes
    })
  }

  async function readChunk(access, manifest, index, remote) {
    const hash = manifest.chunks[index]
    const path = join(access.folder, hash)
    const expected = Math.min(chunkSize, manifest.size - index * chunkSize)
    async function inspect(bytes) {
      requireThat(bytes?.length === expected && await verifyBlock(bytes, hash), 'Corrupt attachment chunk')
      if (index === 0) requireThat(matchesMedia(bytes, access.item.mime), 'Unsupported attachment format')
      return bytes
    }
    const local = readOptional(path)
    if (!access.id) return local && inspect(local)
    const durable = await store.getBlock(hash, expected)
    if (durable) return inspect(durable)
    if (local && !access.publishing) return inspect(local)
    if (!local && !remote) return undefined
    return oncePerBlock(path, async () => {
      const bytes = await inspect(local ?? await fetchBlock(access, hash, expected))
      await store.putBlock(hash, bytes)
      return bytes
    })
  }

  return {
    stage,
    async *file(post, item) {
      const access = { item, folder: folderFor(post.author, post.id, item) }
      const staged = readOptional(join(access.folder, 'manifest'))
      if (!staged) access.id = post.id
      const bytes = staged ?? await manifestBytes(access, false)
      requireThat(bytes, 'Local attachment is missing')
      const manifest = await checkManifest(bytes, item)
      for (let index = 0; index < manifest.chunks.length; index++) {
        const chunk = await readChunk(access, manifest, index, false)
        requireThat(chunk, 'Local attachment is incomplete')
        yield chunk
      }
    },
    async upload(request, response, recordKey, manifestId) {
      try {
        const grant = readGrant(request)
        const author = grant.signature.slice(0, 44)
        const { body, timestamp } = await verifyUploadGrant(grant, author)
        const age = Date.now() - timestamp
        requireThat(body.anbot === 1 && body.type === 'andfs-upload-v1' && body.purpose === 'post-media' &&
          body.origin === origin && recordPath(body.postId) === recordKey && body.manifest === manifestId &&
          age >= -60000 && age <= 300000, 'Invalid upload authorization')
        const item = { id: manifestId, mime: body.mime, size: body.size }
        await stage(author, body.postId, item, request.iterator({ destroyOnReturn: false }))
        request.resume()
        response.writeHead(204).end()
      } catch (error) {
        request.resume()
        response.writeHead(422).end(error.message + '\n')
      }
    },
    async requireStaged(post) {
      if (!post.media?.length) return
      requireMediaBudget(post.media)
      const published = await store.getPost(post.id)
      for (const item of post.media) {
        const folder = folderFor(post.author, post.id, item)
        const bytes = readOptional(join(folder, 'manifest')) ?? (published && await store.getBlock(item.id, maxManifest))
        requireThat(bytes, 'Upload the referenced attachments before submitting')
        const manifest = await checkManifest(bytes, item)
        for (const index of manifest.chunks.keys()) {
          const chunk = await readChunk({ item, folder, id: post.id, publishing: true }, manifest, index, false)
          requireThat(chunk, 'Upload is incomplete')
        }
        await store.putBlock(item.id, bytes)
      }
    },
    async attachmentBlock(hash, recordKey, manifestId) {
      const access = await approved(recordKey, manifestId)
      if (!access) return undefined
      const raw = await manifestBytes(access, false)
      if (!raw) return undefined
      const manifest = await checkManifest(raw, access.item)
      const index = manifest.chunks.indexOf(hash)
      return hash === manifestId ? raw : index >= 0 ? readChunk(access, manifest, index, false) : undefined
    },
    async block(response, hash, recordKey, manifestId) {
      try {
        const bytes = await this.attachmentBlock(hash, recordKey, manifestId)
        requireThat(bytes, 'Unknown block')
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length,
          'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=86400' }).end(bytes)
      } catch {
        response.writeHead(404).end('Unknown block\n')
      }
    },
    async serve(request, response, recordKey, manifestId) {
      let access
      try {
        access = await approved(recordKey, manifestId)
        if (!access) return false
        const raw = await manifestBytes(access, true)
        requireThat(raw, 'Attachment unavailable')
        const manifest = await checkManifest(raw, access.item)
        const range = byteRange(request.headers.range, manifest.size)
        if (!range) {
          response.writeHead(416, { 'Content-Range': `bytes */${manifest.size}` }).end()
          return true
        }
        const [start, end, status] = range
        const first = Math.floor(start / chunkSize)
        const last = Math.floor(end / chunkSize)
        const headers = { 'Content-Type': access.item.mime, 'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=86400' }
        if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${manifest.size}`
        if (request.method === 'HEAD') {
          response.writeHead(status, headers).end()
          return true
        }
        const beginning = await readChunk(access, manifest, 0, true)
        const firstChunk = first === 0 ? beginning : await readChunk(access, manifest, first, true)
        response.writeHead(status, headers)
        await pipeline(Readable.from((async function * () {
          for (let index = first; index <= last; index++) {
            const bytes = index === first ? firstChunk : await readChunk(access, manifest, index, true)
            const offset = index * chunkSize
            yield bytes.subarray(Math.max(0, start - offset), end - offset + 1)
          }
        })()), response)
      } catch (error) {
        console.error(error.message)
        if (response.headersSent) response.destroy()
        else response.writeHead(503).end('Attachment unavailable\n')
      }
      return true
    }
  }
}
