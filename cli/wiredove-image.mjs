import { join } from 'node:path'
import { base64Decode, chunkSize, maxManifest, parseJson, recordPath, requireThat,
  validateManifest, verifyBlock } from './core.mjs'
import { matchesMedia } from './media.mjs'
import { verifyWiredoveRecord } from './social.mjs'
import { createFsStore, readOptional } from './storage.mjs'
import { gossip, hashString } from './wiredove-sync.mjs'

const maxImageBytes = 8 * 1024 * 1024
const types = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

async function fetchBlock(store, origin, hash, maxBytes) {
  const existing = await store.getBlock(hash, maxBytes)
  if (existing) return existing
  await store.enqueueBlock(hash)
  const response = await fetch(new URL('/blobs/' + hash, origin), {
    redirect: 'error', signal: AbortSignal.timeout(5000)
  })
  requireThat(response.ok, 'Image block unavailable')
  const chunks = []
  let length = 0
  for await (const bytes of response.body) {
    length += bytes.length
    requireThat(length <= maxBytes, 'Image block exceeds its allowed size')
    chunks.push(bytes)
  }
  const result = Buffer.concat(chunks, length)
  requireThat(await verifyBlock(result, hash), 'Image block did not verify')
  await store.putBlock(hash, result)
  return result
}

export async function readLegacyWiredoveImage(origin, hash) {
  for (const value of await gossip(origin, hash)) {
    const image = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(value)
    if (image && image[2].length <= maxImageBytes * 4 / 3 + 4 && await hashString(value) === hash &&
        matchesMedia(base64Decode(image[2]), 'image/' + image[1])) return value
  }
}

export async function serveWiredoveImage(root, response, id, hash, mediaOrigin) {
  try {
    requireThat(/^(?:[A-Za-z0-9_-]{43}|[A-Za-z0-9+/]{43}=)$/.test(hash ?? ''), 'Invalid image hash')
    const store = createFsStore(root)
    const raw = await store.getPost(id)
    const post = raw && await verifyWiredoveRecord(parseJson(raw))
    const inline = (post?.markdown ?? '').matchAll(/!\[[^\]\n]*\]\((?:\/?#([A-Za-z0-9_-]{43})|([A-Za-z0-9+/]{43}=))\)/g)
    const referenced = post?.image === hash || post?.image === '/#' + hash || post?.image === '#' + hash ||
      [...inline].some(([, manifest, legacy]) => (manifest ?? legacy) === hash)
    requireThat(post?.id === id && referenced, 'Unknown image')
    const source = readOptional(join(root, 'wiredove-sources', recordPath(id)))
    requireThat(source, 'No Wiredove source for image')
    const origin = source.toString()
    let bytes
    if (/^[A-Za-z0-9_-]{43}$/.test(hash)) {
      const blocksOrigin = mediaOrigin ?? origin
      const manifest = validateManifest(await fetchBlock(store, blocksOrigin, hash, maxManifest))
      requireThat(manifest.size > 0 && manifest.size <= maxImageBytes, 'Image exceeds its allowed size')
      const chunks = []
      for (const [index, id] of manifest.chunks.entries()) {
        const size = Math.min(chunkSize, manifest.size - index * chunkSize)
        const chunk = await fetchBlock(store, blocksOrigin, id, size)
        requireThat(chunk.length === size, 'Wrong image chunk size')
        chunks.push(chunk)
      }
      bytes = Buffer.concat(chunks)
    } else {
      const image = await readLegacyWiredoveImage(origin, hash)
      if (image) bytes = base64Decode(image.slice(image.indexOf(',') + 1))
    }
    const mime = bytes && types.find(type => matchesMedia(bytes, type))
    requireThat(mime, 'Image format not supported')
    response.writeHead(200, { 'Content-Type': mime, 'Content-Length': bytes.length,
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=86400' }).end(bytes)
  } catch {
    response.writeHead(404).end('Image unavailable\n')
  }
}
