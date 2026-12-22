// Sync test shim: proxies a real node and tampers with responses per mode,
// so sync tests can offer corrupt records and blocks deterministically.
// Usage: node test/sync-shim.mjs --upstream BASE --port PORT --mode MODE [--delay-ms MS] [--log-poll]
// Modes: tamper-record (rewrites a git-update commit without re-signing),
// tamper-block (flips a byte in every block response), tamper-post
// (rewrites a post's text without re-signing), omit-batch (omits an
// advertised record from exact batches), drop-post (removes one
// record, --drop-id ID, from poll responses while still serving it by ID,
// so a test can prove gap repair used direct retrieval and not the poll),
// tamper-heads (rewrites the first advertised head's author,
// --replace-author KEY, so a test can prove the pull checks the
// advertised author), delay (waits --delay-ms before proxying, logging
// the in-flight request count so tests can prove a client never runs two
// pulls at once), passthrough (no tampering). --log-poll logs every
// /records/sync request URL to stderr so tests can prove a pull resumed
// from a stored cursor. Tampering is logged to stderr so tests can prove the
// shim actually interfered.
import { createServer } from 'node:http'

const args = process.argv.slice(2)
const get = name => {
  const index = args.indexOf(name)
  if (index === -1 || index + 1 >= args.length) throw new Error(`Missing ${name}`)
  return args[index + 1]
}
const upstream = get('--upstream').replace(/\/+$/, '')
const port = Number(get('--port'))
const mode = get('--mode')
if (!['tamper-record', 'tamper-block', 'tamper-post', 'omit-batch', 'drop-post', 'tamper-heads', 'delay', 'passthrough'].includes(mode)) throw new Error('Unknown mode')
const logPoll = args.includes('--log-poll')
const dropArg = args.indexOf('--drop-id')
const dropId = dropArg === -1 ? null : args[dropArg + 1]
if (['drop-post', 'omit-batch'].includes(mode) && !dropId) throw new Error('Omission mode requires --drop-id')
const replaceArg = args.indexOf('--replace-author')
const replaceAuthor = replaceArg === -1 ? null : args[replaceArg + 1]
if (mode === 'tamper-heads' && !replaceAuthor) throw new Error('tamper-heads requires --replace-author')
const delayArg = args.indexOf('--delay-ms')
const delayMs = delayArg === -1 ? 0 : Number(args[delayArg + 1])
if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new Error('Invalid --delay-ms')
let inFlight = 0

const server = createServer(async (request, response) => {
  const sync = new URL(request.url, upstream)
  const exact = sync.pathname === '/records/sync' && sync.searchParams.has('id')
  if (logPoll && request.url.startsWith('/records/sync')) console.error(`poll ${request.url}`)
  // Delay mode proves a client never runs two pulls at once: count only
  // the pull client's endpoints. A live WebSocket handshake to
  // /gossip/live is a separate subscription, not a pull, and must not
  // count toward pull concurrency.
  const isPull = request.url.startsWith('/records/sync') || request.url.startsWith('/gossip/heads') ||
    request.url.startsWith('/blocks/')
  if (mode === 'delay' && isPull) {
    inFlight++
    console.error(`in-flight: ${inFlight}`)
  }
  try {
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs))
    const upstreamResponse = await fetch(upstream + request.url, { redirect: 'error' })
    let bytes = new Uint8Array(await upstreamResponse.arrayBuffer())
    if (upstreamResponse.ok && exact && mode === 'tamper-record') {
      const body = JSON.parse(new TextDecoder().decode(bytes))
      const target = body.records.find(record => /^type: git-update$/m.test(record.content))
      if (target) {
        const tampered = target.content.replace(/^(commit: )[0-9a-f]{40}$/m, '$1' + '0'.repeat(40))
        if (tampered !== target.content) {
          target.content = tampered
          bytes = new TextEncoder().encode(JSON.stringify(body))
          console.error(`tampered record ${target.id}`)
        }
      }
    }
    if (upstreamResponse.ok && exact && mode === 'tamper-post') {
      const body = JSON.parse(new TextDecoder().decode(bytes))
      const target = body.records.find(record => record.content.startsWith('---\n') &&
        !record.content.includes('type: git-'))
      if (target) {
        target.content += '\nTampered post text'
        bytes = new TextEncoder().encode(JSON.stringify(body))
        console.error(`tampered post ${target.id}`)
      }
    }
    if (upstreamResponse.ok && exact && mode === 'omit-batch') {
      const body = JSON.parse(new TextDecoder().decode(bytes))
      const before = body.records.length
      body.records = body.records.filter(record => record.id !== dropId)
      if (body.records.length !== before) {
        bytes = new TextEncoder().encode(JSON.stringify(body))
        console.error(`omitted advertised record ${dropId}`)
      }
    }
    if (upstreamResponse.ok && sync.pathname === '/records/sync' && !exact && mode === 'drop-post') {
      const body = JSON.parse(new TextDecoder().decode(bytes))
      const before = body.ids.length
      body.ids = body.ids.filter(id => id !== dropId)
      if (body.ids.length !== before) {
        bytes = new TextEncoder().encode(JSON.stringify(body))
        console.error(`dropped post ${dropId}`)
      }
    }
    if (upstreamResponse.ok && request.url.startsWith('/gossip/heads') && mode === 'tamper-heads') {
      const body = JSON.parse(new TextDecoder().decode(bytes))
      if (body.heads?.length) {
        const target = body.heads[0]
        target.author = replaceAuthor
        bytes = new TextEncoder().encode(JSON.stringify(body))
        console.error(`tampered heads ${target.id}`)
      }
    }
    if (upstreamResponse.ok && request.url.startsWith('/blocks/') && mode === 'tamper-block' && bytes.length > 0) {
      bytes = bytes.slice()
      bytes[0] ^= 1
      console.error(`tampered block ${request.url}`)
    }
    response.writeHead(upstreamResponse.status, {
      'Content-Type': upstreamResponse.headers.get('content-type') ?? 'application/octet-stream',
      'Access-Control-Allow-Origin': '*'
    }).end(bytes)
  } catch (error) {
    console.error(error.message)
    if (!response.headersSent) response.writeHead(502).end('Shim upstream failed\n')
  } finally {
    if (mode === 'delay' && isPull) inFlight--
  }
})
server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}`))
