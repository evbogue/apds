import { createAuthorTips } from './author-tips.mjs'
import { recordPath } from '../cli/core.mjs'
import { isGitRecordType } from '../cli/git-records.mjs'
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
    return typeof repo === 'string' && recordId.test(repo) ? recordPath(repo) : null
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
  // Keep the legacy numeric offsets stable. Modern readers use a separate
  // view containing only envelopes that the exact-record endpoint can serve.
  let syncIds = []
  let syncIndexed = new Set()
  let gitByRepo = new Map()
  let generation = crypto.randomUUID()
  let scannedReset
  let scannedLog
  let scannedLength = 0
  let scannedRevision
  let incomplete = new Set()
  let tipQueue = Promise.resolve()
  let tipIndex = createAuthorTips()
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

  function refresh() {
    const update = queue.then(async () => {
      const revision = apds.getRecordRevision()
      const reset = apds.getRecordReset()
      if (revision === scannedRevision && reset === scannedReset) return
      const rebuildSync = reset !== scannedReset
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
      }
      for (const id of syncDiscovered) {
        syncIds.push(id)
        syncIndexed.add(id)
      }
      for (const [repo, id] of gitDiscovered) {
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

  function readTips(authors, after) {
    const result = tipQueue.then(async () => {
      const reset = apds.getRecordReset()
      const revision = apds.getRecordRevision()
      if (reset !== tipReset) {
        tipIndex = createAuthorTips()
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
        tipIndex.add(record.id, record.signature.slice(0, 44), parsed)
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
      return authors.map(author => ({ author, ...tipIndex.list(author, 16, after) }))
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
      return Response.json({ version: 2, authors: await readTips(authors, after) }, {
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
      await refresh()
      if (indexed.has(id) && await lookup(id)) return Response.json({ id, saved: true }, { headers })
      await publishRecord({ id, signature, content })
      await refresh()
      if (!indexed.has(id) || !await lookup(id)) throw Error('APDS record was not committed')
      return Response.json({ id, saved: true }, { status: 201, headers })
    }
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: url.pathname === '/records' ? 'GET, POST' : 'GET' } })
    }
    if (url.pathname === '/records/sync') {
      headers['access-control-allow-origin'] = '*'
      const wanted = url.searchParams.getAll('id')
      if (wanted.length) {
        if (wanted.length > 8 || wanted.some(id => !recordId.test(id))) {
          return Response.json({ error: 'Invalid record batch' }, { status: 400, headers })
        }
        await refresh()
        const records = []
        for (const id of new Set(wanted)) {
          const record = syncIndexed.has(id) && await lookup(id)
          if (record && Buffer.byteLength(record.content) <= maxRecordBytes) records.push(record)
        }
        return Response.json({ records }, { headers })
      }
      await refresh()
      if (url.searchParams.get('recent') === '1') {
        return Response.json({ ids: syncIds.slice(-16) }, { headers })
      }
      const token = url.searchParams.get('cursor')
      const match = /^([0-9a-f-]{36}):(\d+)$/.exec(token ?? '')
      const offset = match?.[1] === generation ? Number(match[2]) : 0
      const reset = token !== null && (!match || match[1] !== generation ||
        !Number.isSafeInteger(offset) || offset > syncIds.length)
      const after = reset ? 0 : offset
      const end = Math.min(after + 100, syncIds.length)
      return Response.json({
        ids: syncIds.slice(after, end), cursor: generation + ':' + end,
        reset, more: end < syncIds.length,
      }, { headers })
    }
    if (url.pathname !== '/records') {
      let id
      try { id = decodeURIComponent(url.pathname.slice('/records/'.length)) }
      catch { return Response.json({ error: 'Invalid record ID' }, { status: 400, headers }) }
      if (!recordId.test(id)) return Response.json({ error: 'Invalid record ID' }, { status: 400, headers })
      await refresh()
      const record = indexed.has(id) && await lookup(id)
      return record ? Response.json(record, { headers }) : new Response(null, { status: 404, headers })
    }

    if (url.searchParams.has('repo')) {
      const repo = url.searchParams.get('repo')
      if (!repoIdPattern.test(repo) || url.searchParams.getAll('repo').length !== 1) {
        return Response.json({ error: 'Invalid Git repository ID' }, { status: 400, headers })
      }
      await refresh()
      const current = generation
      const token = url.searchParams.get('after') ?? '0'
      const match = /^([0-9a-f-]{36}):(\d+)$/.exec(token)
      const scoped = gitByRepo.get(repo) ?? []
      const after = token === '0' ? 0 : Number(match?.[2])
      if ((token !== '0' && match?.[1] !== current) ||
          !Number.isSafeInteger(after) || after > scoped.length) {
        return Response.json({ error: 'Git record cursor expired' }, { status: 409, headers })
      }
      const end = Math.min(after + 100, scoped.length)
      const records = []
      for (const id of scoped.slice(after, end)) {
        const record = await lookup(id)
        if (record) records.push(record)
      }
      if (current !== generation) {
        return Response.json({ error: 'Git record cursor expired' }, { status: 409, headers })
      }
      return Response.json({ repo, records, cursor: current + ':' + end, more: end < scoped.length }, { headers })
    }

    const cursor = url.searchParams.get('after') ?? '0'
    const after = Number(cursor)
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(after)) {
      return Response.json({ error: 'Invalid record cursor' }, { status: 400, headers })
    }
    await refresh()
    const end = Math.min(after + 100, ids.length)
    const records = []
    for (const id of ids.slice(after, end)) {
      const record = await lookup(id)
      if (record) records.push(record)
    }
    return Response.json({ records, cursor: String(Math.max(after, end)), more: end < ids.length }, { headers })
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
