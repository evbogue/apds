import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { readRecordSyncPage } from '../lib/record-sync.js'

const ids = Array.from({ length: 50 }, (_, i) => createHash('sha256').update('record ' + i).digest('base64'))
const cursor = '00000000-0000-4000-8000-000000000001:50'

function inventory({ failAt } = {}) {
  const seen = { batches: 0, active: 0, peak: 0 }
  const request = async params => {
    const wanted = params.getAll('id')
    if (!wanted.length) return { ids, cursor, more: false, reset: false }
    const batch = ++seen.batches
    seen.peak = Math.max(seen.peak, ++seen.active)
    // Later batches answer first, so ordering cannot depend on arrival.
    await new Promise(resolve => setTimeout(resolve, 20 - batch * 2))
    seen.active--
    if (batch === failAt) throw Error('dropped')
    return { records: wanted.map(id => ({ id, signature: 'sig', content: 'body' })) }
  }
  return { seen, request }
}

test('batches stay sequential by default and keep inventory order in parallel', async () => {
  for (const [options, peak] of [[{}, 1], [{ parallel: 6 }, 6]]) {
    const { seen, request } = inventory()
    const page = await readRecordSyncPage(request, undefined, options)
    assert.deepEqual(page.records.map(record => record.id), ids)
    assert.equal(seen.batches, 7)
    assert.equal(seen.peak, peak)
  }
})

test('a dropped batch fails the page and starts no further batches', async () => {
  const { seen, request } = inventory({ failAt: 2 })
  await assert.rejects(readRecordSyncPage(request, undefined, { parallel: 2 }), /dropped/)
  const { batches } = seen
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(seen.batches <= batches + 1 && seen.batches < 7)
})
