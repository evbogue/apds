import { bundlePayloadPlan, fullBundleFormat, incrementalBundleFormat } from '../cli/git-bundles.mjs'
import { chooseWriterPolicy, readAuthorizedUpdate, writerAllowed } from '../cli/git-writers.mjs'
import { verifyBlock } from '../cli/core.mjs'
import { matchesMedia, validateMedia } from '../cli/media.mjs'
import { verifyGitRecord } from '../cli/git-records.mjs'

// Binary AndFS requests on the existing gossip socket. Older peers ignore
// these frames and continue exchanging signed records as text.
const magic = Buffer.from('AFS1')
const headerSize = 49
const maxBlockBytes = 1024 * 1024
const chunkSize = 256 * 1024
const maxChunks = 16384
const idPattern = /^[A-Za-z0-9_-]{43}$/

export function createGitGossip({ apds, blocks, repositories, media, imageJobs, gitJobs,
  mediaLimit = chunkSize * maxChunks, mediaQuota = 10 * 1024 * 1024 * 1024, mediaSliceMs = 5000,
  hasSpace = () => true }) {
  const watched = new Set(repositories)
  const watchAll = watched.size === 0
  const pending = new Map()
  const complete = new Set()
  let active = false
  let scannedRevision
  let imageActive = false
  let nextDiscovery = 0
  let nextAudit = 0
  const seenRecords = new Set()
  const jobLimit = 4096
  const jobs = new Map()
  if (imageJobs) {
    imageJobs.initialize()
    for (const id of imageJobs.keys()) {
      if (!idPattern.test(id)) continue
      try { jobs.set(id, JSON.parse(Buffer.from(imageJobs.get(id)))) } catch { /* Re-discover invalid state. */ }
    }
  }
  const saveJob = job => {
    imageJobs.put(job.id, Buffer.from(JSON.stringify(job)), { replace: true })
    jobs.set(job.id, job)
    if (job.state === 'pending') blocks.enqueueBlock?.(job.id)
  }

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
      const block = blocks.readLocal(hash)
      if (block && socket.readyState === 1) socket.send(frame('BK', hash, block))
    } else if (type === 'BK') {
      const request = pending.get(hash)
      if (!request?.peers.has(socket)) return
      const block = bytes.subarray(headerSize)
      if (await verifyBlock(block, hash) && pending.get(hash) === request) request.resolve(block)
    }
  }

  function gossipSources(peers, timeoutMs = 2500) {
    if (!peers.size) return []
    return [hash => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(hash)
        reject(Error('AndFS block not available from gossip peers'))
      }, timeoutMs)
      pending.set(hash, { peers, resolve(bytes) {
        clearTimeout(timeout)
        pending.delete(hash)
        resolve(bytes)
      } })
      for (const peer of peers) {
        try { peer.send(frame('RQ', hash)) } catch { /* Retry after reconnection. */ }
      }
    })]
  }

  async function fetchBlock(hash, peers, length, maxBytes, timeoutMs) {
    const bytes = await blocks.fetchBlock(hash, gossipSources(peers, timeoutMs))
    if (length !== undefined && bytes.length !== length) throw Error('Unexpected AndFS block length')
    if (maxBytes !== undefined && bytes.length > maxBytes) throw Error('AndFS block exceeds limit')
    return bytes
  }

  // Admission is durable before requesting the manifest. Blocks are individually
  // verified and persisted, so a retry reads completed chunks from the local store.
  const transfers = new Map()
  if (gitJobs) {
    gitJobs.initialize()
    for (const key of gitJobs.keys()) {
      if (!idPattern.test(key)) continue
      try {
        const job = JSON.parse(Buffer.from(gitJobs.get(key)))
        const manifests = job?.manifests ?? [job?.manifest]
        if (!idPattern.test(job?.repo) || !Array.isArray(manifests) || !manifests.length ||
          !manifests.every(id => idPattern.test(id))) throw Error('Invalid Git transfer')
        if (watchAll || watched.has(job.repo)) transfers.set(key, job)
      } catch {
        // Rebuild malformed queue entries from the signed log on discovery.
        gitJobs.remove(key)
      }
    }
  }

  async function recoverManifest(id, peers, live) {
    const timeout = live ? 8000 : undefined
    const manifest = JSON.parse(new TextDecoder().decode(await fetchBlock(id, peers, undefined, undefined, timeout)))
    if (manifest?.andfs !== 1 || manifest.chunkSize !== chunkSize ||
        !Number.isSafeInteger(manifest.size) || manifest.size <= 0 ||
        !Array.isArray(manifest.chunks) || manifest.chunks.length > maxChunks ||
        manifest.chunks.length !== Math.ceil(manifest.size / chunkSize) ||
        !manifest.chunks.every(hash => typeof hash === 'string' && idPattern.test(hash))) throw Error('Invalid Git bundle manifest')
    const count = manifest.chunks.length
    const start = live?.offsets.get(id) ?? 0
    let next = 0, failure
    const worker = async () => {
      while (next < count) {
        if (live && (wanted.get(live.repo) !== live || Date.now() >= live.deadline)) break
        const index = (start + next++) % count
        if (next % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0))
        try {
          await fetchBlock(manifest.chunks[index], peers, Math.min(chunkSize, manifest.size - index * chunkSize),
            undefined, timeout)
        } catch (error) {
          if (!live) throw error
          failure = error
        }
      }
    }
    // Two live wants fit the shared queue's reserved capacity. Continue
    // past a miss and resume at the next index on a later time slice.
    if (live) {
      await Promise.all([worker(), worker()])
      live.offsets.set(id, (start + next) % count)
      if (next < count) return false
    } else await worker()
    if (failure) throw failure
    return true
  }

  async function recover(key, job, peers) {
    for (const id of job.manifests ?? [job.manifest]) await recoverManifest(id, peers)
    gitJobs?.remove(key)
    transfers.delete(key)
    complete.add(key)
  }

  async function scan(sockets) {
    if (active) return
    const peers = new Set([...sockets].filter(peer => peer.readyState === 1))
    active = true
    try {
      // Discovery walks and re-verifies the whole signed log. Only redo it
      // when the log changed; queued transfers below still retry every scan
      // so a bundle that arrives late is picked up without a new record.
      // Without this, the 3s scan timer pegs a relay with a large log and
      // starves peer inventory/block serving (observed 2026-12-14).
      const revision = apds.getRecordRevision?.()
      const discover = revision === undefined || revision !== scannedRevision
      await apds.ensureOpenLog()
      const messages = discover ? await apds.query() : []
      const publishers = new Map()
      const gitRecords = new Map()
      const policyCandidates = []
      const policiesByRef = new Map()
      for (const [index, entry] of messages.entries()) {
        if (index && index % 32 === 0) await new Promise(resolve => setTimeout(resolve, 0))
        const { hash, author, text, sig } = entry
        if (!text || !/^type:\s*git-repo\s*$/m.test(text)) continue
        const id = Buffer.from(hash, 'base64').toString('base64url')
        if (watchAll || watched.has(id)) {
          try {
            const record = { id: hash, signature: sig, content: text }
            const body = (await verifyGitRecord(record, author)).body
            if (body.type !== 'git-repo') continue
            publishers.set(hash, author)
            gitRecords.set(hash, { record, body, author })
          } catch { /* An unverified repository is not an advertisement. */ }
        }
      }
      for (const [index, { hash, author, sig, text }] of messages.entries()) {
        if (index && index % 32 === 0) await new Promise(resolve => setTimeout(resolve, 0))
        if (!text || !/^type:\s*git-(?:writers|update)\s*$/m.test(text)) continue
        try {
          const body = await apds.parseYaml(text)
          if (!publishers.has(body.repo?.id)) continue
          const record = { id: hash, signature: sig, content: text }
          // APDS supplies authenticated entries. Policies also pass the
          // Git schema and signature checks before authorizing block pulls.
          if (body.type === 'git-writers') {
            if (author !== publishers.get(body.repo.id)) continue
            const policy = (await verifyGitRecord(record, author)).body
            policyCandidates.push({ record, body: policy })
          }
          gitRecords.set(hash, { record, body, author })
        } catch { /* Ignore records outside the Git replication contract. */ }
      }

      for (const [index, entry] of messages.entries()) {
        if (index && index % 32 === 0) await new Promise(resolve => setTimeout(resolve, 0))
        const { text, author, hash } = entry
        const key = Buffer.from(hash, 'base64').toString('base64url')
        if (!text || complete.has(key) || !/^type:\s*git-update\s*$/m.test(text)) continue
        const update = await apds.parseYaml(text)
        const id = update?.bundle?.id
        if (update?.type !== 'git-update' || update.repo?.format !== 'anproto' ||
            !publishers.has(update.repo.id) ||
            ![fullBundleFormat, incrementalBundleFormat].includes(update.bundle?.format) || typeof id !== 'string' || !idPattern.test(id)) continue
        try {
          const owner = publishers.get(update.repo.id)
          if (update.policy || author !== owner) {
            const key = JSON.stringify([update.repo.id, update.ref])
            if (!policiesByRef.has(key)) {
              policiesByRef.set(key, await chooseWriterPolicy(id => {
                const entry = gitRecords.get(id)
                if (!entry) throw Error('Missing Git policy dependency')
                return entry
              }, update.repo.id, owner, undefined, policyCandidates, update.ref))
            }
            const { id: active, policies } = policiesByRef.get(key)
            const policy = policies.get(update.policy)
            if (!policy || !writerAllowed(policy, author, owner, update.ref) ||
                (active !== update.policy && ![...policies.values()].some(item => item.base === hash))) continue
          }
          if (!transfers.has(key)) {
            const read = async id => {
              const signed = gitRecords.get(id)
              if (!signed) throw Error('Missing Git update dependency')
              return { ...signed, body: (await verifyGitRecord(signed.record, signed.author)).body }
            }
            const selected = await readAuthorizedUpdate(read, update.repo.id, owner, hash)
            const plan = await bundlePayloadPlan(selected,
              id => readAuthorizedUpdate(read, update.repo.id, owner, id))
            const job = { repo: Buffer.from(update.repo.id, 'base64').toString('base64url'),
              manifests: plan.map(({ body }) => body.bundle.id) }
            gitJobs?.put(key, Buffer.from(JSON.stringify(job)))
            transfers.set(key, job)
            for (const manifest of job.manifests) blocks.enqueueBlock?.(manifest)
          }
        } catch { /* Keep incomplete updates eligible for a later gossip pass. */ }
      }
      if (discover) scannedRevision = revision
      if (!peers.size && !blocks.hasRemoteSources) return
      // A long tail of unavailable historical bundles must not hold the
      // discovery lock for one socket timeout per update. Rotate failures
      // against a snapshot so a job runs at most once per pass.
      const deadline = Date.now() + 1500
      for (const [key, job] of [...transfers]) {
        try { await recover(key, job, peers) } catch {
          transfers.delete(key)
          transfers.set(key, job)
        }
        if (Date.now() >= deadline) break
      }
    } finally {
      active = false
    }
  }

  const imageType = bytes => {
    if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
    if (bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
    if (bytes.length >= 6 && /^GIF8[79]a$/.test(Buffer.from(bytes.subarray(0, 6)).toString('ascii'))) return 'image/gif'
    if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF' && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP') return 'image/webp'
    return null
  }
  const imageReference = value => {
    if (typeof value !== 'string') return null
    const local = /^(?:\/#|#)([A-Za-z0-9_-]{43})$/.exec(value)
    if (local) return local[1]
    try {
      const url = new URL(value)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
      return /^#([A-Za-z0-9_-]{43})$/.exec(url.hash)?.[1] ?? /\/media\/([A-Za-z0-9_-]{43})\/?$/.exec(url.pathname)?.[1] ?? null
    } catch { return null }
  }

  async function scanImages(sockets) {
    if (!imageJobs || !media || imageActive) return
    imageActive = true
    try {
      const now = Date.now()
      if (now >= nextDiscovery) {
        await apds.ensureOpenLog()
        let processed = 0
        let more = false
        for (const record of await apds.query()) {
          if (!record?.text || !record.hash || seenRecords.has(record.hash) || !/^[A-Za-z0-9+/]{43}=$/.test(record.author || '')) continue
          if (processed >= 200) { more = true; break }
          processed++
          seenRecords.add(record.hash)
          let fields
          try { fields = await apds.parseYaml(record.text) } catch { continue }
          if (!fields || typeof fields !== 'object') continue
          const references = [fields.image, fields.image_original, fields.poster]
          if (typeof fields.body === 'string') {
            for (const match of fields.body.matchAll(/!\[[^\]\n]*\]\(([^\s)]+)\)/g)) references.push(match[1])
          }
          for (const reference of references) {
            const id = imageReference(reference)
            if (id && !jobs.has(id) && jobs.size < jobLimit) saveJob({ id, author: record.author, state: 'pending', retryAt: 0 })
          }
          const attachments = fields.anbot_media ?? (fields.andfs
            ? [{ id: fields.andfs, mime: fields.mime, size: fields.media_size, name: fields.media_name }]
            : [])
          if (Array.isArray(attachments) && attachments.length <= 4) {
            for (const attachment of attachments) {
              try { validateMedia(attachment) } catch { continue }
              if (attachment.size <= mediaLimit && !jobs.has(attachment.id) && jobs.size < jobLimit) {
                saveJob({ id: attachment.id, author: record.author, declaredMime: attachment.mime,
                  declaredSize: attachment.size, state: 'pending', retryAt: 0 })
              }
            }
          }
        }
        nextDiscovery = now + (more ? 5000 : 60000)
      }
      // Recheck one completed image periodically, including its metadata and blocks.
      if (now >= nextAudit) {
        const completed = [...jobs.values()].filter(job => job.state === 'complete').sort((a, b) => (a.checkedAt || 0) - (b.checkedAt || 0))[0]
        if (completed && now - (completed.checkedAt || 0) >= 600000) saveJob({ ...completed, state: 'pending', retryAt: 0 })
        nextAudit = now + 60000
      }
      const peers = new Set([...sockets].filter(peer => peer.readyState === 1))
      if (!peers.size && !blocks.hasRemoteSources) return
      let job = [...jobs.values()].filter(entry => entry.state === 'pending' && (entry.retryAt || 0) <= now)
        .sort((a, b) => (a.retryAt || 0) - (b.retryAt || 0))[0]
      if (!job) return
      try {
        const manifest = JSON.parse(new TextDecoder().decode(await fetchBlock(job.id, peers, undefined, maxBlockBytes)))
        if (manifest?.andfs !== 1 || manifest.chunkSize !== chunkSize || !Number.isSafeInteger(manifest.size) ||
            manifest.size < 1 || manifest.size > mediaLimit || !Array.isArray(manifest.chunks) || manifest.chunks.length > maxChunks ||
            manifest.chunks.length !== Math.ceil(manifest.size / chunkSize) ||
            !manifest.chunks.every(hash => typeof hash === 'string' && idPattern.test(hash))) throw Error('Invalid image manifest')
        if (job.declaredSize !== undefined && manifest.size !== job.declaredSize) {
          throw Error('Attachment size does not match the signed record')
        }
        const used = [...jobs.values()].reduce((sum, entry) => sum + (entry.id !== job.id ? entry.size || 0 : 0), 0)
        if (used + manifest.size > mediaQuota) throw Error('Image replication quota reached')
        if (!hasSpace(manifest.size)) throw Error('Not enough free disk space to replicate media')
        job = { ...job, size: manifest.size }
        saveJob(job)
        let mime = job.declaredMime
        // Long videos copy in slices, so photos queued behind them still arrive.
        const deadline = Date.now() + mediaSliceMs
        for (let index = job.next || 0; index < manifest.chunks.length; index++) {
          const hash = manifest.chunks[index]
          if (index > (job.next || 0) && Date.now() >= deadline) {
            saveJob({ ...job, next: index, ...(mime ? { declaredMime: mime } : {}), state: 'pending', retryAt: Date.now(), error: undefined })
            return
          }
          const bytes = await fetchBlock(hash, peers, Math.min(chunkSize, manifest.size - index * chunkSize))
          if (index === 0) {
            if (mime && !matchesMedia(bytes, mime)) throw Error('Attachment format does not match the signed record')
            mime ??= imageType(bytes)
          }
        }
        if (!mime) throw Error('Unsupported image format')
        const response = await media(new Request('http://localhost/andfs/media/' + job.id, {
          method: 'PUT', body: JSON.stringify({ andfs: job.id, author: job.author, mime, media_size: manifest.size })
        }), true)
        if (!response.ok) throw Error('Could not save image metadata')
        saveJob({ ...job, next: undefined, state: 'complete', size: manifest.size, checkedAt: Date.now(), retryAt: 0, error: undefined })
      } catch (error) {
        saveJob({ ...job, state: 'pending', retryAt: Date.now() + 30000, error: String(error.message).slice(0, 160) })
      }
    } finally { imageActive = false }
  }

  const imageStatus = () => ({
    pending: [...jobs.values()].filter(job => job.state === 'pending').length,
    complete: [...jobs.values()].filter(job => job.state === 'complete').length,
    retrying: [...jobs.values()].filter(job => job.state === 'pending' && job.error).length,
    storedBytes: [...jobs.values()].reduce((sum, job) => sum + (job.state === 'complete' ? job.size || 0 : 0), 0),
    reservedBytes: [...jobs.values()].reduce((sum, job) => sum + (job.size || 0), 0),
    limitBytes: mediaQuota, queueLimit: jobLimit,
    lastCheckedAt: Math.max(0, ...[...jobs.values()].map(job => job.checkedAt || 0)) || null,
  })

  // Local readers identify the authorized plan even while the history
  // scan is blocked. Keep at most one current request per enrolled repo.
  const wanted = new Map()
  let running = false
  function wantGit(repo, manifests) {
    if (!watched.has(repo)) return
    if (!manifests) return wanted.delete(repo)
    const current = wanted.get(repo)
    if (current && current.manifests.at(-1) === manifests.at(-1)) return
    wanted.set(repo, { repo, manifests, offsets: new Map(), index: 0 })
  }

  async function pullSelected(peers) {
    if (running || !wanted.size || !peers.size) return
    running = true
    const job = wanted.values().next().value
    job.deadline = Date.now() + 5000
    try {
      while (job.index < job.manifests.length && wanted.get(job.repo) === job) {
        if (!await recoverManifest(job.manifests[job.index], peers, job)) return
        job.index++
      }
    } catch {
      // The same plan remains eligible when suppliers reconnect.
    } finally {
      if (wanted.get(job.repo) === job) {
        wanted.delete(job.repo)
        if (job.index < job.manifests.length) wanted.set(job.repo, job)
      }
      running = false
    }
  }
  async function retryBlocks(sockets) {
    const peers = new Set([...sockets].filter(peer => peer.readyState === 1))
    await Promise.all([pullSelected(peers), blocks.retryQueued?.(gossipSources(peers))])
  }
  return { receive, scan, scanImages, imageStatus, retryBlocks, wantGit }
}
