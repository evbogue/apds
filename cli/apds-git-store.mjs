import {
  base64Encode, decodeHash, openContentSignature, parseJson, requireThat,
  utf8Encode, verifyBlock, verifyContentRecord
} from './core.mjs'

export function apdsGitStore(origin) {
  const url = new URL(origin)
  requireThat((url.protocol === 'http:' || url.protocol === 'https:') &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) &&
    url.href === url.origin + '/', 'Use a loopback ANBOT_APDS_ORIGIN')

  const request = (path, options) => fetch(new URL(path, url), {
    ...options, redirect: 'error', signal: AbortSignal.timeout(15000)
  })
  const blob = async id => {
    const response = await request('/blobs/' + encodeURIComponent(id))
    if (response.status === 404) return undefined
    requireThat(response.ok, 'APDS record read failed: HTTP ' + response.status)
    return response.text()
  }
  async function getRecord(id) {
    id = base64Encode(decodeHash(id, 32))
    const signature = await blob(id)
    if (signature === undefined) return undefined
    const { contentHash } = await openContentSignature(signature)
    const content = await blob(contentHash)
    if (content === undefined) return undefined
    const record = { id, signature, content }
    await verifyContentRecord(record, signature.slice(0, 44))
    return utf8Encode(JSON.stringify(record))
  }

  async function publishRecord(record, allowLegacy = false) {
    await verifyContentRecord(record, record.signature.slice(0, 44))
    const response = await request('/records', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record)
    })
    if (allowLegacy && response.status === 404) return undefined
    requireThat(response.status === 200 || response.status === 201, 'APDS record write failed: HTTP ' + response.status)
    const receipt = await response.json()
    requireThat(receipt.id === record.id && receipt.saved === true, 'APDS returned the wrong record receipt')
    return response.status === 201
  }

  return {
    getRecord,
    async getPublicRecord(id) {
      id = base64Encode(decodeHash(id, 32))
      const response = await request('/records/' + encodeURIComponent(id))
      if (response.status === 404) return undefined
      requireThat(response.ok, 'APDS record read failed: HTTP ' + response.status)
      const record = await response.json()
      requireThat(record.id === id, 'APDS record ID mismatch')
      await verifyContentRecord(record, record.signature.slice(0, 44))
      return utf8Encode(JSON.stringify(record))
    },
    publishPublicRecord: record => publishRecord(record),
    async *publicRecords() {
      let cursor = '0'
      while (true) {
        const response = await request('/records?after=' + encodeURIComponent(cursor))
        requireThat(response.ok, 'APDS record inventory failed: HTTP ' + response.status)
        const page = await response.json()
        requireThat(Array.isArray(page.records) && page.records.length <= 100 &&
          typeof page.cursor === 'string' && typeof page.more === 'boolean' &&
          (!page.more || page.cursor !== cursor), 'Invalid APDS record page')
        yield* page.records
        if (!page.more) return
        cursor = page.cursor
      }
    },
    async putRecord(id, bytes) {
      const record = parseJson(bytes)
      requireThat(record.id === id, 'APDS record ID mismatch')
      const saved = await publishRecord(record, true)
      if (saved !== undefined) return saved
      if (await getRecord(id)) return false
      for (const body of [record.content, record.signature]) {
        const response = await request('/gossip', { method: 'POST', body })
        requireThat(response.ok, 'APDS record write failed: HTTP ' + response.status)
        await response.text()
      }
      requireThat(await getRecord(id), 'APDS record is missing after write')
      return true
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
