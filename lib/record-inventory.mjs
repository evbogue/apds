// APDS sequence numbers track complete public records, independently of author timestamps.
const recordId = /^[A-Za-z0-9+/]{43}=$/
const envelope = /^\d{13}[A-Za-z0-9+/]{43}=$/

const maxRecordBytes = 2 * 1024 * 1024

export function openRecordInventory(apds, store, publishRecord) {
  let ids
  let indexed
  const ready = Promise.resolve(store.get('public-record-inventory-v1')).then(value => {
    ids = JSON.parse(value ?? '[]')
    indexed = new Set(ids)
  })
  let queue = Promise.resolve()

  async function lookup(id) {
    const signature = await apds.get(id)
    if (typeof signature !== 'string') return null
    const opened = await apds.open(signature)
    if (!envelope.test(opened) || await apds.hash(signature) !== id) return null
    const content = await apds.get(opened.slice(13))
    if (typeof content !== 'string' || await apds.hash(content) !== opened.slice(13)) return null
    return { id, signature, content }
  }

  function refresh() {
    const update = queue.then(async () => {
      const discovered = []
      for (const id of [...await apds.getHashLog()]) {
        if (!indexed.has(id) && await lookup(id)) discovered.push(id)
      }
      if (!discovered.length) return
      await store.put('public-record-inventory-v1', JSON.stringify(ids.concat(discovered)))
      for (const id of discovered) {
        ids.push(id)
        indexed.add(id)
      }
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
      const opened = typeof signature === 'string' && await apds.open(signature)
      if (typeof content !== 'string' || !envelope.test(opened) ||
          await apds.hash(signature) !== id || await apds.hash(content) !== opened.slice(13)) {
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
