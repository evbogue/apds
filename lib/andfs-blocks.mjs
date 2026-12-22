import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { openDirectoryStore } from './durable-node.mjs'

const maxBlockBytes = 1024 * 1024
const digest = bytes => createHash('sha256').update(bytes).digest('base64url')

const validHash = /^[A-Za-z0-9_-]{43}$/
const queueLimit = 4096
const attemptLimit = 8
const backgroundLimit = attemptLimit - 2

export function openAndfsBlocks(dataDir, { origins = [] } = {}) {
  const store = openDirectoryStore(join(dataDir, 'andfs-blocks'))
  store.initialize()
  const jobs = openDirectoryStore(join(dataDir, 'block-queue'))
  jobs.initialize()
  const queued = new Set(jobs.keys().filter(key => validHash.test(key)))
  const inFlight = new Map()
  const retryAt = new Map()
  const sources = [...new Set(origins)].map(origin => {
    const url = new URL(origin)
    if (!['https:', 'http:'].includes(url.protocol) || url.href !== url.origin + '/') {
      throw Error('APDS_BLOCK_ORIGINS requires HTTP(S) origins')
    }
    return async hash => {
      const response = await fetch(new URL('/andfs/blocks/' + hash, url), {
        redirect: 'error', signal: AbortSignal.timeout(5000)
      })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw Error('HTTP block unavailable')
      }
      const bytes = new Uint8Array(maxBlockBytes)
      let size = 0
      for await (const chunk of response.body) {
        if (size + chunk.length > bytes.length) throw Error('HTTP block exceeds limit')
        bytes.set(chunk, size)
        size += chunk.length
      }
      return bytes.subarray(0, size)
    }
  })

  function complete(hash) {
    if (!queued.has(hash)) return
    jobs.remove(hash)
    queued.delete(hash)
    retryAt.delete(hash)
  }

  function save(hash, bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length > maxBlockBytes || digest(bytes) !== hash) {
      throw Error('Invalid APDS AndFS block')
    }
    const created = store.put(hash, bytes)
    if (!created && digest(store.get(hash, maxBlockBytes)) !== hash) {
      throw Error('Corrupt APDS AndFS block: ' + hash)
    }
    complete(hash)
    return created
  }

  function enqueue(hash) {
    if (!validHash.test(hash)) throw Error('Invalid AndFS block hash')
    if (queued.has(hash) || read(hash)) return true
    if (queued.size >= queueLimit) return false
    jobs.put(hash, new Uint8Array())
    queued.add(hash)
    return true
  }

  function read(hash) {
    const bytes = store.get(hash, maxBlockBytes)
    if (bytes && digest(bytes) !== hash) throw Error('Corrupt APDS AndFS block: ' + hash)
    if (bytes) complete(hash)
    return bytes
  }

  async function fetchBlock(hash, providers = []) {
    if (!validHash.test(hash)) throw Error('Invalid AndFS block hash')
    const existing = read(hash)
    if (existing) return existing
    const running = inFlight.get(hash)
    if (running) {
      running.providers.push(...providers)
      return running.promise
    }
    if (!enqueue(hash)) throw Error('AndFS block queue is full')
    if (!providers.length && !sources.length) throw Error('No AndFS block source is available')
    if (inFlight.size >= attemptLimit) {
      await Promise.race([...inFlight.values()].map(({ promise }) => promise.catch(() => {})))
      return fetchBlock(hash, providers)
    }
    const attempt = { providers: [...providers, ...sources] }
    attempt.promise = (async () => {
      let error
      for (const provider of attempt.providers) {
        try {
          const bytes = await provider(hash)
          save(hash, bytes)
          return bytes
        } catch (failure) {
          error = failure
          const saved = read(hash)
          if (saved) return saved
        }
      }
      // A missed hash must yield to later wants, even when its backoff
      // has expired before the next free background slot.
      if (queued.delete(hash)) queued.add(hash)
      retryAt.set(hash, Date.now() + 3000)
      throw error
    })()
    inFlight.set(hash, attempt)
    try { return await attempt.promise } finally { inFlight.delete(hash) }
  }

  const handle = async (request, localWrite) => {
    const { pathname } = new URL(request.url)
    const andfsPrefix = '/andfs/blocks/'
    const blobsPrefix = '/blobs/'
    let hash = null
    let viaBlobs = false
    if (pathname.startsWith(andfsPrefix)) hash = pathname.slice(andfsPrefix.length)
    else if (pathname.startsWith(blobsPrefix)) {
      hash = pathname.slice(blobsPrefix.length)
      viaBlobs = true
    } else return null
    if (!validHash.test(hash)) {
      // /blobs/ also serves 44-character legacy blobs through the blob
      // handler, so a non-AndFS hash there falls through instead of 400ing.
      return viaBlobs ? null : new Response(null, { status: 400 })
    }
    // The /blobs/ alias is read-only: AndFS blocks are written through
    // /andfs/blocks/ (PUT is loopback-only there), so other methods on
    // /blobs/ fall through to the legacy blob handler.
    if (viaBlobs && request.method !== 'GET' && request.method !== 'HEAD') return null

    if (request.method === 'GET' || request.method === 'HEAD') {
      const bytes = read(hash)
      if (!bytes) return new Response(null, { status: 404, headers: { 'access-control-allow-origin': '*' } })
      return new Response(request.method === 'HEAD' ? null : bytes, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length),
          'cache-control': 'public, max-age=31536000, immutable',
          'access-control-allow-origin': '*',
        },
      })
    }
    if (!['PUT', 'POST'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD, PUT, POST' } })
    }
    if (!localWrite || request.headers.has('origin')) return new Response(null, { status: 403 })
    if (request.method === 'POST') {
      return new Response(null, { status: enqueue(hash) ? 202 : 503 })
    }
    if (Number(request.headers.get('content-length')) > maxBlockBytes) {
      return new Response(null, { status: 413 })
    }

    const reader = request.body?.getReader()
    const chunks = []
    let length = 0
    if (reader) {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        length += value.length
        if (length > maxBlockBytes) {
          await reader.cancel()
          return new Response(null, { status: 413 })
        }
        chunks.push(value)
      }
    }
    const bytes = Buffer.concat(chunks, length)
    if (digest(bytes) !== hash) return new Response(null, { status: 422 })
    return new Response(null, { status: save(hash, bytes) ? 201 : 204 })
  }

  handle.readLocal = read
  handle.enqueueBlock = enqueue
  handle.fetchBlock = fetchBlock
  handle.hasRemoteSources = sources.length > 0
  handle.retryQueued = async (providers = []) => {
    if (!providers.length && !sources.length) return
    const now = Date.now()
    const ready = [...queued].filter(hash => !inFlight.has(hash) && (retryAt.get(hash) ?? 0) <= now)
    // Leave room for live publication and reader requests.
    const available = Math.max(0, backgroundLimit - inFlight.size)
    await Promise.allSettled(ready.slice(0, available).map(hash => fetchBlock(hash, providers)))
  }
  return handle
}
