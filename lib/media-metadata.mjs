import { join } from 'node:path'
import { openDirectoryStore } from './durable-node.mjs'

const hash = /^[A-Za-z0-9_-]{43}$/
const author = /^[A-Za-z0-9+/]{43}=$/

export function openMediaMetadata(dataDir, blocks) {
  const store = openDirectoryStore(join(dataDir, 'wiredove-media'))
  store.initialize()

  const read = id => {
    const bytes = store.get(id)
    return bytes && JSON.parse(Buffer.from(bytes))
  }

  return async (request, localWrite) => {
    const url = new URL(request.url)
    const root = '/andfs/media'
    if (url.pathname !== root && !url.pathname.startsWith(root + '/')) return null
    const headers = { 'cache-control': 'no-store' }
    if (url.pathname === root) {
      if (!localWrite || request.headers.has('origin')) return new Response(null, { status: 403, headers })
      if (request.method !== 'GET') return new Response(null, { status: 405, headers })
      return Response.json(store.keys().map(read), { headers })
    }
    const id = url.pathname.slice(root.length + 1)
    if (!hash.test(id)) return new Response(null, { status: 400, headers })
    if (request.method === 'GET') {
      const row = read(id)
      return row ? Response.json(row, { headers }) : new Response(null, { status: 404, headers })
    }
    if (request.method !== 'PUT') return new Response(null, { status: 405, headers })
    if (!localWrite || request.headers.has('origin')) return new Response(null, { status: 403, headers })
    let size = 0
    const chunks = []
    for await (const chunk of request.body ?? []) {
      size += chunk.length
      if (size > 2048) return new Response(null, { status: 413, headers })
      chunks.push(chunk)
    }
    let row
    try { row = JSON.parse(Buffer.concat(chunks, size)) }
    catch { return new Response(null, { status: 400, headers }) }
    if (row?.andfs !== id || typeof row.mime !== 'string' || !/^(audio|image|video)\/[a-z0-9.+-]+$/.test(row.mime) ||
        !Number.isSafeInteger(row.media_size) || row.media_size < 1 || !author.test(row.author)) {
      return new Response(null, { status: 422, headers })
    }
    const manifest = await blocks(new Request(new URL('/andfs/blocks/' + id, url), { method: 'HEAD' }))
    if (!manifest.ok) return new Response(null, { status: 409, headers })
    const previous = read(id)
    if (previous && (previous.mime !== row.mime || previous.media_size !== row.media_size)) {
      return new Response(null, { status: 409, headers })
    }
    const saved = { andfs: id, mime: row.mime, media_size: row.media_size, author: row.author }
    const created = store.put(id, Buffer.from(JSON.stringify(saved)))
    return Response.json(read(id), { status: created ? 201 : 200, headers })
  }
}
