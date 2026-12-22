import db from './db.json' with { type: 'json'}
import { createBlobHandler } from './blobs.js'
import { createGossip } from './gossip.js'
import { isDigest } from './lib/partition-store.js'
import { readRecordSyncPage } from './lib/record-sync.js'

export const isStaticAsset = path => /^\/(?:index\.html|[\w-]+\.js|lib\/[\w.-]+\.js|(?:share|events)\/(?:assets\/)?[\w.-]+\.(?:html|js|css|png))$/.test(path === '/' ? '/index.html' : path)

export async function createRelay({ apds, namespace = 'apdsv1', store, privateStore, serveStatic, gitGossip, openSignature }) {
  await apds.start(namespace, store, privateStore, openSignature)

  if (!await apds.pubkey()) {
    const keypair = await apds.generate()
    await apds.put('keypair', keypair)
    console.log('New keypair generated, your pubkey: ' + await apds.pubkey())
  } else {
    console.log('apdsbot started, your pubkey: ' + await apds.pubkey())
  }
  const sockets = new Set()
  const REQUEST_COOLDOWN_MS = 30000
  const requestCooldown = new Map()

  // Explicit blob retrieval over HTTP. Serves any blob in the local apds store
  // by its 44-character hash at GET /blobs/<hash>, with proper content types
  // (the directory() fallthrough below serves blobs as application/json).
  const serveBlob = createBlobHandler({ get: (hash) => apds.getPublic(hash) })

  const isHash = isDigest
  const canRequest = (hash) => {
    const now = Date.now()
    const last = requestCooldown.get(hash) || 0
    if (now - last < REQUEST_COOLDOWN_MS) { return false }
    requestCooldown.set(hash, now)
    return true
  }

  const requestFromPeer = (send, hash) => {
    if (!isHash(hash)) { return }
    if (!canRequest(hash)) { return }
    send(hash)
  }

  const broadcast = (msg, sender = null) => {
    sockets.forEach((peer) => {
      if (peer === sender) { return }
      if (peer.readyState === 1) { peer.send(msg) }
    })
  }

  const gossipQueue = createGossip({
    getPeers: () => sockets,
    has: async (hash) => !!(await apds.get(hash)),
    request: (peer, hash) => {
      if (peer.readyState === 1) peer.send(hash)
    },
    intervalMs: 10000,
  })
  gossipQueue.start()
  const gitTimer = gitGossip && setInterval(() => {
    gitGossip.scan(sockets).catch(error => console.error('[git gossip] scan failed', error))
    gitGossip.retryBlocks?.(sockets)?.catch(error => console.error('[block queue] scan failed', error))
  }, 3000)
  const imageTimer = gitGossip && setInterval(() => {
    gitGossip.scanImages(sockets).catch(error => console.error('[image gossip] scan failed', error))
  }, 5000)

  let legacyImageTimer
  let legacyImageRevision
  let stopped = false
  function scheduleLegacyImageScan() {
    if (legacyImageTimer !== undefined || legacyImageRevision === apds.getRecordRevision()) return
    legacyImageTimer = setTimeout(async () => {
      try {
        await apds.ensureOpenLog()
        const revision = apds.getRecordRevision()
        const records = [...await apds.query()]
        const hashes = new Set()
        for (const [index, record] of records.entries()) {
          if (stopped) return
          // One scan serves all connecting peers, with time for HTTP and WS
          // requests between batches of synchronous reads and YAML parsing.
          if (index && index % 32 === 0) await new Promise(resolve => setTimeout(resolve, 0))
          if (!record.text) continue
          const fields = await apds.parseYaml(record.text)
          if (isHash(fields.image)) hashes.add(fields.image)
          if (typeof fields.body !== 'string') continue
          for (const image of fields.body.matchAll(/!\[[^\n]*?\]\(([^\n]*?)\)/g)) {
            if (isHash(image[1])) hashes.add(image[1])
          }
        }
        let checked = 0
        for (const hash of hashes) {
          if (stopped) return
          if (checked++ % 32 === 0) await new Promise(resolve => setTimeout(resolve, 0))
          await gossipQueue.enqueue(hash)
        }
        legacyImageRevision = revision
      } catch (error) {
        console.error('[image gossip] legacy scan failed', error)
      } finally {
        legacyImageTimer = undefined
      }
    }, 1000)
  }

  const apdsbot = (ws, upstream = false) => {
    sockets.add(ws)
    ws.onopen = async () => {
      scheduleLegacyImageScan()
      if (!upstream) console.log('CONNECTED! inbound peer')
    }
    ws.onmessage = async (m) => {
      try {
        if (typeof m.data !== 'string') {
          await gitGossip?.receive(m.data, ws)
          return
        }
        await handleIncomingMessage(m.data, (msg) => {
          if (ws.readyState === 1) { ws.send(msg) }
        }, () => {}, ws)
      } catch (error) {
        console.error('[relay] message failed', error)
      }
    }
    const disconnected = () => {
      if (sockets.delete(ws) && !upstream) console.log('[relay] inbound peer disconnected')
    }
    ws.onclose = disconnected
    ws.onerror = disconnected
  }

  const handleIncomingMessage = async (msg, send, logger = () => {}, sender = null) => {
    if (isHash(msg)) {
      logger(`[gossip] recv hash ${msg}`)
      const latest = await apds.getLatest(msg)
      if (latest) { send(latest.sig) }
      const got = await apds.getPublic(msg)
      if (got) {
        send(got)
        gossipQueue.resolve(msg)
      } else {
        requestFromPeer(send, msg)
        await gossipQueue.enqueue(msg)
      }
      return
    }
    const { id, written, added, contentHash, missingBody } = await apds.ingest(msg)
    logger(`[gossip] recv blob ${id} ${String(msg).slice(0, 80)}`)
    gossipQueue.resolve(id)
    if (written || added) broadcast(msg, sender)
    if (missingBody) requestFromPeer(send, contentHash)
    const yaml = await apds.parseYaml(msg)
    if (gitGossip && ['git-update', 'git-writers'].includes(yaml.type) && yaml.repo?.format === 'anproto' &&
        isHash(yaml.repo.id) && !await apds.get(yaml.repo.id)) {
      requestFromPeer(send, yaml.repo.id)
    }
    if (gitGossip && yaml.type === 'git-update') {
      // Auto-pull on receipt: don't wait for the 3s scan timer. The scan
      // requests the bundle manifest+chunks from gossip peers; the old
      // tip keeps serving until the bundle is complete.
      gitGossip.scan(sockets).catch(error => console.error('[git gossip] receipt scan failed', error))
    }
    if (gitGossip && ['git-update', 'git-writers'].includes(yaml.type)) {
      for (const dependency of [yaml.policy, yaml.previousPolicy, yaml.base]) {
        if (isHash(dependency) && !await apds.get(dependency)) requestFromPeer(send, dependency)
      }
    }
    if (yaml.previous) {
      const prev = await apds.get(yaml.previous)
      if (!prev) {
        console.log('no previous')
        requestFromPeer(send, yaml.previous)
      }
    }
    if (yaml.image) {
      const img = await apds.get(yaml.image)
      if (!img) {
        requestFromPeer(send, yaml.image)
      }
    }
    if (yaml.body) {
      const images = yaml.body.match(/!\[.*?\]\((.*?)\)/g)
      if (images) {
        for (const image of images) {
          const src = image.match(/!\[.*?\]\((.*?)\)/)[1]
          const imgBlob = await apds.get(src)
          if (!imgBlob) {
            requestFromPeer(send, src)
          }
        }
      }
    }
  }

  const gossipHeaders = new Headers()
  gossipHeaders.set('Content-Type', 'application/json')
  gossipHeaders.set('Access-Control-Allow-Origin', '*')
  gossipHeaders.set('Access-Control-Allow-Headers', 'content-type')
  gossipHeaders.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')

  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: gossipHeaders
  })

  const handleHttpGossip = async (r) => {
    try {
      const url = new URL(r.url)
      if (!url.pathname.startsWith('/gossip')) { return null }
      if (r.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: gossipHeaders })
      }
      if (url.pathname === '/gossip' && r.method === 'POST') {
        const body = await r.text()
        const messages = []
        await handleIncomingMessage(
          body,
          (msg) => messages.push(msg),
          (line) => console.log(line)
        )
        if (messages.length) {
          const preview = messages[0]
          console.log(`[gossip] send ${messages.length} ${String(preview).slice(0, 80)}`)
        }
        return jsonResponse({ messages })
      }
      if (url.pathname === '/gossip/heads' && r.method === 'GET') {
        await apds.ensureOpenLog()
        const heads = new Map()
        for (const record of await apds.query()) {
          const current = heads.get(record.author)
          if (!current || record.ts > current.ts || (record.ts === current.ts && record.hash > current.id)) {
            heads.set(record.author, { author: record.author, id: record.hash, ts: record.ts })
          }
        }
        return jsonResponse({ heads: [...heads.values()] })
      }
      if (url.pathname === '/gossip/poll' && r.method === 'GET') {
        const since = parseInt(url.searchParams.get('since') || '0', 10)
        const limit = parseInt(url.searchParams.get('limit') || '200', 10)
        await apds.ensureOpenLog()
        const q = await apds.query()
        const messages = []
        let nextSince = since
        if (q && q.length) {
          for (const msg of q) {
            const ts = parseInt(msg.ts || '0', 10)
            if (!ts || ts <= since) { continue }
            messages.push(msg.sig)
            if (msg.text) { messages.push(msg.text) }
            if (ts > nextSince) { nextSince = ts }
            if (messages.length >= limit) { break }
          }
        }
        if (messages.length) {
          const preview = messages[0]
          console.log(`[gossip] poll ${messages.length} ${String(preview).slice(0, 80)}`)
        }
        return jsonResponse({ messages, nextSince })
      }
      return jsonResponse({ error: 'not_found' }, 404)
    } catch (err) {
      console.error('[gossip] error', err)
      return jsonResponse({ error: 'internal_error' }, 500)
    }
  }

  const directory = async (r) => {
    const url = new URL(r.url)
    if (url.pathname === '/share' || url.pathname === '/share/') {
      return serveStatic(r, '/share/index.html')
    }
    if (url.pathname === '/events' || url.pathname === '/events/') {
      return serveStatic(r, '/events/index.html')
    }
    let key
    try { key = decodeURIComponent(url.pathname.substring(1)) }
    catch { return new Response('Bad request', { status: 400 }) }
    const header = new Headers()
    header.append("Content-Type", "application/json")
    header.append("Access-Control-Allow-Origin", "*")
    await apds.ensureOpenLog()
    const q = await apds.query(key)
    if (Object.hasOwn(db, key)) {
      const ar = db[key]
      return new Response(JSON.stringify(ar), {headers: header})
    }
    if (key === 'all') {
      const q = await apds.query()
      return new Response(JSON.stringify(q), {headers: header})
    }
    if (key === 'latest') {
      const q = await apds.query()
      const cutoff = Date.now() - (5 * 60 * 1000)
      const latest = q.filter(m => m.ts && parseInt(m.ts) > cutoff)
      return new Response(JSON.stringify(latest), {headers: header})
    }
    if (q && q[0]) {
      return new Response(JSON.stringify(q), {headers: header})
    } else if (isDigest(key)) {
      const blob = await apds.getPublic(key)
      return blob === undefined ? new Response('Not found', { status: 404 }) : new Response(blob, { headers: header })
    } else {
      return isStaticAsset(url.pathname) ? serveStatic(r) : new Response('Not found', { status: 404 })
    }
  }

  const handle = async (request, upgrade) => {
    try {
      return await handleHttpGossip(request) ?? await serveBlob(request)
        ?? upgrade?.() ?? await directory(request)
    } catch (error) {
      console.error('[relay] request failed', error)
      return new Response('Internal server error', { status: 500 })
    }
  }
  async function publishRecord(record) {
    const { id, written, added, contentHash, contentWritten } = await apds.commitRecord(record)
    gossipQueue.resolve(contentHash)
    gossipQueue.resolve(id)
    if (contentWritten) broadcast(record.content)
    if (written || added) broadcast(record.signature)
  }
  // Catch-up uses the same complete-record inventory as the App. Git, social
  // and media posts are all signed records, independent of author head order.
  const replicationCursors = new Map()
  let replicating = false
  async function replicateFrom(origin, { maxFetches = 2000 } = {}) {
    if (replicating) return { fetched: 0, skipped: true }
    replicating = true
    try {
      let cursor = replicationCursors.get(origin)
      let fetched = 0
      const request = async params => {
        const url = new URL('/records/sync', origin)
        url.search = params
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) })
        if (!response.ok) throw Error('Record sync failed: HTTP ' + response.status)
        return response.json()
      }
      const held = new Set(await apds.getHashLog())
      const hasRecord = async id => {
        if (!held.has(id)) return false
        const sig = await apds.get(id)
        if (typeof sig !== 'string') return false
        const inspected = await apds.inspectRecord(sig, id)
        if (!inspected) return false
        const digest = inspected.opened.slice(13)
        const content = await apds.get(digest)
        return typeof content === 'string' && await apds.hash(content) === digest
      }
      const pages = Math.max(1, Math.ceil(maxFetches / 100))
      for (let index = 0; index < pages && !stopped; index++) {
        const page = await readRecordSyncPage(request, cursor, { hasRecord })
        for (const record of page.records) {
          if (stopped) return { fetched }
          const inspected = await apds.inspectRecord(record.signature, record.id)
          if (!inspected || await apds.hash(record.content) !== inspected.opened.slice(13)) {
            throw Error('Invalid peer record ' + record.id)
          }
          await publishRecord(record)
          held.add(record.id)
          fetched++
          const fields = await apds.parseYaml(record.content).catch(() => null)
          if (isHash(fields?.image) && !await apds.get(fields.image)) await gossipQueue.enqueue(fields.image)
        }
        cursor = page.cursor
        replicationCursors.set(origin, cursor)
        if (!page.more) break
      }
      if (fetched) console.log(`[replicate] fetched ${fetched} records from ${origin}`)
      return { fetched }
    } finally {
      replicating = false
    }
  }
  return { handle, publishRecord, replicateFrom, attachSocket: apdsbot, stop() {
    stopped = true
    clearTimeout(legacyImageTimer)
    clearInterval(gitTimer)
    clearInterval(imageTimer)
    gossipQueue.stop()
  } }
}

// Both runtimes speak the same text-frame protocol as existing clients.
export function connectPeer(relay, url, onConnect, { replicateIntervalMs = 30000 } = {}) {
  const endpoint = new URL(url)
  if (!['ws:', 'wss:'].includes(endpoint.protocol)) {
    throw new Error('APDS_PEER must be a WebSocket URL')
  }
  // The known peer doubles as the replication source: heads over HTTP on
  // the same host, then verified chain walks back to held posts.
  const origin = `${endpoint.protocol === 'wss:' ? 'https:' : 'http:'}//${endpoint.host}`
  let socket
  let retry
  let stopped = false
  // Never print credentials, paths or query tokens from the peer URL.
  const peer = endpoint.origin
  const replicate = () => {
    if (stopped || !replicateIntervalMs) return
    relay.replicateFrom?.(origin).catch(error =>
      console.error('[replicate] failed', error.message))
  }
  const replicateTimer = replicateIntervalMs
    ? setInterval(replicate, replicateIntervalMs) : null
  const connect = () => {
    console.log('[peer] Connecting to', peer)
    let opened = false
    const current = new WebSocket(endpoint)
    socket = current
    current.binaryType = 'arraybuffer'
    relay.attachSocket(current, true)
    current.addEventListener('open', () => {
      opened = true
      console.log('CONNECTED! upstream peer', peer)
      replicate()
    })
    if (onConnect) current.addEventListener('open', () => {
      onConnect(current).catch(error => console.error('[git gossip] reconnect failed', error.message))
    })
    const reconnect = event => {
      if (stopped || retry !== undefined || socket !== current) return
      const failure = opened ? 'Connection lost' : 'WebSocket handshake failed'
      const detail = event.error?.cause?.code || event.error?.code ||
        (event.type === 'close' ? `close code ${event.code}` : event.message || event.error?.message)
      const reason = detail ? String(detail).replace(/(?:https?|wss?):\/\/\S+/gi, '[URL]') :
        'check network, TLS and proxy settings'
      console.warn(`[peer] ${failure} for ${peer} (${reason}). Retrying in 1s`)
      retry = setTimeout(() => {
        retry = undefined
        connect()
      }, 1000)
    }
    current.addEventListener('error', reconnect)
    current.addEventListener('close', reconnect)
  }
  connect()
  return () => {
    stopped = true
    clearTimeout(retry)
    clearInterval(replicateTimer)
    socket.close()
  }
}
