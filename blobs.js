// HTTP blob retrieval for APDS.
//
// Serves raw blobs stored under their 44-character ANProto hash over HTTP,
// so any host (a relay, a personal server, an agent) can expose its local
// blob store without reimplementing routing, validation, or headers.
//
// Uses only global Request/Response. Works in Node 18+, browsers, and edge
// workers. No dependencies.
//
// Usage:
//
//   import { createBlobHandler } from './blobs.js'
//   import { apds } from './apds.js'
//
//   const serveBlob = createBlobHandler({ get: (hash) => apds.get(hash) })
//
//   // In a fetch-style handler:
//   const handle = async (request) => (await serveBlob(request)) ?? new Response('not found', { status: 404 })
//
//   // Node (node:http):
//   // convert the incoming message to a Request, or call handleBlobRequest()
//   // directly with a URL string (see below).
//
// The handler returns a Response when the request targets a blob, and null
// otherwise, so hosts can chain it with their other routes:
//
//   for (const handler of [serveBlob, serveApp, serveStatic]) {
//     const res = await handler(req)
//     if (res) return res
//   }

const HASH_RE = /^[A-Za-z0-9+/=]{44}$/

export const isBlobHash = (value) => typeof value === 'string' && HASH_RE.test(value)

// Best-effort content type from magic bytes. Falls back to
// application/octet-stream for unknown binary data.
export const sniffContentType = (bytes) => {
  if (!bytes || bytes.length < 4) { return 'application/octet-stream' }
  const b = bytes
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) { return 'image/png' }
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) { return 'image/jpeg' }
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) { return 'image/gif' }
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b.length > 11 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    return 'image/webp'
  }
  // Printable ASCII/UTF-8 text (signed messages, YAML) renders as text.
  let text = true
  const sample = b.subarray(0, Math.min(b.length, 512))
  for (let i = 0; i < sample.length; i++) {
    const c = sample[i]
    if (c === 0x09 || c === 0x0A || c === 0x0D) { continue }
    if (c < 0x20 || c === 0x7F) { text = false; break }
  }
  if (text) { return 'text/plain; charset=utf-8' }
  return 'application/octet-stream'
}

// Core logic against a URL string. Returns { status, headers, body }
// or null when the path is not a blob request. Useful for hosts that
// do not use the Fetch API Request/Response objects directly.
export const handleBlobRequest = async (urlString, { get, basePath = '/blobs' } = {}) => {
  let url
  try { url = new URL(urlString) } catch { return null }
  const prefix = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath
  if (!url.pathname.startsWith(prefix + '/')) { return null }
  let hash
  const segment = url.pathname.slice(prefix.length + 1)
  if (segment.includes('/')) { return null }
  try { hash = decodeURIComponent(segment) } catch { return null }
  if (!isBlobHash(hash)) {
    // A 43-character base64url hash is an AndFS block, not a legacy blob:
    // let another handler serve it instead of rejecting it here.
    if (/^[A-Za-z0-9_-]{43}$/.test(hash)) return null
    return { status: 400, headers: { 'content-type': 'text/plain' }, body: 'bad blob hash' }
  }
  let blob
  try { blob = await get(hash) } catch { blob = undefined }
  if (blob === undefined || blob === null) {
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'blob not found' }
  }
  const bytes = typeof blob === 'string' ? new TextEncoder().encode(blob) : blob
  return {
    status: 200,
    headers: {
      'content-type': sniffContentType(bytes),
      'content-length': String(bytes.length),
      'access-control-allow-origin': '*',
      // Blobs are content-addressed and immutable.
      'cache-control': 'public, max-age=31536000, immutable'
    },
    body: bytes
  }
}

// Fetch-API handler. Returns a Response for blob requests, null otherwise.
export const createBlobHandler = (options = {}) => {
  const { get, basePath = '/blobs' } = options
  if (typeof get !== 'function') { throw new Error('createBlobHandler requires a get(hash) function') }
  return async (request) => {
    const method = request.method ? request.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') { return null }
    if (method === 'OPTIONS') {
      const url = new URL(request.url)
      const prefix = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath
      if (!url.pathname.startsWith(prefix + '/')) { return null }
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, HEAD, OPTIONS',
          'access-control-max-age': '86400'
        }
      })
    }
    const result = await handleBlobRequest(request.url, { get, basePath })
    if (!result) { return null }
    const body = method === 'HEAD' ? null : result.body
    return new Response(body, { status: result.status, headers: result.headers })
  }
}
