// Probe the P1 checkpoint budget with real Git bundles, not signed APDS writes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createCipheriv, createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkpointDue, maxBundleIncrements } from '../git-bundles.mjs'
import { gitEnv, gitOptions } from '../repository.mjs'

assert.equal(checkpointDue(1000, [400, 300], 299), false)
assert.equal(checkpointDue(1000, [400, 300], 300), true)
assert.equal(checkpointDue(1000, [], 1001), true)
assert.equal(checkpointDue(Number.MAX_SAFE_INTEGER, [Number.MAX_SAFE_INTEGER - 1], 1), true)
assert.throws(() => checkpointDue(1000, [-1], 1), /Invalid Git checkpoint budget/)

const seed = 'anproto-git-p1-fixture-v1'
const ref = 'refs/heads/main'
const root = await mkdtemp(join(tmpdir(), 'apds-checkpoint-budget-'))
const source = join(root, 'source')
const env = { ...gitEnv }
const git = (cwd, ...args) => execFileSync('git', [...gitOptions, '-C', cwd, ...args], {
  env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
}).trim()
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
try {
  git(root, 'init', '-q', '-b', 'main', '--object-format=sha1', source)
  const blob = createCipheriv('aes-256-ctr', createHash('sha256').update(seed).digest(), Buffer.alloc(16))
    .update(Buffer.alloc(32 * 1024 * 1024))
  const fixtureSha256 = digest(blob)
  await writeFile(join(source, 'opaque.bin'), blob)
  let previous, checkpoint, increments = []
  const rows = []
  for (let step = 0; step <= maxBundleIncrements + 2; step++) {
    await writeFile(join(source, 'note.txt'), 'revision ' + step + '\n')
    git(source, 'add', 'opaque.bin', 'note.txt')
    const date = '2020-01-01T00:00:' + String(step).padStart(2, '0') + 'Z'
    env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = date
    git(source, '-c', 'user.name=P1 Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-q', '-m', 'fixture ' + step)
    const commit = git(source, 'rev-parse', 'HEAD')
    const path = join(root, step + '.bundle')
    let kind = 'checkpoint', candidateBytes
    if (previous) {
      git(source, 'bundle', 'create', path, ref, '^' + previous)
      candidateBytes = (await stat(path)).size
      if (!checkpointDue(checkpoint.bundleBytes, increments.map(row => row.bundleBytes), candidateBytes))
        kind = 'increment'
      else await rm(path)
    }
    if (kind === 'checkpoint') git(source, 'bundle', 'create', path, ref)
    const row = { step, kind, commit, bundleBytes: (await stat(path)).size, candidateBytes }
    rows.push(row)
    if (kind === 'checkpoint') { checkpoint = row; increments = [] }
    else increments.push(row)
    previous = commit
  }
  assert.deepEqual(rows.filter(row => row.kind === 'checkpoint').map(row => row.step), [0, 33])
  assert.deepEqual(increments.map(row => row.step), [34])
  const cold = join(root, 'restored')
  for (const row of rows.filter(row => row.step < checkpoint.step))
    await rm(join(root, row.step + '.bundle'))
  git(root, 'clone', '-q', '--branch', 'main', join(root, checkpoint.step + '.bundle'), cold)
  for (const row of increments) git(cold, 'pull', '--ff-only', join(root, row.step + '.bundle'), ref)
  assert.equal(git(cold, 'rev-parse', 'HEAD'), previous)
  assert.equal(digest(await readFile(join(cold, 'opaque.bin'))), fixtureSha256)
  git(cold, 'fsck', '--full')
  console.log(JSON.stringify({ seed, fixtureSha256, git: git(root, '--version'), rows,
    restored: { checkpoint: checkpoint.step, increments: increments.map(row => row.step), commit: previous } }, null, 2))
} finally {
  await rm(root, { recursive: true, force: true })
}
