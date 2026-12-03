// APDS sequence numbers track complete public records, independently of author timestamps.
const recordId = /^[A-Za-z0-9+/]{43}=$/

const maxRecordBytes = 2 * 1024 * 1024

export function openRecordInventory(apds, store, publishRecord) {
  let ids
  let indexed
  const ready = Promise.resolve(store.get('public-record-inventory-v1')).then(value => {
    ids = JSON.parse(value ?? '[]')
    indexed = new Set(ids)
  })
  let queue = Promise.resolve()
  const generation = crypto.randomUUID()
  let scannedLog
  let scannedLength = 0
  let scannedRevision
  let incomplete = new Set()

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
      if (revision === scannedRevision) return
      const log = await apds.getHashLog()
      const length = log.length
      const sameLog = log === scannedLog && length >= scannedLength
      const candidates = new Set(sameLog ? incomplete : [])
      for (const id of log.slice(sameLog ? scannedLength : 0, length)) candidates.add(id)
      const discovered = []
      const waiting = new Set()
      for (const id of candidates) {
        if (indexed.has(id)) continue
        if (await lookup(id)) discovered.push(id)
        else waiting.add(id)
      }
      if (discovered.length) {
        await store.put('public-record-inventory-v1', JSON.stringify(ids.concat(discovered)))
      }
      for (const id of discovered) {
        ids.push(id)
        indexed.add(id)
      }
      incomplete = waiting
      scannedLog = log
      scannedLength = length
      scannedRevision = revision
    })
    queue = update.catch(() => {})
    return update
  }

  return async (request, localWrite) => {
    const url = new URL(request.url)
    if (url.pathname !== '/records' && !url.pathname.startsWith('/records/')) return null
    await ready
    const headers = { 'cache-control': 'no-store' }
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
      await publishRecord({ signature, content })
      await refresh()
      if (!indexed.has(id) || !await lookup(id)) throw Error('APDS record was not committed')
      return Response.json({ id, saved: true }, { status: 201, headers })
    }
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: url.pathname === '/records' ? 'GET, POST' : 'GET' } })
    }
    if (url.pathname === '/records/sync') {
      const wanted = url.searchParams.getAll('id')
      if (wanted.length) {
        if (wanted.length > 8 || wanted.some(id => !recordId.test(id))) {
          return Response.json({ error: 'Invalid record batch' }, { status: 400, headers })
        }
        await refresh()
        const records = []
        for (const id of new Set(wanted)) {
          const record = indexed.has(id) && await lookup(id)
          if (record && new TextEncoder().encode(record.content).length <= maxRecordBytes) records.push(record)
        }
        return Response.json({ records }, { headers })
      }
      await refresh()
      if (url.searchParams.get('recent') === '1') {
        return Response.json({ ids: ids.slice(-16) }, { headers })
      }
      const token = url.searchParams.get('cursor')
      const match = /^([0-9a-f-]{36}):(\d+)$/.exec(token ?? '')
      const offset = match?.[1] === generation ? Number(match[2]) : 0
      const reset = token !== null && (!match || match[1] !== generation ||
        !Number.isSafeInteger(offset) || offset > ids.length)
      const after = reset ? 0 : offset
      const end = Math.min(after + 100, ids.length)
      return Response.json({
        ids: ids.slice(after, end), cursor: generation + ':' + end,
        reset, more: end < ids.length,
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
}
