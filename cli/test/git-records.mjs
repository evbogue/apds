// Validator coverage for fork anchors and merge proposals: both pin exact
// heads and move no ref; malformed pins are rejected.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadIdentity } from '../storage.mjs'
import { createGitRecord, isGitRecordType, verifyGitRecord } from '../git-records.mjs'

const dir = await mkdtemp(join(tmpdir(), 'apds-git-records-'))
try {
  await mkdir(join(dir, 'owner'))
  const owner = await loadIdentity(join(dir, 'owner'), true)
  const hash = fill => Buffer.alloc(32, fill).toString('base64')
  const commit = fill => fill.repeat(40)
  const upstream = { format: 'anproto', id: hash(1), update: hash(2), commit: commit('a') }
  const fork = { format: 'anproto', id: hash(3), update: hash(4), commit: commit('b') }

  assert.equal(isGitRecordType('git-merge-proposal'), true)

  const forkRepo = await createGitRecord(owner, {
    anbot: 1, type: 'git-repo', name: 'fork', defaultRef: 'refs/heads/main', forkOf: upstream,
  })
  assert.deepEqual((await verifyGitRecord(forkRepo, owner.author)).body.forkOf, upstream)

  const proposal = await createGitRecord(owner, {
    anbot: 1, type: 'git-merge-proposal', upstream, fork, ref: 'refs/heads/main',
  })
  const verified = await verifyGitRecord(proposal, owner.author)
  assert.deepEqual(verified.body.upstream, upstream)
  assert.deepEqual(verified.body.fork, fork)

  const invalid = [
    { anbot: 1, type: 'git-repo', name: 'x', forkOf: { ...upstream, commit: 'nope' } },
    { anbot: 1, type: 'git-repo', name: 'x', forkOf: { format: 'anproto', id: hash(1) } },
    { anbot: 1, type: 'git-merge-proposal', upstream, fork: upstream, ref: 'refs/heads/main' },
    { anbot: 1, type: 'git-merge-proposal', upstream, fork: { ...fork, update: upstream.update }, ref: 'refs/heads/main' },
    { anbot: 1, type: 'git-merge-proposal', upstream, fork, ref: 'main' },
    { anbot: 1, type: 'git-merge-proposal', upstream: { ...upstream, update: 'x' }, fork, ref: 'refs/heads/main' },
  ]
  for (const fields of invalid) {
    await assert.rejects(() => createGitRecord(owner, fields), /Invalid/)
  }
  console.log('git-records: forkOf + git-merge-proposal validation ok')
} finally {
  await rm(dir, { recursive: true, force: true })
}
