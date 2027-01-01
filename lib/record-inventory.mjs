import { createAuthorTips } from './author-tips.mjs'
import { recordPath } from '../cli/core.mjs'
import { isGitRecordType, verifyGitRecord } from '../cli/git-records.mjs'
import { hasFrontMatter, parseFrontMatter } from '../cli/wiredove-content.mjs'

// APDS sequence numbers track complete public records, independently of author timestamps.
const recordId = /^[A-Za-z0-9+/]{43}=$/

const maxRecordBytes = 2 * 1024 * 1024
const repoIdPattern = /^[A-Za-z0-9_-]{43}$/

// Classification is only an index hint. Readers still verify signed Git
// fields, writer policy, ancestry, and bundle contents before selection.
async function gitRepository(record) {
  if (!hasFrontMatter(record.content)) return null
  try {
    const fields = await parseFrontMatter(record.content)
    if (!isGitRecordType(fields?.type)) return null
    const repo = fields.type === 'git-repo' ? record.id
      : fields.type === 'git-merge-proposal' ? fields.upstream?.id
      : fields.type === 'git-push' ? fields.repoId : fields.repo?.id
    return typeof repo === 'string' && recordId.test(repo) ? { repo: recordPath(repo), type: fields.type } : null
  } catch { return null }
}

export function openRecordInventory(apds, store, publishRecord) {
  let ids
  let indexed
  const ready = Promise.resolve(store.get('public-record-inventory-v1')).then(value => {
    ids = JSON.parse(value ?? '[]')
    indexed = new Set(ids)
  })
  let queue = Promise.resolve()
  // Preserve durable discovery order from the existing inventory. Expose only
  // complete live envelopes that the bounded batch endpoint can serve.
  let syncIds = []
  let syncIndexed = new Set()
  let gitByRepo = new Map()
  const browserRecords = new Set()
  let generation = crypto.randomUUID()
  let scannedReset
  let scannedLog
  let scannedLength = 0
  let scannedRevision
  let incomplete = new Set()
  let tipQueue = Promise.resolve()
  let tipIndex = createAuthorTips()
  let authorChainIndex = createAuthorTips({ includeGit: true })
  let tipOffset = 0
  let tipReset
  let tipRevision
  const unavailableTips = new Set()

  async function lookup(id) {
    const signature = await apds.get(id)
    if (typeof signature !== 'string') return null
    const inspected = await apds.inspectRecord(signature, id)
    if (!inspected) return null
    const { opened } = inspected
    const content = await apds.get(opened.slice(13))
    if (typeof content !== 'string' || await apds.hash(content) !== opened.slice(13)) return null
    return { id, signature, content }
  }

  function refresh({ rebuild = false, probe = [] } = {}) {
    const update = queue.then(async () => {
      const revision = apds.getRecordRevision()
      const reset = apds.getRecordReset()
      const recovering = probe.some(id => indexed.has(id) && incomplete.has(id))
      if (!rebuild && !recovering && revision === scannedRevision && reset === scannedReset) return
      const rebuildSync = rebuild || reset !== scannedReset
      const log = await apds.getHashLog()
      const length = log.length
      const sameLog = log === scannedLog && length >= scannedLength
      const candidates = new Set(sameLog && !rebuildSync ? incomplete : [])
      if (rebuildSync) {
        const liveIds = new Set(log)
        for (const id of ids) if (liveIds.has(id)) candidates.add(id)
      }
      for (const id of log.slice(sameLog && !rebuildSync ? scannedLength : 0, length)) candidates.add(id)
      const discovered = []
      const waiting = new Set()
      const syncDiscovered = []
      const gitDiscovered = []
      for (const id of candidates) {
        if (!rebuildSync && syncIndexed.has(id)) continue
        const record = await lookup(id)
        if (!record) {
          waiting.add(id)
          continue
        }
        if (!indexed.has(id)) discovered.push(id)
        if (Buffer.byteLength(record.content) <= maxRecordBytes) {
          syncDiscovered.push(id)
          const repo = await gitRepository(record)
          if (repo) gitDiscovered.push([repo, id])
        }
      }
      if (discovered.length) {
        await store.put('public-record-inventory-v1', JSON.stringify(ids.concat(discovered)))
      }
      for (const id of discovered) {
        ids.push(id)
        indexed.add(id)
      }
      if (rebuildSync) {
        generation = crypto.randomUUID()
        syncIds = []
        syncIndexed = new Set()
        gitByRepo = new Map()
        browserRecords.clear()
      }
      for (const id of syncDiscovered) {
        syncIds.push(id)
        syncIndexed.add(id)
      }
      for (const [{ repo, type }, id] of gitDiscovered) {
        if (['git-repo', 'git-update', 'git-writers'].includes(type)) browserRecords.add(id)
        if (!gitByRepo.has(repo)) gitByRepo.set(repo, [])
        gitByRepo.get(repo).push(id)
      }
      incomplete = waiting
      scannedLog = log
      scannedLength = length
      scannedRevision = revision
      scannedReset = reset
    })
    queue = update.catch(() => {})
    return update
  }

  function readTips(authors, after, includeGit) {
    const result = tipQueue.then(async () => {
      const reset = apds.getRecordReset()
      const revision = apds.getRecordRevision()
      if (reset !== tipReset) {
        tipIndex = createAuthorTips()
        authorChainIndex = createAuthorTips({ includeGit: true })
        tipOffset = 0
        tipReset = reset
        unavailableTips.clear()
      }
      async function add(id) {
        const record = await lookup(id)
        if (!record) {
          unavailableTips.add(id)
          return
        }
        const parsed = record.content.length <= maxRecordBytes
          ? await apds.parseYaml(record.content).catch(() => null) : null
        const author = record.signature.slice(0, 44)
        tipIndex.add(record.id, author, parsed)
        let chainFields = parsed
        if (parsed?.type === 'git-update') {
          chainFields = await verifyGitRecord(record, author).then(update => update.body, () => null)
        }
        authorChainIndex.add(record.id, author, chainFields)
        unavailableTips.delete(id)
      }
      if (revision !== tipRevision) {
        for (const id of [...unavailableTips]) await add(id)
      }
      const end = ids.length
      while (tipOffset < end) {
        await add(ids[tipOffset])
        tipOffset++
      }
      tipRevision = revision
      const index = includeGit ? authorChainIndex : tipIndex
      return authors.map(author => ({ author, ...index.list(author, 16, after) }))
    })
    tipQueue = result.catch(() => {})
    return result
  }

  const handle = async (request, localWrite) => {
    const url = new URL(request.url)
    const discoverTips = url.pathname === '/gossip/heads/v2'
    if (!discoverTips && url.pathname !== '/records' && !url.pathname.startsWith('/records/')) return null
    await ready
    const headers = { 'cache-control': 'no-store' }
    if (discoverTips) {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
      const authors = [...new Set(url.searchParams.getAll('author'))]
      const after = url.searchParams.get('after')
      if (!authors.length || authors.length > 8 || authors.some(author => !recordId.test(author)) ||
          (after !== null && (authors.length !== 1 || !recordId.test(after)))) {
        return Response.json({ error: 'Invalid author list' }, { status: 400, headers })
      }
      await refresh()
      return Response.json({ version: 2, authors: await readTips(authors, after, url.searchParams.get('includeGit') === '1') }, {
        headers: { ...headers, 'access-control-allow-origin': '*' },
      })
    }
    if (url.pathname === '/records' && request.method === 'POST') {
      if (!localWrite || request.headers.has('origin')) return new Response(null, { status: 403, headers })
      if (Number(request.headers.get('content-length')) > maxRecordBytes) {
        return new Response(null, { status: 413, headers })
      }
      const chunks = []
      let size = 0
      for await (const chunk of request.body ?? []) {
        size += chunk.byteLength
        if (size > maxRecordBytes) return new Response(null, { status: 413, headers })
        chunks.push(chunk)
      }
      let record
      try {
        const bytes = new Uint8Array(size)
        let offset = 0
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
        record = JSON.parse(new TextDecoder().decode(bytes))
      }
      catch { return Response.json({ error: 'Invalid record JSON' }, { status: 400, headers }) }
      const { id, signature, content } = record ?? {}
      const inspected = await apds.inspectRecord(signature, id)
      if (!recordId.test(id) || !inspected || typeof content !== 'string' ||
          await apds.hash(content) !== inspected.opened.slice(13)) {
        return Response.json({ error: 'Invalid signed record' }, { status: 422, headers })
      }
      if (apds.isForgotten?.(id)) return Response.json({ error: 'This relay deleted the record' }, { status: 410, headers })
      await refresh()
      if (indexed.has(id) && await lookup(id)) return Response.json({ id, saved: true }, { headers })
      await publishRecord({ id, signature, content })
      await refresh()
      if (!indexed.has(id) || !await lookup(id)) throw Error('APDS record was not committed')
      return Response.json({ id, saved: true }, { status: 201, headers })
    }
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: url.pathname === '/records' ? 'POST' : 'GET' } })
    }
    if (url.pathname === '/records/sync') {
      headers['access-control-allow-origin'] = '*'
      const wanted = url.searchParams.getAll('id')
      if (wanted.length) {
        if (wanted.length > 8 || wanted.some(id => !recordId.test(id))) {
          return Response.json({ error: 'Invalid record batch' }, { status: 400, headers })
        }
        await refresh({ probe: wanted })
        const records = []
        let stale = false
        for (const id of new Set(wanted)) {
          if (!syncIndexed.has(id)) continue
          const record = await lookup(id)
          if (record && Buffer.byteLength(record.content) <= maxRecordBytes) records.push(record)
          else stale = true
        }
        // Do not fabricate missing envelopes or let the old cursor skip
        // unrelated entries. Repair the local index for a subsequent replay.
        if (stale) await refresh({ rebuild: true })
        return Response.json({ records, ...(stale ? { inventoryChanged: true } : {}) }, { headers })
      }
      const repo = url.searchParams.get('repo')
      if (repo !== null && (!repoIdPattern.test(repo) || url.searchParams.getAll('repo').length !== 1)) {
        return Response.json({ error: 'Invalid Git repository ID' }, { status: 400, headers })
      }
      await refresh()
      const selected = repo === null ? syncIds : gitByRepo.get(repo) ?? []
      if (url.searchParams.get('recent') === '1') {
        return Response.json({ ids: selected.slice(-16), cursor: generation + ':' + selected.length, reset: false, more: false }, { headers })
      }
      const token = url.searchParams.get('cursor')
      const match = /^([0-9a-f-]{36}):(\d+)$/.exec(token ?? '')
      const offset = match?.[1] === generation ? Number(match[2]) : 0
      const reset = token !== null && (!match || match[1] !== generation ||
        !Number.isSafeInteger(offset) || offset > selected.length)
      const after = reset ? 0 : offset
      if (repo && url.searchParams.get('view') === 'git-browser') {
        // Count positions in the original inventory so cursors survive a
        // switch between old and new relays. Skip feed-only records.
        const records = []
        const epoch = generation
        const length = selected.length
        let end = after
        let bytes = 0
        while (end < length && records.length < 100) {
          const id = selected[end]
          if (browserRecords.has(id)) {
            const record = await lookup(id)
            if (!record || Buffer.byteLength(record.content) > maxRecordBytes) {
              await refresh({ rebuild: true })
              return Response.json({ inventoryChanged: true }, { status: 409, headers })
            }
            // Allow a single large envelope, bounded by the normal record limit.
            bytes += Buffer.byteLength(JSON.stringify(record)) + 1
            if (records.length && bytes > 512 * 1024) break
            records.push(record)
          }
          end++
        }
        if (epoch !== generation) return Response.json({ inventoryChanged: true }, { status: 409, headers })
        return Response.json({ records, cursor: epoch + ':' + end, reset, more: end < length }, { headers })
      }
      const end = Math.min(after + 100, selected.length)
      return Response.json({
        ids: selected.slice(after, end), cursor: generation + ':' + end,
        reset, more: end < selected.length,
      }, { headers })
    }
    return new Response(null, { status: url.pathname === '/records' ? 405 : 404, headers: { ...headers, ...(url.pathname === '/records' ? { allow: 'POST' } : {}) } })
  }
  // Internal relay-local access: no HTTP pagination or remote reads.
  handle.gitSnapshot = async repo => {
    await refresh()
    const ids = (gitByRepo.get(repo) ?? []).slice()
    return { ids, version: generation + ':' + ids.length }
  }
  handle.readGitEnvelope = async id => (await lookup(id)) ?? undefined
  return handle
}
