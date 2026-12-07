// APDS replication transport. Callers supply public reads and verify imports.
const requestTimeout = 30000
const maxPollBytes = 8 * 1024 * 1024
const appId = 'anproto.com/apds-sync-v1'
const replicationProtocol = 'apds-sync-v1'

export async function openReplicationRoom(name, { password, relayUrls, iceServers, maxBlockBytes, read } = {}) {
  let joinRoom, RTCPeerConnection
  try {
    [{ joinRoom }, { RTCPeerConnection }] = await Promise.all([
      import('trystero'), import('werift')
    ])
  } catch (error) {
    throw new Error('Trystero sync requires Node 22+ and npm ci', { cause: error })
  }

  const room = joinRoom({
    appId,
    password,
    rtcPolyfill: RTCPeerConnection,
    maxReceiveBytes: maxPollBytes,
    ...(iceServers && { rtcConfig: { iceServers } }),
    ...(relayUrls?.length && { relayConfig: { urls: relayUrls, redundancy: relayUrls.length } })
  }, name)
  const inventory = room.makeAction('apds-inventory', { kind: 'request' })
  inventory.onReceive(({ byteLength, kind }) => byteLength <= (kind === 'request' ? 8 : 128 * 1024))
  const identify = room.makeAction('apds-replication', { kind: 'request' })
  const poll = room.makeAction('apds-records', { kind: 'request' })
  const block = room.makeAction('apds-block', { kind: 'request' })
  identify.onReceive(({ byteLength }) => byteLength <= 128)
  poll.onReceive(({ byteLength, kind }) => byteLength <= (kind === 'request' ? 260 : maxPollBytes))
  block.onReceive(({ byteLength, kind }) => byteLength <= (kind === 'request' ? 64 : maxBlockBytes))

  if (read) {
    inventory.onRequest(value => {
      if (value !== null) throw new Error('Invalid inventory request')
      return read.inventory?.() ?? []
    })
    identify.onRequest(async repo => {
      if (typeof repo !== 'string' || (await read.repository()) !== repo) return null
      return replicationProtocol
    })
    poll.onRequest(async cursor => {
      if (cursor !== null && (typeof cursor !== 'string' || cursor.length > 256)) {
        throw new Error('Invalid replication cursor')
      }
      const result = await read.poll(cursor).catch(() => { throw new Error('Poll unavailable') })
      const page = new TextEncoder().encode(JSON.stringify(result))
      if (page.length > maxPollBytes) throw new Error('Poll response too large')
      return page
    })
    block.onRequest(hash => {
      if (typeof hash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(hash)) {
        throw new Error('Invalid AndFS block ID')
      }
      return read.block(hash).catch(() => { throw new Error('Block unavailable') })
    })
  }

  async function connect(repo) {
    const deadline = AbortSignal.timeout(requestTimeout)
    return new Promise((resolve, reject) => {
      const pending = new Set()
      const unsubscribe = room.onPeerJoin(({ peerId }) => {
        if (pending.has(peerId)) return
        pending.add(peerId)
        identify.request(repo, { target: peerId, timeoutMs: 5000, signal: deadline })
          .then(protocol => {
            if (protocol !== replicationProtocol) return
            cleanup()
            const options = { target: peerId, timeoutMs: requestTimeout }
            resolve({
              poll: cursor => poll.request(cursor, options),
              block: hash => block.request(hash, options)
            })
          }).catch(() => {}).finally(() => pending.delete(peerId))
      }, { replay: true })
      function timeout() {
        cleanup()
        reject(new Error('No Trystero replication peer available within 30 seconds'))
      }
      function cleanup() {
        unsubscribe()
        deadline.removeEventListener('abort', timeout)
      }
      deadline.addEventListener('abort', timeout, { once: true })
    })
  }

  async function discover() {
    const records = []
    const seen = new Set()
    const deadline = AbortSignal.timeout(8000)
    const unsubscribe = room.onPeerJoin(({ peerId }) => {
      if (seen.has(peerId)) return
      seen.add(peerId)
      inventory.request(null, { target: peerId, timeoutMs: 5000, signal: deadline })
        .then(result => {
          if (Array.isArray(result)) records.push(...result.slice(0, 32))
        }).catch(() => {})
    }, { replay: true })
    try {
      await new Promise(resolve => deadline.addEventListener('abort', resolve, { once: true }))
      return records
    } finally {
      unsubscribe()
    }
  }

  return { connect, discover, close: () => room.leave() }
}
