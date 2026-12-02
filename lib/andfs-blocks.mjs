import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { openDirectoryStore } from './durable-node.mjs'

const maxBlockBytes = 1024 * 1024
const digest = bytes => createHash('sha256').update(bytes).digest('base64url')

export function openAndfsBlocks(dataDir) {
  const store = openDirectoryStore(join(dataDir, 'andfs-blocks'))
  store.initialize()

  return async (request, localWrite) => {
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
    if (!/^[A-Za-z0-9_-]{43}$/.test(hash)) {
      // /blobs/ also serves 44-character legacy blobs through the blob
      // handler, so a non-AndFS hash there falls through instead of 400ing.
      return viaBlobs ? null : new Response(null, { status: 400 })
    }
    // The /blobs/ alias is read-only: AndFS blocks are written through
    // /andfs/blocks/ (PUT is loopback-only there), so other methods on
    // /blobs/ fall through to the legacy blob handler.
    if (viaBlobs && request.method !== 'GET' && request.method !== 'HEAD') return null

    if (request.method === 'GET' || request.method === 'HEAD') {
      const bytes = store.get(hash, maxBlockBytes)
      if (!bytes) return new Response(null, { status: 404, headers: { 'access-control-allow-origin': '*' } })
      if (digest(bytes) !== hash) throw new Error('Corrupt APDS AndFS block: ' + hash)
      return new Response(request.method === 'HEAD' ? null : bytes, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length),
          'cache-control': 'public, max-age=31536000, immutable',
          'access-control-allow-origin': '*',
        },
      })
    }
    if (request.method !== 'PUT') {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD, PUT' } })
    }
    if (!localWrite || request.headers.has('origin')) return new Response(null, { status: 403 })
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
    const created = store.put(hash, bytes)
    if (!created && digest(store.get(hash, maxBlockBytes)) !== hash) {
      throw new Error('Corrupt APDS AndFS block: ' + hash)
    }
    return new Response(null, { status: created ? 201 : 204 })
  }
}
