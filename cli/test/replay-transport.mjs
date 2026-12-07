// Replay/convergence harness for GIT_FUNCTIONALITY_WORK_ORDER.md §5 checkbox 2.
//
// Drives pullFromPeer over a fake transport so poll order, duplicates, gaps,
// missing blocks and unauthorized records are deterministic. The transport
// serves records and blocks read from a real published store, so every
// record is genuinely signed and every block genuinely hashed; the only
// forged pieces are the unauthorized records themselves, crafted with a
// second identity (or, for the discussion case, with the publisher's own
// identity and a bundle that does not exist).
//
// Usage:
//   node test/replay-transport.mjs <repo-top> <source-data> <target-data>
//     <rogue-data> <side-commit> <scenario>
//
// Scenarios: reverse, duplicates, gap, missing-block, rogue-update,
// foreign-repo, discussion. Each prints one PASS line and exits non-zero
// on any failed assertion.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [top, sourceRoot, targetRoot, rogueRoot, sideCommit, scenario] = process.argv.slice(2)
assert.ok(top && sourceRoot && targetRoot && rogueRoot && sideCommit && scenario, 'Missing arguments')

const { base64Encode, recordPath, utf8Encode } = await import(pathToFileURL(join(top, 'core.mjs')))
const { createFsStore, initializeStore, listVerifiedRecords, loadIdentity } =
  await import(pathToFileURL(join(top, 'storage.mjs')))
const { createGitRecord } = await import(pathToFileURL(join(top, 'git-records.mjs')))
const { createPost } = await import(pathToFileURL(join(top, 'social.mjs')))
const { pullFromPeer } = await import(pathToFileURL(join(top, 'sync-loop.mjs')))
const { selectedRepository } = await import(pathToFileURL(join(top, 'repository.mjs')))

// The published chain, read out of the source store and ordered the way
// the poll orders records: (payload timestamp, record id).
const sourceStore = createFsStore(sourceRoot)
const selection = await sourceStore.getSelection()
assert.ok(selection, 'Source store has no selection')
const { repoId, ref } = selection
const update3Id = selection.updateId
const entries = (await listVerifiedRecords(sourceRoot)).sort((a, b) =>
  (a.timestamp - b.timestamp) || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0))
const repoRecord = entries.find(entry => entry.body.type === 'git-repo')
assert.ok(repoRecord && repoRecord.record.id === repoId, 'Source has no git-repo record')
const updates = entries.filter(entry => entry.body.type === 'git-update')
assert.equal(updates.length, 3, 'Source chain is not three updates')
const update3 = updates.find(entry => entry.record.id === update3Id)
const update2 = updates.find(entry => entry.record.id === update3.body.previous)
const update1 = updates.find(entry => entry.record.id === update2.body.previous)
assert.ok(update1 && (update1.body.previous ?? null) === null, 'Source chain does not link back to a root')
const head3 = update3.body.commit
const head2 = update2.body.commit
const head1 = update1.body.commit
const v3Bundle = update3.body.bundle.id
const v3Chunks = JSON.parse(readFileSync(join(sourceRoot, 'blocks', v3Bundle), 'utf8')).chunks
assert.ok(Array.isArray(v3Chunks) && v3Chunks.length > 0, 'v3 bundle has no chunks')
const gitRecords = [repoRecord.record, update1.record, update2.record, update3.record]
const expectedRepo = recordPath(repoId)

const blocks = new Map()
for (const name of readdirSync(join(sourceRoot, 'blocks'))) {
  blocks.set(name, readFileSync(join(sourceRoot, 'blocks', name)))
}

// A transport serving the given records in the given order, paginated so
// the pull client must follow cursors. block() throws for withheld or
// unknown hashes, the way an HTTP 404 surfaces.
function makeTransport(records, { pageSize = 2, withhold = new Set() } = {}) {
  return {
    async poll(cursor) {
      const index = cursor === null ? 0 : Number(cursor)
      assert.ok(Number.isSafeInteger(index) && index >= 0 && index <= records.length, `Bad poll cursor ${cursor}`)
      const page = records.slice(index, index + pageSize)
      const next = index + pageSize
      return utf8Encode(JSON.stringify({
        records: page, nextSince: next < records.length ? String(next) : null
      }))
    },
    async block(hash) {
      if (withhold.has(hash)) throw new Error(`Block unavailable: ${hash}`)
      const bytes = blocks.get(hash)
      if (bytes === undefined) throw new Error(`Block unavailable: ${hash}`)
      return new Uint8Array(bytes)
    }
  }
}

async function pull(transport) {
  return pullFromPeer(targetRoot, undefined, { transport, expectedRepo })
}

async function selected() {
  return createFsStore(targetRoot).getSelection()
}

async function servedHead() {
  const { bare, ref: servedRef } = await selectedRepository(targetRoot, new Map())
  return execFileSync('git', ['--git-dir', bare, 'rev-parse', servedRef], { encoding: 'utf8' }).trim()
}

function storedRecordFiles() {
  return readdirSync(join(targetRoot, 'records')).filter(name => !name.startsWith('.'))
}

function assertConverged(updateId, commit) {
  return (async () => {
    const current = await selected()
    assert.equal(current?.updateId, updateId, 'Selection did not converge')
    assert.equal(current?.ref, ref, 'Selection ref moved')
    assert.equal(await servedHead(), commit, 'Served bytes did not converge')
  })()
}

async function expectPullError(transport, pattern) {
  let error
  try {
    await pull(transport)
  } catch (caught) {
    error = caught
  }
  assert.ok(error, 'Pull unexpectedly succeeded')
  assert.match(error.message, pattern, `Pull failed with the wrong error: ${error.message}`)
  return error
}

initializeStore(targetRoot, dirname(targetRoot))

if (scenario === 'reverse') {
  // The whole chain offered newest-first: replay must not depend on poll order.
  const result = await pull(makeTransport([...gitRecords].reverse()))
  assert.equal(result.updateId, update3Id, 'Reverse-order pull picked the wrong head')
  assert.equal(result.stored, 4, 'Reverse-order pull stored the wrong record count')
  assert.equal(result.posts, 0, 'Reverse-order pull stored posts it was never offered')
  await assertConverged(update3Id, head3)
  console.log(`PASS: replay reverse converged to ${head3} from a newest-first poll`)
} else if (scenario === 'duplicates') {
  // The same update twice on one page and twice across pages, then an
  // identical re-pull: duplicates must not double-store or move anything.
  const records = [update3.record, update1.record, update2.record, update2.record, update1.record, repoRecord.record]
  const first = await pull(makeTransport(records))
  assert.equal(first.updateId, update3Id, 'Duplicate poll picked the wrong head')
  assert.equal(first.stored, 4, 'Duplicate records were stored twice')
  await assertConverged(update3Id, head3)
  const second = await pull(makeTransport(records))
  assert.deepEqual(
    { stored: second.stored, fetched: second.fetched, posts: second.posts },
    { stored: 0, fetched: 0, posts: 0 }, 'Re-pull after duplicates was not a no-op')
  assert.equal(second.updateId, update3Id, 'Re-pull moved the selection')
  console.log(`PASS: replay duplicates converged to ${head3} and re-pulled as a no-op`)
} else if (scenario === 'gap') {
  // A peer that has v1, then offers v1+v3 with v2 missing: the pull must
  // fail closed on the incomplete chain, keep serving v1, and converge
  // once the missing middle arrives.
  await pull(makeTransport([repoRecord.record, update1.record]))
  await assertConverged(update1.record.id, head1)
  await expectPullError(
    makeTransport([repoRecord.record, update1.record, update3.record]), /Update chain is incomplete/)
  await assertConverged(update1.record.id, head1)
  const result = await pull(makeTransport(gitRecords))
  assert.equal(result.updateId, update3Id, 'Gap repair picked the wrong head')
  await assertConverged(update3Id, head3)
  console.log(`PASS: replay gap failed closed on the incomplete chain and converged to ${head3} on retry`)
} else if (scenario === 'missing-block') {
  // One chunk of the newest bundle withheld: the pull must fail without a
  // selection, then converge once the block appears.
  const withhold = new Set([v3Chunks[0]])
  await expectPullError(makeTransport(gitRecords, { withhold }), /Block unavailable/)
  assert.equal(await selected(), undefined, 'Failed pull wrote a selection')
  const result = await pull(makeTransport(gitRecords))
  assert.equal(result.updateId, update3Id, 'Block repair picked the wrong head')
  assert.ok(result.fetched >= 1, 'Block repair fetched nothing')
  await assertConverged(update3Id, head3)
  console.log(`PASS: replay missing-block failed without a selection and converged to ${head3} on retry`)
} else if (scenario === 'rogue-update') {
  // A well-formed git-update signed by a second identity, newer than the
  // tip and pointing at it (so it would win the tip race if the author
  // filter were missing), naming a divergent commit. It must be verified
  // and then ignored: never stored, never selected, never served.
  const rogue = await loadIdentity(rogueRoot)
  const rogueUpdate = await createGitRecord(rogue, {
    anbot: 1, type: 'git-update', repo: { format: 'anproto', id: repoId },
    ref, objectFormat: 'sha1', commit: sideCommit,
    bundle: { format: 'andfs-v1', id: v3Bundle }, previous: update3Id
  })
  const result = await pull(makeTransport([...gitRecords, rogueUpdate]))
  assert.equal(result.updateId, update3Id, 'Rogue update moved the selection')
  assert.ok(!storedRecordFiles().includes(recordPath(rogueUpdate.id)), 'Rogue update was stored')
  await assertConverged(update3Id, head3)
  console.log(`PASS: replay rogue-update ignored the non-publisher update and stayed on ${head3}`)
} else if (scenario === 'foreign-repo') {
  // A second repository from the same publisher. Offered alongside the
  // real one to a fresh node it must fail closed; offered to a node that
  // already selected the real repo it must be ignored.
  const publisher = await loadIdentity(sourceRoot)
  const foreignRepoId = base64Encode(randomBytes(32))
  const foreignRepo = await createGitRecord(publisher, { anbot: 1, type: 'git-repo', name: 'foreign' })
  const foreignUpdate = await createGitRecord(publisher, {
    anbot: 1, type: 'git-update', repo: { format: 'anproto', id: foreignRepoId },
    ref, objectFormat: 'sha1', commit: head3,
    bundle: { format: 'andfs-v1', id: v3Bundle }, previous: null
  })
  await expectPullError(
    makeTransport([...gitRecords, foreignRepo, foreignUpdate]), /Remote serves multiple repositories/)
  assert.equal(await selected(), undefined, 'Multi-repository pull wrote a selection')
  assert.deepEqual(storedRecordFiles(), [], 'Multi-repository pull stored records')
  await pull(makeTransport(gitRecords))
  await assertConverged(update3Id, head3)
  const result = await pull(makeTransport([...gitRecords, foreignRepo, foreignUpdate]))
  assert.equal(result.updateId, update3Id, 'Foreign repository moved the selection')
  assert.ok(!storedRecordFiles().includes(recordPath(foreignRepo.id)), 'Foreign repository was stored')
  assert.ok(!storedRecordFiles().includes(recordPath(foreignUpdate.id)), 'Foreign update was stored')
  await assertConverged(update3Id, head3)
  console.log(`PASS: replay foreign-repo failed closed fresh and was ignored once selected, staying on ${head3}`)
} else if (scenario === 'discussion') {
  // The publisher's own discussion of a fake update: a post whose body
  // carries a complete git-update YAML block must replicate as a post and
  // never touch refs or the selection. Then a publisher-signed update
  // whose bundle does not exist must fail closed, and the next clean pull
  // must converge.
  const publisher = await loadIdentity(sourceRoot)
  const postText = [
    'Discussing the next release:',
    '',
    '```yaml',
    '---',
    'anbot: 1',
    'type: git-update',
    'repo:',
    '  format: anproto',
    `  id: ${repoId}`,
    'ref: refs/heads/main',
    `commit: ${sideCommit}`,
    'bundle:',
    '  format: andfs-v1',
    `  id: ${v3Bundle}`,
    `previous: ${update3Id}`,
    '---',
    '```',
    '',
    'That should not move anything.'
  ].join('\n')
  const post = await createPost(publisher, postText)
  const first = await pull(makeTransport([...gitRecords, post]))
  assert.equal(first.updateId, update3Id, 'Discussion moved the selection')
  assert.equal(first.posts, 1, 'Discussion post was not stored as a post')
  assert.ok(await createFsStore(targetRoot).getPost(post.id), 'Discussion post is missing from posts/')
  assert.equal(storedRecordFiles().length, 4, 'Discussion leaked into records/')
  await assertConverged(update3Id, head3)
  const fakeUpdate = await createGitRecord(publisher, {
    anbot: 1, type: 'git-update', repo: { format: 'anproto', id: repoId },
    ref, objectFormat: 'sha1', commit: sideCommit,
    bundle: { format: 'andfs-v1', id: base64Encode(randomBytes(32), true) }, previous: update3Id
  })
  await expectPullError(makeTransport([...gitRecords, fakeUpdate]), /Block unavailable/)
  // The failed pull must leave the phase-1 selection untouched.
  await assertConverged(update3Id, head3)
  const result = await pull(makeTransport(gitRecords))
  assert.equal(result.updateId, update3Id, 'Clean pull after discussion picked the wrong head')
  await assertConverged(update3Id, head3)
  console.log(`PASS: replay discussion replicated the post without moving refs and converged to ${head3}`)
} else {
  throw new Error(`Unknown replay scenario ${scenario}`)
}
