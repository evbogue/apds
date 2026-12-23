import { readRecordSyncPage } from '../lib/record-sync.js'
import {
  base64Encode, decodeHash, parseJson, requireThat,
  utf8Encode, verifyBlock, verifyContentRecord
} from './core.mjs'

export function apdsGitStore(origin) {
  const url = new URL(origin)
  requireThat((url.protocol === 'http:' || url.protocol === 'https:') &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) &&
    url.href === url.origin + '/', 'Use a loopback ANBOT_APDS_ORIGIN')

  async function request(path, options) {
    // The local relay can be briefly busy verifying another publication.
    // Retry reads only. Writes retain their original error/retry semantics.
    const attempts = !options?.method || options.method === 'GET' ? 3 : 1
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetch(new URL(path, url), {
          ...options, redirect: 'error', signal: AbortSignal.timeout(15000)
        })
      } catch (error) {
        if (attempt === attempts) {
          throw new Error('Local APDS request failed: ' + (error.cause?.code ?? error.message), { cause: error })
        }
      }
    }
  }
  async function getRecord(id) {
    id = base64Encode(decodeHash(id, 32))
    const response = await request('/records/sync?' + new URLSearchParams({ id }))
    requireThat(response.ok, 'APDS record read failed: HTTP ' + response.status)
    const { records } = await response.json()
    if (!records?.length) return undefined
    requireThat(records.length === 1, 'Invalid APDS exact-record response')
    const [record] = records
    requireThat(record.id === id, 'APDS record ID mismatch')
    await verifyContentRecord(record, record.signature.slice(0, 44))
    return utf8Encode(JSON.stringify(record))
  }

  async function publishRecord(record) {
    await verifyContentRecord(record, record.signature.slice(0, 44))
    const response = await request('/records', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record)
    })
    requireThat(response.status === 200 || response.status === 201, 'APDS record write failed: HTTP ' + response.status)
    const receipt = await response.json()
    requireThat(receipt.id === record.id && receipt.saved === true, 'APDS returned the wrong record receipt')
    return response.status === 201
  }

  async function *publicRecords(repo) {
    let cursor
    while (true) {
      let page
      for (let attempt = 0; ; attempt++) {
        let inventoryChanged = false
        try {
          page = await readRecordSyncPage(async params => {
            const response = await request('/records/sync?' + params)
            requireThat(response.ok, 'APDS record inventory failed: HTTP ' + response.status)
            const body = await response.json()
            inventoryChanged ||= body.inventoryChanged === true
            return body
          }, cursor, { repo })
          break
        } catch (error) {
          // Only the loopback APDS may report that it repaired its own index.
          // Keep the last accepted cursor and never admit a partial batch.
          if (attempt || !inventoryChanged) throw error
        }
      }
      yield* page.records
      if (!page.more) return
      cursor = page.cursor
    }
  }

  return {
    getRecord,
    publishPublicRecord: publishRecord,
    publicRecords,
    gitRecords(repo) { return publicRecords(repo) },
    async putRecord(id, bytes) {
      const record = parseJson(bytes)
      requireThat(record.id === id, 'APDS record ID mismatch')
      return publishRecord(record)
    },
    async getBlock(hash, maxSize) {
      decodeHash(hash, 32, true)
      const response = await request('/andfs/blocks/' + hash)
      if (response.status === 404) return undefined
      requireThat(response.ok, 'APDS block read failed: HTTP ' + response.status)
      requireThat(Number(response.headers.get('content-length')) <= maxSize, 'Block exceeds size limit')
      const bytes = new Uint8Array(await response.arrayBuffer())
      requireThat(bytes.length <= maxSize && await verifyBlock(bytes, hash), 'Invalid APDS block')
      return bytes
    },
    async enqueueBlock(hash) {
      decodeHash(hash, 32, true)
      const response = await request('/andfs/blocks/' + hash, { method: 'POST' })
      // Older loopback relays still accept verified PUTs.
      requireThat([202, 204, 405].includes(response.status), 'APDS block admission failed: HTTP ' + response.status)
      await response.body?.cancel()
    },
    async putBlock(hash, bytes) {
      decodeHash(hash, 32, true)
      requireThat(await verifyBlock(bytes, hash), 'Invalid APDS block')
      const response = await request('/andfs/blocks/' + hash, { method: 'PUT', body: bytes })
      requireThat(response.status === 201 || response.status === 204,
        'APDS block write failed: HTTP ' + response.status)
      return response.status === 201
    }
  }
}
