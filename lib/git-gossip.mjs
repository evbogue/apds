// Binary AndFS requests on the existing gossip socket. Older peers ignore
// these frames and continue exchanging signed records as text.
const magic = Buffer.from('AFS1')
const headerSize = 49
const maxBlockBytes = 1024 * 1024
const chunkSize = 256 * 1024
const maxChunks = 16384
const idPattern = /^[A-Za-z0-9_-]{43}$/

export function createGitGossip({ apds, blocks, repositories }) {
  const watched = new Set(repositories)
  const pending = new Map()
  const complete = new Set()
  let active = false

  const blockRequest = (hash, init) => new Request('http://localhost/andfs/blocks/' + hash, init)
  const frame = (type, hash, bytes = new Uint8Array()) =>
    Buffer.concat([magic, Buffer.from(type + hash), bytes])

  async function receive(data, socket) {
    const bytes = Buffer.from(data)
    if (bytes.length < headerSize || bytes.length > headerSize + maxBlockBytes ||
        !magic.equals(bytes.subarray(0, 4))) return
    const type = bytes.toString('ascii', 4, 6)
    const hash = bytes.toString('ascii', 6, headerSize)
    if (!idPattern.test(hash)) return
    if (type === 'RQ' && bytes.length === headerSize) {
      const response = await blocks(blockRequest(hash), false)
      if (response.ok && socket.readyState === 1) {
        socket.send(frame('BK', hash, new Uint8Array(await response.arrayBuffer())))
      }
    } else if (type === 'BK') {
      const request = pending.get(hash)
      if (!request?.peers.has(socket)) return
      const block = bytes.subarray(headerSize)
      if (request.length !== undefined && block.length !== request.length) return
      const response = await blocks(blockRequest(hash, { method: 'PUT', body: block }), true)
      if (response.ok) request.resolve(block)
    }
  }

  async function fetchBlock(hash, peers, length) {
    const existing = await blocks(blockRequest(hash), false)
    if (existing.ok) {
      const bytes = new Uint8Array(await existing.arrayBuffer())
      if (length !== undefined && bytes.length !== length) throw Error('Unexpected AndFS block length')
      return bytes
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(hash)
        reject(Error('AndFS block not available from gossip peers'))
      }, 2500)
      pending.set(hash, { peers, length, resolve(bytes) {
        clearTimeout(timeout)
        pending.delete(hash)
        resolve(bytes)
      } })
      for (const peer of peers) {
        try { peer.send(frame('RQ', hash)) } catch { /* Retry after reconnection. */ }
      }
    })
  }

  async function scan(sockets) {
    if (!watched.size || active) return
    const peers = new Set([...sockets].filter(peer => peer.readyState === 1))
    if (!peers.size) return
    active = true
    try {
      await apds.ensureOpenLog()
      const messages = await apds.query()
      const publishers = new Map()
      for (const entry of messages) {
        const { hash, author, text } = entry
        if (!text || !/^type:\s*git-repo\s*$/m.test(text)) continue
        const id = Buffer.from(hash, 'base64').toString('base64url')
        if (watched.has(id) && (await apds.parseYaml(text)).type === 'git-repo') publishers.set(hash, author)
      }
      for (const entry of messages) {
        const { text, author, hash } = entry
        if (!text || complete.has(hash) || !/^type:\s*git-update\s*$/m.test(text)) continue
        const update = await apds.parseYaml(text)
        const id = update?.bundle?.id
        if (update?.type !== 'git-update' || update.repo?.format !== 'anproto' ||
            !publishers.has(update.repo.id) || publishers.get(update.repo.id) !== author ||
            update.bundle?.format !== 'andfs-v1' || typeof id !== 'string' || !idPattern.test(id)) continue
        try {
          const manifest = JSON.parse(new TextDecoder().decode(await fetchBlock(id, peers)))
          if (manifest?.andfs !== 1 || manifest.chunkSize !== chunkSize ||
              !Number.isSafeInteger(manifest.size) || manifest.size <= 0 ||
              !Array.isArray(manifest.chunks) || manifest.chunks.length > maxChunks ||
              manifest.chunks.length !== Math.ceil(manifest.size / chunkSize) ||
              !manifest.chunks.every(hash => typeof hash === 'string' && idPattern.test(hash))) continue
          for (const [index, hash] of manifest.chunks.entries()) {
            await fetchBlock(hash, peers, Math.min(chunkSize, manifest.size - index * chunkSize))
          }
          complete.add(hash)
        } catch { /* Keep incomplete updates eligible for a later gossip pass. */ }
      }
    } finally {
      active = false
    }
  }

  return { receive, scan }
}
