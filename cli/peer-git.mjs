import { base64Encode, decodeHash, recordAuthor, recordPath, requireThat, utf8Encode, verifyBlock } from './core.mjs'
import { verifyGitRecord } from './git-records.mjs'

const maxBlockBytes = 1024 * 1024
const maxRecordBytes = 128 * 1024

async function readHttpGitRecord(peerUrl, hash) {
  const id = base64Encode(decodeHash(hash, 32, true))
  const url = new URL('/records/' + encodeURIComponent(id), peerUrl)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) })
  requireThat(response.ok && response.body, 'Git record unavailable')
  const buffer = new Uint8Array(maxRecordBytes)
  let length = 0
  for await (const chunk of response.body) {
    requireThat(length + chunk.length <= buffer.length, 'Git record exceeds size limit')
    buffer.set(chunk, length)
    length += chunk.length
  }
  const record = JSON.parse(new TextDecoder().decode(buffer.subarray(0, length)))
  requireThat(record.id === id, 'Unexpected Git record ID')
  return { id, record, body: (await verifyGitRecord(record, recordAuthor(record))).body }
}

async function readHttpBlock(peerUrl, hash) {
  const url = new URL('/andfs/blocks/' + hash, peerUrl)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) })
  requireThat(response.ok && response.body, 'HTTP block unavailable')
  const buffer = new Uint8Array(maxBlockBytes)
  let length = 0
  for await (const chunk of response.body) {
    requireThat(length + chunk.length <= buffer.length, 'HTTP block exceeds size limit')
    buffer.set(chunk, length)
    length += chunk.length
  }
  return buffer.subarray(0, length)
}

async function openPeer(address) {
  const url = new URL(address)
  requireThat(['ws:', 'wss:'].includes(url.protocol) && !url.username && !url.password,
    'Use a WebSocket peer URL')
  url.pathname = '/andfs/peer'
  url.search = ''
  url.hash = ''
  const socket = new WebSocket(url)
  socket.binaryType = 'arraybuffer'

  function exchange(event, start) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => fail(new Error('Peer request timed out')), 8000)
      function cleanup() {
        clearTimeout(timeout)
        socket.removeEventListener(event, receive)
        socket.removeEventListener('close', closed)
        socket.removeEventListener('error', closed)
      }
      function fail(error) { cleanup(); reject(error) }
      function closed() { fail(new Error('WebSocket peer disconnected')) }
      function receive(value) { cleanup(); resolve(value.data) }
      socket.addEventListener(event, receive, { once: true })
      socket.addEventListener('close', closed, { once: true })
      socket.addEventListener('error', closed, { once: true })
      try { start() } catch (error) { fail(error) }
    })
  }
  try { await exchange('open', () => {}) } catch (error) { socket.close(); throw error }
  async function request(packet) {
    requireThat(socket.readyState === WebSocket.OPEN, 'WebSocket peer disconnected')
    try {
      const result = await exchange('message', () => socket.send(JSON.stringify(packet)))
      if (result instanceof ArrayBuffer) return new Uint8Array(result)
      requireThat(typeof result === 'string' && result.length <= 4 * 1024 * 1024, 'Invalid peer reply')
      const page = JSON.parse(result)
      requireThat(!page.error && Array.isArray(page.records) && page.records.length <= 32 &&
        (page.nextSince === null || /^\d+$/.test(page.nextSince)), page.error || 'Invalid peer page')
      return page
    } catch (error) {
      // A timeout can leave a late frame in flight. Do not reuse that connection.
      if (error.message === 'Peer request timed out') socket.close()
      throw error
    }
  }
  async function sendJson(payload) {
    requireThat(socket.readyState === WebSocket.OPEN, 'WebSocket peer disconnected')
    const result = await exchange('message', () => socket.send(
      typeof payload === 'string' || payload instanceof Uint8Array ? payload : JSON.stringify(payload)))
    requireThat(typeof result === 'string' && result.length <= 4 * 1024 * 1024, 'Invalid peer reply')
    const reply = JSON.parse(result)
    requireThat(!reply.error, reply.error || 'Peer request failed')
    return reply
  }
  async function announce(records, byHash) {
    requireThat(socket.readyState === WebSocket.OPEN, 'WebSocket peer disconnected')
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => fail(new Error('Peer announce timed out')), 60000)
      function cleanup() {
        clearTimeout(timeout)
        socket.removeEventListener('message', receive)
        socket.removeEventListener('close', closed)
        socket.removeEventListener('error', closed)
      }
      function fail(error) { cleanup(); reject(error) }
      function closed() { fail(new Error('WebSocket peer disconnected')) }
      async function receive(event) {
        const data = event.data instanceof Blob ? await event.data.arrayBuffer() : event.data
        if (data instanceof ArrayBuffer) {
          const frame = new Uint8Array(data)
          const header = new TextDecoder().decode(frame.subarray(0, 49))
          if (!header.startsWith('AFS1RQ')) return fail(new Error('Unexpected peer frame during announce'))
          const hash = header.slice(6)
          const bytes = byHash.get(hash)
          if (!bytes) return fail(new Error('Peer requested unknown block ' + hash))
          const reply = new Uint8Array(49 + bytes.length)
          reply.set(new TextEncoder().encode('AFS1BK' + hash))
          reply.set(bytes, 49)
          socket.send(reply)
          return
        }
        cleanup()
        try {
          const reply = JSON.parse(data)
          if (reply.error) reject(new Error(reply.error))
          else resolve(reply)
        } catch (error) { reject(error) }
      }
      socket.addEventListener('message', receive)
      socket.addEventListener('close', closed, { once: true })
      socket.addEventListener('error', closed, { once: true })
      socket.send(JSON.stringify({ op: 'announce', records }))
    })
  }
  return { request, sendJson, announce, address,
    httpBlock: hash => readHttpBlock(url, hash),
    gitRecord: hash => readHttpGitRecord(url, hash), close: () => socket.close() }
}

async function readPages(peer, request) {
  const entries = []
  let offset = 0
  for (let page = 0; page < 1024; page++) {
    const reply = await peer.request({ ...request, offset })
    entries.push(...reply.records)
    if (reply.nextSince === null) return entries
    const next = Number(reply.nextSince)
    requireThat(next > offset, 'Invalid peer cursor')
    offset = next
  }
  throw Error('Peer page limit exceeded')
}

export async function describeRepositories(records) {
  const repositories = new Map()
  for (const record of records) {
    try {
      const publisher = recordAuthor(record)
      const { body } = await verifyGitRecord(record, publisher)
      if (body.type === 'git-repo') {
        const id = recordPath(record.id)
        repositories.set(id, { id, name: body.name, publisher })
      }
    } catch { /* Exclude advertisements that cannot be authenticated. */ }
  }
  return [...repositories.values()]
}

export async function withGitPeers(addresses, operation) {
  const opened = await Promise.allSettled(addresses.map(openPeer))
  const peers = opened.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
  try {
    requireThat(peers.length > 0, 'No WebSocket repository peers connected')
    const results = await Promise.allSettled(peers.map(peer => readPages(peer, { op: 'inventory' })))
    const usable = peers.flatMap((peer, index) => results[index].status === 'fulfilled'
      ? [{ peer, records: results[index].value }] : [])
    requireThat(usable.length > 0, 'No WebSocket peer returned a repository inventory')
    const discover = () => describeRepositories(usable.flatMap(item => item.records))
    return await operation({
      discover,
      async identify(hash) {
        const repos = await discover()
        const exact = repos.find(repo => repo.id === hash)
        if (exact) return { repo: exact.id }
        const found = await Promise.allSettled(peers.map(peer => peer.gitRecord(hash)))
        for (const result of found) {
          if (result.status !== 'fulfilled') continue
          const { id, body } = result.value
          if (body.type !== 'git-update') continue
          const repo = repos.find(repo => repo.id === recordPath(body.repo.id))
          if (repo) return { repo: repo.id, releaseRevision: {
            publisher: repo.publisher, updateId: id, ref: body.ref, commit: body.commit,
          } }
        }
        throw Error('No connected peer supplied that repository or signed update')
      },
      async transport(repo) {
        const candidates = []
        for (const { peer, records } of usable) {
          const entry = (await describeRepositories(records)).find(record => record.id === repo)
          if (entry) candidates.push({ peer, publisher: entry.publisher })
        }
        requireThat(candidates.length > 0, 'Requested repository was not advertised by any connected peer')
        const results = await Promise.allSettled(candidates.map(({ peer }) =>
          readPages(peer, { op: 'records', repo })))
        const records = new Map()
        for (const [index, result] of results.entries()) {
          if (result.status !== 'fulfilled') continue
          const { publisher } = candidates[index]
          for (const record of result.value) {
            try {
              const { body } = await verifyGitRecord(record, recordAuthor(record))
              if (['git-repo', 'git-writers'].includes(body.type) && recordAuthor(record) !== publisher) continue
              const id = body.type === 'git-repo' ? record.id : body.repo?.id
              if (id && recordPath(id) === repo) records.set(record.id, record)
            } catch { /* A malformed reply does not hide valid records from other peers. */ }
          }
        }
        const ordered = [...records.values()]
        const sources = [...new Set([...candidates.map(({ peer }) => peer), ...peers])]
        return {
          async poll(cursor) {
            const offset = Number(cursor ?? 0)
            const records = ordered.slice(offset, offset + 32)
            const next = offset + records.length
            return utf8Encode(JSON.stringify({ records, nextSince: next < ordered.length ? String(next) : null }))
          },
          async record(id) {
            for (const source of sources) {
              try { return (await source.gitRecord(recordPath(id))).record }
              catch { /* Try another configured peer. */ }
            }
          },
          async block(hash) {
            requireThat(/^[A-Za-z0-9_-]{43}$/.test(hash), 'Invalid AndFS block hash')
            for (const source of sources) {
              try {
                const bytes = await source.request({ op: 'block', hash })
                if (bytes instanceof Uint8Array && bytes.length <= maxBlockBytes && await verifyBlock(bytes, hash)) return bytes
              } catch { /* Try another connected peer. */ }
            }
            for (const source of sources) {
              try {
                const bytes = await source.httpBlock(hash)
                if (await verifyBlock(bytes, hash)) return bytes
              } catch { /* Try another peer's HTTP AndFS endpoint. */ }
            }
            throw Error('No connected peer supplied AndFS block ' + hash + ' over WebSocket or HTTP')
          }
        }
      }
    })
  } finally {
    for (const peer of peers) peer.close()
  }
}

// Announce signed records to each peer; the relay auto-pulls the bundle
// manifest+chunks from this socket (AFS1RQ requests), then we require a
// confirm that it can serve the exact update + complete bundle. If the
// pull left gaps, fall back to pushing the missing blocks directly.
// Throws when no peer confirms, naming every failure.
export async function pushToPeers(addresses, { records, blocks, repo, update }) {
  requireThat(addresses?.length > 0 && addresses.length <= 16, 'Configure one to sixteen APDS peers')
  const byHash = new Map(blocks.map(block => [block.hash, block.bytes]))
  const results = []
  for (const address of addresses) {
    let peer
    try {
      peer = await openPeer(address)
      const pulled = []
      for (let offset = 0; offset < records.length; offset += 16) {
        const batch = records.slice(offset, offset + 16)
        const announced = await peer.announce(batch, byHash)
        requireThat(Array.isArray(announced.announced) &&
          batch.every(record => announced.announced.includes(record.id)),
          'Peer did not announce every record')
        pulled.push(...(announced.pulled ?? []))
      }
      let confirmation = await peer.sendJson({ op: 'confirm', repo, update })
      if (!confirmation.confirmed) {
        for (const { hash, bytes } of blocks) {
          const frame = new Uint8Array(49 + bytes.length)
          frame.set(new TextEncoder().encode('AFS1BK' + hash))
          frame.set(bytes, 49)
          const stored = await peer.sendJson(frame)
          requireThat(stored.stored === hash, 'Peer did not store block ' + hash)
        }
        confirmation = await peer.sendJson({ op: 'confirm', repo, update })
      }
      requireThat(confirmation.confirmed === true,
        'Peer cannot serve the complete bundle: ' + (confirmation.missing ?? []).join(', '))
      results.push({ peer: address, confirmed: true, bundle: confirmation.bundle,
        blocks: confirmation.blocks, pulled })
    } catch (error) {
      results.push({ peer: address, confirmed: false, error: error.message })
    } finally {
      peer?.close()
    }
  }
  requireThat(results.some(result => result.confirmed),
    'No peer confirmed replication of ' + update + ': ' +
    results.map(result => result.peer + ' (' + result.error + ')').join('; '))
  return results
}
