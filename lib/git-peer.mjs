// Peer requests: read inventory/records/blocks, plus verified push.
// `announce` accepts signed Git records (verified before storage) and
// authorizes exactly the bundle blocks those records reference; binary
// AFS1BK frames then deliver manifest+chunks, each hash-checked by the
// block store. `confirm` reports whether this peer can serve the exact
// update record and its complete bundle, so a publisher can require
// peer confirmation instead of assuming replication happened.
import { verifyGitRecord } from '../cli/git-records.mjs'
import { fullBundleFormat } from '../cli/git-bundles.mjs'

const idPattern = /^[A-Za-z0-9_-]{43}$/
const pageSize = 32
const maxBlockBytes = 1024 * 1024
const chunkSize = 256 * 1024
const maxChunks = 16384
const headerSize = 49
const maxAnnounceRecords = 64
const maxRecordBytes = 128 * 1024

export function attachGitPeer(socket, apds, andfsBlocks, publishRecord) {
  let snapshot
  let busy = false
  const allowedBlocks = new Set()
  const manifests = new Map()
  let pendingPull = null
  const canonical = id => typeof id === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(id)
    ? Buffer.from(id, 'base64').toString('base64url') : null
  const blockRequest = (hash, init) => new Request('http://localhost/andfs/blocks/' + hash, init)
  const send = value => socket.send(JSON.stringify(value))

  async function index() {
    await apds.ensureOpenLog()
    const records = []
    for (const { sig, text, hash } of await apds.query()) {
      if (!text || !/^---\r?\n/.test(text) || !/^type:\s*git-(?:repo|writers|update|push-receipt|merge-proposal)\s*$/m.test(text)) continue
      let fields
      try { fields = await apds.parseYaml(text) } catch { continue }
      if (!['git-repo', 'git-writers', 'git-update', 'git-push-receipt', 'git-merge-proposal'].includes(fields?.type)) continue
      const id = hash ?? await apds.hash(sig)
      const repo = fields.type === 'git-repo' ? canonical(id)
        : canonical(fields.type === 'git-merge-proposal' ? fields.upstream?.id : fields.repo?.id)
      if (repo) records.push({ repo, type: fields.type, record: { id, signature: sig, content: text } })
    }
    return records
  }

  // Relay auto-pull: on receiving a verified git-update, request its
  // bundle manifest+chunks from the announcing socket (AFS1RQ frames,
  // same as gossip). The old tip keeps serving until the bundle is
  // complete; confirm() is what proves the new tip is servable.
  async function pullBlock(hash) {
    const existing = await andfsBlocks(blockRequest(hash), false)
    if (existing?.ok) return new Uint8Array(await existing.arrayBuffer())
    const bytes = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pendingPull = null; reject(Error('Publisher did not supply block ' + hash)) }, 15000)
      pendingPull = { hash, resolve(value) { clearTimeout(timer); pendingPull = null; resolve(value) },
        reject(error) { clearTimeout(timer); pendingPull = null; reject(error) } }
      socket.send(Buffer.concat([Buffer.from('AFS1RQ'), Buffer.from(hash)]))
    })
    const response = await andfsBlocks(blockRequest(hash, { method: 'PUT', body: bytes }), true)
    if (!response?.ok) throw Error('Pulled block rejected: HTTP ' + response?.status)
    return bytes
  }

  async function pullBundle(bundle) {
    const manifestBytes = await pullBlock(bundle)
    const manifest = JSON.parse(new TextDecoder().decode(manifestBytes))
    if (manifest?.andfs !== 1 || manifest.chunkSize !== chunkSize ||
        !Number.isSafeInteger(manifest.size) || manifest.size <= 0 ||
        !Array.isArray(manifest.chunks) || manifest.chunks.length > maxChunks ||
        manifest.chunks.length !== Math.ceil(manifest.size / chunkSize) ||
        !manifest.chunks.every(chunk => idPattern.test(chunk))) throw Error('Invalid Git bundle manifest')
    manifests.set(bundle, manifest.chunks)
    for (const chunk of manifest.chunks) {
      allowedBlocks.add(chunk)
      await pullBlock(chunk)
    }
    return { bundle, blocks: 1 + manifest.chunks.length }
  }

  async function announce(records) {
    if (!publishRecord) throw Error('Peer does not accept announcements')
    if (!Array.isArray(records) || !records.length || records.length > maxAnnounceRecords) {
      throw Error('Invalid announce records')
    }
    const announced = []
    for (const record of records) {
      if (!record || typeof record.id !== 'string' || typeof record.signature !== 'string' ||
          typeof record.content !== 'string' || record.content.length > maxRecordBytes) {
        throw Error('Invalid announced record')
      }
      const author = record.signature.slice(0, 44)
      const { body } = await verifyGitRecord(record, author)
      await publishRecord({ signature: record.signature, content: record.content })
      announced.push(record.id)
      if (body.type === 'git-update' && idPattern.test(body.bundle?.id ?? '')) {
        allowedBlocks.add(body.bundle.id)
      }
    }
    const pulled = []
    for (const bundle of [...allowedBlocks]) {
      if (!manifests.has(bundle)) pulled.push(await pullBundle(bundle))
    }
    return { announced, bundles: [...allowedBlocks], pulled }
  }

  async function receiveBlock(bytes) {
    if (bytes.length < headerSize || bytes.length > headerSize + maxBlockBytes ||
        bytes.toString('ascii', 0, 6) !== 'AFS1BK') throw Error('Invalid block frame')
    const hash = bytes.toString('ascii', 6, headerSize)
    if (!idPattern.test(hash) || !allowedBlocks.has(hash)) throw Error('Block not referenced by an announced update')
    const block = bytes.subarray(headerSize)
    const response = await andfsBlocks(blockRequest(hash, { method: 'PUT', body: block }), true)
    if (!response?.ok) throw Error('Block rejected: HTTP ' + response?.status)
    // A stored manifest authorizes its chunks, and only its chunks.
    try {
      const manifest = JSON.parse(new TextDecoder().decode(block))
      if (manifest?.andfs === 1 && manifest.chunkSize === chunkSize &&
          Number.isSafeInteger(manifest.size) && manifest.size > 0 &&
          Array.isArray(manifest.chunks) && manifest.chunks.length <= maxChunks &&
          manifest.chunks.length === Math.ceil(manifest.size / chunkSize) &&
          manifest.chunks.every(chunk => idPattern.test(chunk))) {
        manifests.set(hash, manifest.chunks)
        for (const chunk of manifest.chunks) allowedBlocks.add(chunk)
      }
    } catch { /* Not a manifest; a chunk needs no further authorization. */ }
    return { stored: hash }
  }

  async function confirm(repo, update) {
    if (!idPattern.test(repo ?? '') || !idPattern.test(update ?? '')) throw Error('Invalid confirm request')
    const records = await index()
    const byId = new Map(records.map(item => [canonical(item.record.id), item]))
    const entry = byId.get(update)
    if (!entry || entry.type !== 'git-update' || entry.repo !== repo) {
      return { confirmed: false, repo, update, missing: ['update-record'] }
    }
    // Confirmation proves dependency closure + valid complete bundles,
    // not mere existence: repo record, previous/merge-parent chain,
    // policy/proposal references, strict manifest, exact chunk sizes.
    const missing = []
    if (!byId.has(repo)) missing.push('repo-record')
    let blocks = 0
    const seen = new Set()
    const queue = [repo, update]
    while (queue.length) {
      const id = queue.shift()
      if (seen.has(id)) continue
      seen.add(id)
      const item = byId.get(id)
      if (!item) { missing.push(id); continue }
      const fields = await apds.parseYaml(item.record.content)
      for (const dep of [fields?.repo?.id, fields?.previous, fields?.policy, fields?.proposal,
        fields?.previousPolicy, fields?.base, ...(Array.isArray(fields?.mergeParents) ? fields.mergeParents : []),
        fields?.upstream?.id, fields?.upstream?.update, fields?.fork?.id, fields?.fork?.update,
        fields?.forkOf?.id, fields?.forkOf?.update]) {
        const depId = canonical(dep)
        if (depId && !seen.has(depId)) queue.push(depId)
      }
      if (item.type !== 'git-update') continue
      // A complete block list alone cannot prove an incremental bundle
      // applies to its prerequisite. Keep that format pending until this
      // replica has verified the materialized Git history.
      if (fields?.bundle?.format !== fullBundleFormat) {
        missing.push('bundle-format-not-materialized:' + id)
        continue
      }
      const bundle = fields?.bundle?.id
      if (!idPattern.test(bundle ?? '')) { missing.push('bundle-reference:' + id); continue }
      const manifestResponse = await andfsBlocks(blockRequest(bundle), false)
      if (!manifestResponse?.ok) { missing.push(bundle); continue }
      let manifest
      try { manifest = JSON.parse(new TextDecoder().decode(await manifestResponse.arrayBuffer())) } catch {
        missing.push('manifest-parse:' + bundle); continue
      }
      const valid = manifest?.andfs === 1 && manifest.chunkSize === chunkSize &&
        Number.isSafeInteger(manifest.size) && manifest.size > 0 &&
        Array.isArray(manifest.chunks) && manifest.chunks.length > 0 &&
        manifest.chunks.length <= maxChunks &&
        manifest.chunks.length === Math.ceil(manifest.size / chunkSize) &&
        manifest.chunks.every(chunk => idPattern.test(chunk))
      if (!valid) { missing.push('manifest-invalid:' + bundle); continue }
      blocks += 1 + manifest.chunks.length
      for (const [index, chunk] of manifest.chunks.entries()) {
        const response = await andfsBlocks(blockRequest(chunk), false)
        if (!response?.ok) { missing.push(chunk); continue }
        const expected = index < manifest.chunks.length - 1
          ? chunkSize : manifest.size - chunkSize * (manifest.chunks.length - 1)
        if ((await response.arrayBuffer()).byteLength !== expected) {
          missing.push('chunk-size:' + chunk)
        }
      }
    }
    const fields = await apds.parseYaml(entry.record.content)
    return { confirmed: missing.length === 0, repo, update, bundle: fields?.bundle?.id,
      blocks, records: seen.size, ...(missing.length ? { missing } : {}) }
  }

  socket.on('message', async (bytes, binary) => {
    if (binary && pendingPull) {
      const frame = Buffer.from(bytes)
      const hash = frame.toString('ascii', 6, headerSize)
      if (frame.toString('ascii', 0, 6) === 'AFS1BK' && hash === pendingPull.hash) {
        pendingPull.resolve(frame.subarray(headerSize))
      } else pendingPull.reject(Error('Unexpected block frame during pull'))
      return
    }
    if (busy) return socket.close(1008)
    busy = true
    try {
      if (binary) { send(await receiveBlock(Buffer.from(bytes))); return }
      if (bytes.length > maxAnnounceRecords * maxRecordBytes) throw Error('Peer request too large')
      const request = JSON.parse(bytes.toString())
      const { op, repo, hash, offset = 0 } = request
      if (op === 'announce') { send(await announce(request.records)); return }
      if (op === 'confirm') { send(await confirm(repo, request.update)); return }
      if (bytes.length > 512) throw Error('Invalid peer request')
      if (op === 'block' && idPattern.test(hash)) {
        const response = await andfsBlocks(blockRequest(hash), false)
        if (!response?.ok) send({ error: 'Block unavailable' })
        else socket.send(Buffer.from(await response.arrayBuffer()))
        return
      }
      if (!Number.isSafeInteger(offset) || offset < 0 ||
          !['inventory', 'records'].includes(op) || (op === 'records' && !idPattern.test(repo))) {
        throw Error('Invalid peer request')
      }
      if (offset === 0) {
        const records = (await index()).filter(entry => op === 'inventory' ? entry.type === 'git-repo' : entry.repo === repo)
        snapshot = { op, repo, records }
      }
      if (!snapshot || snapshot.op !== op || snapshot.repo !== repo) throw Error('Restart peer request')
      const { records } = snapshot
      const page = records.slice(offset, offset + pageSize).map(entry => entry.record)
      send({ records: page, nextSince: offset + page.length < records.length ? String(offset + page.length) : null })
      if (offset + page.length >= records.length) snapshot = undefined
    } catch (error) {
      if (socket.readyState === 1) send({ error: error.message || 'Peer request failed' })
    } finally {
      busy = false
    }
  })
}
