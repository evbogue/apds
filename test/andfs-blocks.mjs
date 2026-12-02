import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAndfsBlocks } from '../lib/andfs-blocks.mjs'

const data = mkdtempSync(join(tmpdir(), 'apds-andfs-'))
try {
  const bytes = Buffer.from([0, 255, 128, 10, 42])
  const hash = createHash('sha256').update(bytes).digest('base64url')
  const url = 'http://localhost/andfs/blocks/' + hash
  const blocks = openAndfsBlocks(data)
  const put = body => new Request(url, { method: 'PUT', body })
  const missing = await blocks(new Request(url, { headers: { origin: 'https://wiredove.net' } }))
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('access-control-allow-origin'), '*')
  assert.equal((await blocks(put(bytes), false)).status, 403)
  assert.equal((await blocks(put(Buffer.alloc(1024 * 1024 + 1)), true)).status, 413)
  assert.equal((await blocks(put('wrong bytes'), true)).status, 422)
  assert.equal((await blocks(put(bytes), true)).status, 201)
  assert.equal((await blocks(put(bytes), true)).status, 204)
  const afterRestart = openAndfsBlocks(data)
  const response = await afterRestart(new Request(url))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  const head = await afterRestart(new Request(url, { method: 'HEAD' }))
  assert.equal(head.headers.get('content-length'), String(bytes.length))
  assert.equal(head.headers.get('access-control-allow-origin'), '*')
  assert.equal(head.body, null)
  const alias = await afterRestart(new Request('http://localhost/blobs/' + hash, { headers: { origin: 'https://wiredove.net' } }))
  assert.equal(alias.headers.get('access-control-allow-origin'), '*')
  assert.equal((await blocks(new Request(url, { method: 'PUT', body: bytes, headers: { origin: 'https://wiredove.net' } }), true)).status, 403)
} finally {
  rmSync(data, { recursive: true, force: true })
}
