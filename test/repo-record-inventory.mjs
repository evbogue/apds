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
  const request = query => handle(new Request('http://127.0.0.1/records' + query))
  const a = gitRepo('A'), b = gitRepo('B')
  const bUpdate = update(b, 'other repo')
  for (let i = 0; i < 650; i++) add('---\nname: Fixture\n---\nSocial post ' + i)
  const aIds = [a]
  for (let i = 0; i < 101; i++) aIds.push(update(a, 'Update ' + i))
  const aQuery = '?repo=' + pathId(a)
  const bQuery = '?repo=' + pathId(b)
  const ids = page => page.records.map(record => record.id)
  const first = await (await request(aQuery)).json()
  assert.equal(first.repo, pathId(a))
  assert.equal(first.more, true)
  assert.deepEqual(ids(first), aIds.slice(0, 100))
  const beforeWarm = inspections
  const second = await (await request(aQuery + '&after=' + encodeURIComponent(first.cursor))).json()
  assert.equal(second.more, false)
  assert.deepEqual(ids(second), aIds.slice(100))
  assert.equal(inspections - beforeWarm, 2, 'warm scoped reads must not inspect unrelated envelopes')
  assert.deepEqual(ids(await (await request(bQuery)).json()), [b, bUpdate])
  const added = update(b, 'new update')
  assert.deepEqual(ids(await (await request(bQuery)).json()), [b, bUpdate, added])
  assert.equal((await request('?repo=bad')).status, 400)
  const legacy = await (await request('?after=0')).json()
  assert.equal(legacy.repo, undefined)
  assert.equal(legacy.cursor, '100')
  assert.equal(legacy.records.length, 100)
  log.splice(log.indexOf(added), 1)
  reset++; revision++
  assert.equal((await request(aQuery + '&after=' + encodeURIComponent(first.cursor))).status, 409)
  assert.deepEqual(ids(await (await request(bQuery)).json()), [b, bUpdate])
})

test('Git reader interoperates with an older relay that ignores repo scope', async t => {
  const queries = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const after = url.searchParams.get('after')
    queries.push([url.searchParams.get('repo'), after])
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ records: [{ id: after }], cursor: '100', more: after === '0' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const repo = pathId(hash('repo'))
  const store = apdsGitStore('http://127.0.0.1:' + server.address().port)
  const records = []
  for await (const record of store.gitRecords(repo)) records.push(record.id)
  assert.deepEqual(records, ['0', '100'])
  assert.deepEqual(queries, [[repo, '0'], [null, '100']])
})
