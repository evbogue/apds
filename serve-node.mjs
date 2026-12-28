import { createHash } from 'node:crypto'
import { verifyGitRecord } from './cli/git-records.mjs'
import { createServer } from 'node:http'
import { createReadStream, readFileSync, statfsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { WebSocketServer } from 'ws'
import { apds } from './apds.js'
import { createRelay, connectPeer, isStaticAsset } from './relay-server.js'
import { createGitGossip } from './lib/git-gossip.mjs'
import { attachGitPeer } from './lib/git-peer.mjs'
import { parseDeleteRequests } from './lib/delete-requests.js'
import { openAndfsBlocks } from './lib/andfs-blocks.mjs'
import { openMediaMetadata } from './lib/media-metadata.mjs'
import { openRecordInventory } from './lib/record-inventory.mjs'
import { openRelayStore } from './lib/relay-node-store.mjs'
import { openDirectoryStore } from './lib/durable-node.mjs'
import { localGitClones } from './lib/local-git-clones.mjs'
import { openContentSignature } from './cli/core.mjs'

const { APDS_DATA_DIR, APDS_HOST = '127.0.0.1', APDS_PORT = '9000', APDS_PEER } = process.env
if (!APDS_DATA_DIR) throw new Error('Set APDS_DATA_DIR to a private relay data directory')

const types = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  png: 'image/png'
}

async function serveStatic(request, filename = new URL(request.url).pathname) {
  if (filename === '/') filename = '/index.html'
  const headers = new Headers({ 'Access-Control-Allow-Origin': '*' })
  // Serve browser assets only. A state directory can live inside the checkout.
  if (!isStaticAsset(filename)) {
    return new Response('Not found', { status: 404, headers })
  }
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response('Method not allowed', { status: 405, headers })
  }
  const file = new URL('.' + filename, import.meta.url)
  const info = await stat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info?.isFile()) return new Response('Not found', { status: 404, headers })
  headers.set('Content-Type', types[filename.split('.').pop()])
  headers.set('Content-Length', info.size)
  const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file))
  return new Response(body, { headers })
}

const andfsBlocks = openAndfsBlocks(APDS_DATA_DIR, {
  origins: (process.env.APDS_BLOCK_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean)
})
const media = openMediaMetadata(APDS_DATA_DIR, andfsBlocks)
const repositories = (process.env.APDS_GIT_REPOS ?? '').split(',').map(value => value.trim()).filter(Boolean)
if (repositories.some(id => !/^[A-Za-z0-9_-]{43}$/.test(id))) throw Error('APDS_GIT_REPOS requires full repository IDs')
const mediaQuota = Number(process.env.APDS_MEDIA_QUOTA_BYTES || 10 * 1024 ** 3)
if (!Number.isSafeInteger(mediaQuota) || mediaQuota < 1) throw Error('APDS_MEDIA_QUOTA_BYTES must be a positive byte count')
const gitGossip = createGitGossip({ apds, blocks: andfsBlocks, repositories, media, mediaQuota,
  // Leave the disk usable: replicated media never takes the last 2 GiB.
  hasSpace(size) {
    const { bavail, bsize } = statfsSync(APDS_DATA_DIR)
    return bavail * bsize - size >= 2 * 1024 ** 3
  },
  gitJobs: openDirectoryStore(join(APDS_DATA_DIR, 'git-transfers')),
  imageJobs: openDirectoryStore(join(APDS_DATA_DIR, 'image-reconciliation')) })
const store = openRelayStore(APDS_DATA_DIR)
const privateStore = openRelayStore(join(APDS_DATA_DIR, 'private-v1'))
async function openSignature(envelope) {
  // WebCrypto verifies the signature off the relay's JavaScript thread.
  const { timestamp, contentHash } = await openContentSignature(envelope)
  return String(timestamp).padStart(13, '0') + contentHash
}

const { APDS_DELETE_REQUESTS } = process.env
const deleteRequests = APDS_DELETE_REQUESTS ? parseDeleteRequests(readFileSync(APDS_DELETE_REQUESTS, 'utf8')) : []
const relay = await createRelay({ apds, serveStatic, store, privateStore, gitGossip, openSignature, deleteRequests })
// Only remember updates admitted by the loopback writer. Reannounce the
// original signed tip on the configured outbound connection, never to
// arbitrary connecting browsers. Peers request dependencies normally.
const outgoing = APDS_PEER ? openDirectoryStore(join(APDS_DATA_DIR, 'git-outgoing')) : null
outgoing?.initialize()
const records = openRecordInventory(apds, store, async record => {
  if (outgoing && /^type:\s*git-update\s*$/m.test(record.content)) {
    const author = record.signature.slice(0, 44)
    const verified = await verifyGitRecord(record, author).catch(() => null)
    if (verified?.body.type === 'git-update') {
      const { repo, ref } = verified.body
      const key = createHash('sha256').update(JSON.stringify([repo.id, ref, author])).digest('base64url')
      outgoing.put(key, Buffer.from(record.id), { replace: true })
    }
  }
  await relay.publishRecord(record)
})
async function announceTips(socket) {
  for (const key of outgoing.keys()) {
    if (socket.readyState !== 1) return
    const id = Buffer.from(outgoing.get(key, 44)).toString()
    const record = await records.readGitEnvelope(id)
    if (!record || socket.readyState !== 1) continue
    socket.send(record.content)
    socket.send(record.signature)
  }
}
const clones = process.env.APDS_SERVE_GIT_CLONES === '1'
  ? localGitClones({ dataDir: APDS_DATA_DIR, repositories, records, blocks: andfsBlocks,
    wantGit: gitGossip.wantGit, recordReset: () => apds.getRecordReset() }) : null
const peers = new WebSocketServer({ noServer: true })
const gitPeers = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 })
const server = createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(incoming.url, 'http://relay.invalid')
    if (clones?.handle(incoming, outgoing, url)) return
    const request = new Request(url, {
      method: incoming.method,
      headers: incoming.headers,
      ...(!['GET', 'HEAD'].includes(incoming.method)
        ? { body: Readable.toWeb(incoming), duplex: 'half' }
        : {})
    })
    const remote = incoming.socket.remoteAddress
    const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
    const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(incoming.headers.host ?? '')
    const localWrite = local && localHost
    if (localWrite && clones && await clones.browse(incoming, outgoing, url)) return
    const status = url.pathname === '/andfs/images/status' && request.method === 'GET' && localWrite
      ? Response.json(gitGossip.imageStatus(), { headers: { 'cache-control': 'no-store' } }) : null
    const response = status ?? await andfsBlocks(request, localWrite) ?? await media(request, localWrite)
      ?? await records(request, localWrite) ?? await relay.handle(request)
    outgoing.writeHead(response.status, Object.fromEntries(response.headers))
    if (response.body && incoming.method !== 'HEAD') {
      await pipeline(Readable.fromWeb(response.body), outgoing)
    } else {
      await response.body?.cancel()
      outgoing.end()
    }
  } catch (error) {
    console.error('[relay] HTTP adapter failed', error)
    if (outgoing.headersSent) outgoing.destroy()
    else outgoing.writeHead(500).end()
  }
})

server.on('upgrade', (request, socket, head) => {
  const { pathname } = new URL(request.url, 'http://relay.invalid')
  if (pathname === '/andfs/peer') {
    gitPeers.handleUpgrade(request, socket, head, ws => {
      ws.on('error', error => console.error('[git peer] WebSocket failed', error))
      attachGitPeer(ws, apds, andfsBlocks, relay.publishRecord, APDS_DATA_DIR)
    })
    return
  }
  if (pathname !== '/') {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return
  }
  peers.handleUpgrade(request, socket, head, ws => {
    ws.on('error', error => console.error('[relay] WebSocket failed', error))
    relay.attachSocket(ws)
    ws.onopen()
  })
})

let stopPeer
server.listen(Number(APDS_PORT), APDS_HOST, () => {
  const { address, port } = server.address()
  clones?.start()
  console.log(`APDS Node listening on ${address}:${port}`)
  if (APDS_PEER) stopPeer = connectPeer(relay, APDS_PEER, announceTips, {
    replicateIntervalMs: Number(process.env.APDS_REPLICATE_MS ?? 30000)
  })
  else console.log('[peer] Offline mode (no upstream configured)')
})
function shutdown() {
  clones?.stop()
  stopPeer?.()
  relay.stop()
  for (const ws of peers.clients) ws.terminate()
  peers.close()
  for (const ws of gitPeers.clients) ws.terminate()
  gitPeers.close()
  server.close(async () => {
    await clones?.close()
    process.exit(0)
  })
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
