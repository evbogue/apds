import db from './db.json' with { type: 'json'}
import { createBlobHandler } from './blobs.js'
import { createGossip } from './gossip.js'
import { isDigest } from './lib/partition-store.js'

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
    const hash = await apds.hash(msg)
    const known = await apds.get(hash) !== undefined
    const storedHash = known ? hash : await apds.make(msg)
    logger(`[gossip] recv blob ${storedHash} ${String(msg).slice(0, 80)}`)
    gossipQueue.resolve(storedHash)
    const added = await apds.add(msg)
    if (!known || added) broadcast(msg, sender)
    const inspected = await apds.inspectRecord(msg)
    const opened = inspected?.opened
    if (opened) {
      const content = await apds.get(opened.substring(13))
      if (!content) {
        console.log('no content')
        requestFromPeer(send, opened.substring(13))
      }
    }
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
  async function publishRecord({ signature, content }) {
    const hash = await apds.hash(content)
    const newContent = await apds.get(hash) === undefined
    if (newContent) await apds.make(content)
    gossipQueue.resolve(hash)
    const added = await apds.add(signature)
    gossipQueue.resolve(await apds.hash(signature))
    if (newContent) broadcast(content)
    if (added) broadcast(signature)
  }
  // Catch-up replication: ask a known peer for its per-author heads, then
  // walk each head's `previous` chain back to a post already held with its
  // content. Peering alone is push-only, so without this a fresh node never
  // sees posts that predate its connection. Every fetched byte is verified
  // before ingest: signatures must open and hash to the requested record id
  // (apds.add re-verifies), content must hash to the requested digest.
  let replicating = false
  async function replicateFrom(origin, { maxFetches = 20000, concurrency = 8 } = {}) {
    if (replicating) return { heads: 0, fetched: 0, skipped: true }
    replicating = true
    try {
      const response = await fetch(new URL('/gossip/heads', origin), {
        signal: AbortSignal.timeout(30000)
      })
      if (!response.ok) throw new Error(`heads request failed with status ${response.status}`)
      const { heads } = await response.json()
      if (!Array.isArray(heads)) throw new Error('invalid heads response')
      await apds.ensureOpenLog()
      const held = new Set()
      for (const record of await apds.query()) if (record.text) held.add(record.hash)
      let fetched = 0
      const seen = new Set()
      const fetchHash = async (hash) => {
        if (seen.has(hash) || fetched >= maxFetches) return []
        seen.add(hash)
        fetched++
        const reply = await fetch(new URL('/gossip', origin), {
          method: 'POST', body: hash, signal: AbortSignal.timeout(30000)
        })
        if (!reply.ok) return []
        const { messages } = await reply.json().catch(() => ({}))
        return Array.isArray(messages) ? messages.filter(m => typeof m === 'string') : []
      }
      // Ingest one record by id; returns its parsed fields, or null when the
      // peer cannot supply a verified copy.
      const ingestRecord = async (id) => {
        for (const message of await fetchHash(id)) {
          const inspected = await apds.inspectRecord(message, id)
          if (!inspected) continue
          const contentHash = inspected.opened.substring(13)
          let content = await apds.get(contentHash)
          if (content === undefined || await apds.hash(content) !== contentHash) {
            content = undefined
            for (const candidate of await fetchHash(contentHash)) {
              if (await apds.hash(candidate) === contentHash) { content = candidate; break }
            }
            if (content === undefined) return null
            await handleIncomingMessage(content, () => {})
          }
          await handleIncomingMessage(message, () => {})
          held.add(id)
          return await apds.parseYaml(content).catch(() => null)
        }
        return null
      }
      const queue = heads.filter(head => isHash(head?.id) && isHash(head?.author))
      let index = 0
      const worker = async () => {
        while (index < queue.length) {
          const head = queue[index++]
          let id = head.id
          const chain = new Set()
          while (isHash(id) && !held.has(id) && !chain.has(id)) {
            chain.add(id)
            const fields = await ingestRecord(id).catch(() => null)
            if (!fields) break
            // Media blobs ride the same digest fetch; missing ones stay a
            // gap for gossip rather than blocking the chain walk.
            for (const blob of [fields.image]) {
              if (isHash(blob) && !await apds.get(blob)) {
                for (const candidate of await fetchHash(blob).catch(() => [])) {
                  if (await apds.hash(candidate) === blob) {
                    await handleIncomingMessage(candidate, () => {})
                    break
                  }
                }
              }
            }
            id = fields.previous
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
      if (fetched) console.log(`[replicate] heads ${queue.length} fetched ${fetched} from ${origin}`)
      return { heads: queue.length, fetched }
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
