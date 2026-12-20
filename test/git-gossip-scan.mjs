import assert from 'node:assert/strict'
import { createGitGossip } from '../lib/git-gossip.mjs'

// Discovery re-walks and re-verifies the whole signed log, so it must run
// only when the log revision changes. Queued transfers still retry on
// every scan. Regression: the 3s scan timer pegged a relay with a large
// log and starved peer inventory/block serving (2026-12-14).
let queries = 0
let revision = 1
const apds = {
  ensureOpenLog: async () => {},
  query: async () => { queries++; return [] },
  parseYaml: async () => ({}),
  getRecordRevision: () => revision
}
const blocks = async () => new Response(null, { status: 404 })
const gossip = createGitGossip({
  apds, blocks, repositories: [], media: null, imageJobs: null, gitJobs: null
})
const socket = { readyState: 1, send() {} }
await gossip.scan(new Set([socket]))
await gossip.scan(new Set([socket]))
await gossip.scan(new Set([socket]))
assert.equal(queries, 1, 'unchanged revision must not re-query the log')
revision = 2
await gossip.scan(new Set([socket]))
assert.equal(queries, 2, 'changed revision must rediscover')
console.log('PASS: git gossip discovery runs only on log revision change')

// A failed historical job yields to discovery and the next job even if
// every remote want consumes the entire time budget.
const ids = ['a'.repeat(43), 'b'.repeat(43)]
const attempted = []
const originalNow = Date.now
let time = originalNow()
try {
  Date.now = () => time
  const backlog = createGitGossip({
    apds, repositories: [],
    blocks: { async fetchBlock(id) { attempted.push(id); time += 2500; throw Error('offline') } },
    gitJobs: { initialize() {}, keys: () => ids, get: id => JSON.stringify({ repo: id, manifests: [id] }) }
  })
  await backlog.scan([socket])
  assert.deepEqual(attempted, [ids[0]])
  revision++
  await backlog.scan([socket])
  assert.deepEqual(attempted, ids)
  assert.equal(queries, 4)
} finally { Date.now = originalNow }
