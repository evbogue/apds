import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { apdsGitStore } from '../cli/apds-git-store.mjs'
import { openRecordInventory } from '../lib/record-inventory.mjs'

const hash = data => createHash('sha256').update(data).digest('base64')
const pathId = id => Buffer.from(id, 'base64').toString('base64url')

test('Git inventory is repo-scoped, incremental, paginated and reset-safe', async () => {
  const log = []
  const blobs = new Map()
  const inspected = new Map()
  let revision = 0, reset = 0, inspections = 0
  const apds = {
    getRecordRevision: () => revision,
    getRecordReset: () => reset,
    getHashLog: () => log,
    get: id => blobs.get(id),
    inspectRecord(signature, id) {
      inspections++
      const entry = inspected.get(id)
      return entry?.signature === signature ? entry : null
    },
    hash
  }
  const storage = new Map()
  const handle = openRecordInventory(apds, { get: key => storage.get(key), put: (key, value) => storage.set(key, value) })
  function add(content) {
    const signature = 'test-envelope-' + log.length
    const id = hash(signature)
    const body = hash(content)
    log.push(id)
    blobs.set(id, signature)
    blobs.set(body, content)
    inspected.set(id, { signature, opened: '1797780000000' + body })
    revision++
    return id
  }
  const gitRepo = name => add('---\ntype: git-repo\nname: ' + name + '\n---\n')
  const update = (repo, name) => add('---\ntype: "git-update"\nrepo:\n  id: ' + repo + '\n---\n' + name)
  const request = query => handle(new Request('http://127.0.0.1/records/sync' + query))
  const a = gitRepo('A'), b = gitRepo('B')
  const bUpdate = update(b, 'other repo')
  for (let i = 0; i < 650; i++) add('---\nname: Fixture\n---\nSocial post ' + i)
  const aIds = [a]
  for (let i = 0; i < 101; i++) aIds.push(update(a, 'Update ' + i))
  const aQuery = '?repo=' + pathId(a)
  const bQuery = '?repo=' + pathId(b)
  const ids = page => page.ids
  const first = await (await request(aQuery)).json()
  assert.equal(first.more, true)
  assert.deepEqual(ids(first), aIds.slice(0, 100))
  const beforeWarm = inspections
  const second = await (await request(aQuery + '&cursor=' + encodeURIComponent(first.cursor))).json()
  assert.equal(second.more, false)
  assert.deepEqual(ids(second), aIds.slice(100))
  assert.equal(inspections - beforeWarm, 0, 'warm scoped reads must not inspect unrelated envelopes')
  assert.deepEqual(ids(await (await request(bQuery)).json()), [b, bUpdate])
  const added = update(b, 'new update')
  assert.deepEqual(ids(await (await request(bQuery)).json()), [b, bUpdate, added])
  assert.equal((await request('?repo=bad')).status, 400)
  const unscoped = await (await request('')).json()
  assert.deepEqual(unscoped.ids.slice(0, 3), [a, b, bUpdate])
  assert.equal(unscoped.ids.length, 100)
  const fetched = await (await request('?' + new URLSearchParams([['id', a], ['id', b], ['id', bUpdate]]))).json()
  assert.deepEqual(fetched.records.map(record => record.id), [a, b, bUpdate])
  const browser = aQuery + '&view=git-browser'
  const inline = await (await request(browser)).json()
  assert.equal(inline.cursor, first.cursor)
  assert.deepEqual(inline.records.map(record => record.id), ids(first))
  const receipt = add('---\ntype: git-push-receipt\nrepo:\n  id: ' + a + '\n---\nold receipt')
  const policy = add('---\ntype: git-writers\nrepo:\n  id: ' + a + '\n---\npolicy')
  const rest = await (await request(browser + '&cursor=' + encodeURIComponent(first.cursor))).json()
  assert.deepEqual(rest.records.map(record => record.id), [...aIds.slice(100), policy])
  assert.equal(rest.more, false)
  const normal = await (await request(aQuery + '&cursor=' + encodeURIComponent(first.cursor))).json()
  assert.ok(normal.ids.includes(receipt))
  assert.equal(rest.cursor, normal.cursor)
  const large = update(a, 'x'.repeat(530000))
  const tail = update(a, 'tail')
  const bounded = await (await request(browser + '&cursor=' + encodeURIComponent(rest.cursor))).json()
  assert.deepEqual(bounded.records.map(record => record.id), [large])
  assert.equal(bounded.more, true)
  assert.deepEqual((await (await request(browser + '&cursor=' + encodeURIComponent(bounded.cursor))).json()).records.map(r => r.id), [tail])
  log.splice(log.indexOf(added), 1)
  reset++; revision++
  assert.equal((await (await request(aQuery + '&cursor=' + encodeURIComponent(first.cursor))).json()).reset, true)
  assert.deepEqual(ids(await (await request(bQuery)).json()), [b, bUpdate])
})

test('Git reader uses the same inventory and exact-record batches as social sync', async t => {
  const queries = []
  const a = hash('a'), b = hash('b')
  const generation = '00000000-0000-4000-8000-000000000001'
  const repo = pathId(hash('repo'))
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    assert.equal(url.pathname, '/records/sync')
    const ids = url.searchParams.getAll('id')
    const cursor = url.searchParams.get('cursor')
    queries.push([url.searchParams.get('repo'), cursor, ids])
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(ids.length ? { records: ids.map(id => ({ id, signature: 'sig', content: 'body' })) } :
      { ids: cursor ? [b] : [a], cursor: generation + (cursor ? ':2' : ':1'), more: !cursor, reset: false }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const store = apdsGitStore('http://127.0.0.1:' + server.address().port)
  const records = []
  for await (const record of store.gitRecords(repo)) records.push(record.id)
  assert.deepEqual(records, [a, b])
  assert.deepEqual(queries, [[repo, null, []], [null, null, [a]], [repo, generation + ':1', []], [null, null, [b]]])
})
