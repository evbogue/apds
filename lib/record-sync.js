// Shared APDS record inventory client; every transport admits the same signed
// envelopes. Advance a cursor only when all requested records are available.
// The consumer verifies each signature and content hash before committing it.
// Batches load one at a time unless the caller allows more in parallel.
const idPattern = /^[A-Za-z0-9+/]{43}=$/
const cursorPattern = /^[0-9a-f-]{36}:\d+$/
export async function readRecordSyncPage(request, cursor, { hasRecord = () => false, recent = false, repo, parallel = 1, gitBrowser = false } = {}) {
  const params = new URLSearchParams()
  if (repo) params.set('repo', repo)
  if (repo && gitBrowser && !recent) params.set('view', 'git-browser')
  if (cursor) params.set('cursor', cursor)
  else if (recent) params.set('recent', '1')
  let page = await request(params)
  // Older relays ignore the view and return the ordinary ID page.
  const inline = params.has('view') && Array.isArray(page.records) && page.ids === undefined
  if (inline) {
    if (page.records.length > 100 || page.records.some(record =>
      typeof record?.signature !== 'string' || typeof record.content !== 'string')) {
      throw Error('Invalid Git browser envelopes')
    }
    page = { ...page, ids: page.records.map(record => record.id) }
  }
  if (!Array.isArray(page.ids) || page.ids.length > 100 ||
      !page.ids.every(id => idPattern.test(id)) || new Set(page.ids).size !== page.ids.length ||
      typeof page.cursor !== 'string' || !cursorPattern.test(page.cursor) ||
      typeof page.more !== 'boolean' || typeof page.reset !== 'boolean' ||
      (page.more && (!page.ids.length || page.cursor === cursor))) {
    throw Error('Invalid APDS record sync page')
  }
  if (inline) return { records: page.records, cursor: page.cursor, reset: page.reset, more: page.more }
  const missing = []
  for (const id of page.ids) if (!await hasRecord(id)) missing.push(id)
  const batches = []
  async function readBatch(index) {
    const ids = missing.slice(index, index + 8)
    const query = new URLSearchParams()
    for (const id of ids) query.append('id', id)
    const batch = await request(query)
    if (!Array.isArray(batch.records) || batch.records.length !== ids.length) {
      throw Error('Incomplete APDS record sync batch; retrying the same page')
    }
    const byId = new Map(batch.records.map(record => [record?.id, record]))
    batches[index / 8] = ids.map(id => {
      const record = byId.get(id)
      if (!record || typeof record.signature !== 'string' || typeof record.content !== 'string') {
        throw Error('Invalid APDS record sync envelope')
      }
      return record
    })
  }
  let index = 0
  async function readBatches() {
    while (index < missing.length) {
      const start = index
      index += 8
      try { await readBatch(start) }
      catch (error) { index = missing.length; throw error }
    }
  }
  await Promise.all(Array.from({ length: parallel }, readBatches))
  return { records: batches.flat(), cursor: page.cursor, reset: page.reset, more: page.more }
}
