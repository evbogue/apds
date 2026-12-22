import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { createGitRecord } from '../cli/git-records.mjs'
import { loadIdentity } from '../cli/storage.mjs'
import { yaml } from '../lib/yaml.js'

const exec = promisify(execFile)
const git = async (...args) => (await exec('git', args, { timeout: 12000 })).stdout.trim()
const processExit = child => new Promise(resolve => child.once('close', resolve))

test('a single relay serves both repository hashes using only complete local Git bundles', { timeout: 90000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'apds-local-clone-'))
  const running = new Map()
  t.after(async () => {
    for (const child of running.keys()) child.kill('SIGTERM')
    await Promise.all(running.values())
    await rm(scratch, { recursive: true, force: true })
  })
  async function relay(name, repos = '') {
    const dir = join(scratch, name)
    const child = spawn(process.execPath, ['serve-node.mjs'], { env: {
      ...process.env, APDS_DATA_DIR: dir, APDS_PORT: '0', APDS_HOST: '127.0.0.1',
      APDS_PEER: '', APDS_BLOCK_ORIGINS: '', APDS_GIT_REPOS: repos, APDS_SERVE_GIT_CLONES: repos ? '1' : ''
    }, stdio: ['ignore', 'pipe', 'inherit'] })
    const done = processExit(child)
    running.set(child, done)
    done.then(() => running.delete(child))
    for await (const line of createInterface({ input: child.stdout })) {
      const address = /^APDS Node listening on (.+)$/.exec(line)?.[1]
      if (address) return { origin: 'http://' + address, dir, async stop() { child.kill('SIGTERM'); await done } }
    }
    throw new Error('Relay exited before startup')
  }
  const source = await relay('writer')
  async function fixture(name) {
    const work = join(scratch, name)
    const state = join(scratch, name + '-state')
    await mkdir(work)
    await git('-C', work, 'init', '-q', '-b', 'main')
    return async text => {
      await writeFile(join(work, 'file.txt'), text + '\n')
      await git('-C', work, 'add', 'file.txt')
      await git('-C', work, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', text)
      const { stdout } = await exec(process.execPath, ['cli/apds.mjs', 'publish', '--data', state,
        '--source', work, '--branch', 'main'], { env: { ...process.env, ANBOT_APDS_ORIGIN: source.origin } })
      const result = JSON.parse(stdout)
      return { ...result, hash: Buffer.from(result.repoId, 'base64').toString('base64url') }
    }
  }
  const a = await fixture('alpha'), b = await fixture('beta')
  const first = await a('alpha first'), second = await b('beta first')
  const third = await a('alpha second')
  // Legacy seeds signed the branch only in their updates.
  const owner = await loadIdentity(scratch, true)
  const seed = await createGitRecord(owner, { anbot: 1, type: 'git-repo', name: 'legacy' })
  const info = await yaml.parse(((await (await fetch(source.origin + '/records/sync?id=' + encodeURIComponent(second.updateId))).json()).records[0]).content)
  const tip = await createGitRecord(owner, { anbot: 1, type: 'git-update',
    repo: { format: 'anproto', id: seed.id }, ref: 'refs/heads/main',
    objectFormat: 'sha1', commit: second.commit, bundle: info.bundle })
  const legacy = { hash: Buffer.from(seed.id, 'base64').toString('base64url'), commit: second.commit }
  const broken = await createGitRecord(owner, { anbot: 1, type: 'git-repo', name: 'rewind' })
  const brokenHash = Buffer.from(broken.id, 'base64').toString('base64url')
  let reader = await relay('reader', [first.hash, second.hash, legacy.hash, brokenHash].join(','))
  for (const record of [seed, tip]) {
    const result = await fetch(reader.origin + '/records', { method: 'POST', body: JSON.stringify(record) })
    assert.ok(result.ok, await result.text())
  }
  const url = repo => reader.origin + '/git/' + repo.hash + '.git'
  const status = async (repo, service = 'git-upload-pack') =>
    (await fetch(url(repo) + '/info/refs?service=' + service)).status
  assert.equal(await status(first), 503)
  assert.equal(await status(first, 'git-receive-pack'), 404)
  assert.equal(await status({ hash: 'A'.repeat(43) }), 404)
  async function copyRecord(id) {
    const response = await fetch(source.origin + '/records/sync?id=' + encodeURIComponent(id))
    assert.equal(response.status, 200)
    const record = (await response.json()).records[0]
    assert.equal(record?.id, id)
    const saved = await fetch(reader.origin + '/records', { method: 'POST', body: JSON.stringify(record) })
    assert.ok(saved.ok, await saved.text())
    return record
  }
  async function putBlock(hash, bytes) {
    const response = await fetch(reader.origin + '/andfs/blocks/' + hash, { method: 'PUT', body: bytes })
    assert.ok(response.ok)
  }
  async function ready(repo, commit = repo.commit) {
    const until = Date.now() + 18000
    while (Date.now() < until) {
      try {
        const refs = await git('ls-remote', url(repo), 'HEAD')
        if (refs === commit + '\tHEAD') return
      } catch {}
      await sleep(200)
    }
    assert.fail('Expected ready Git tip ' + commit)
  }
  await copyRecord(first.repoId)
  await copyRecord(second.repoId)
  const initial = await yaml.parse((await copyRecord(first.updateId)).content)
  await copyRecord(second.updateId)
  const later = await yaml.parse(((await (await fetch(source.origin + '/records/sync?id=' + encodeURIComponent(third.updateId))).json()).records[0]).content)
  // Keep the new manifest out of local APDS until after the writer stops.
  // All block transfers here are explicit and no upstream is configured.
  const withheld = await readFile(join(source.dir, 'andfs-blocks', later.bundle.id))
  for (const hash of await readdir(join(source.dir, 'andfs-blocks'))) {
    if (hash !== later.bundle.id) await putBlock(hash, await readFile(join(source.dir, 'andfs-blocks', hash)))
  }
  await ready(legacy)
  await ready(first)
  await ready(second)
  await copyRecord(third.updateId)
  await sleep(2500)
  await ready(first)
  const api = (view, query = '') => fetch(reader.origin + '/api/git/' + first.hash + '/' + view + query)
  const pending = await api('commit', '?rev=' + third.commit)
  assert.equal(pending.status, 409)
  assert.equal((await pending.json()).error, 'pending')
  const waitingPin = Buffer.from(third.updateId, 'base64').toString('base64url')
  assert.equal((await api('overview', '?rev=update:' + waitingPin)).status, 409)
  await source.stop()

  async function clone(repo, name, revision = repo.commit) {
    const path = join(scratch, name)
    await git('clone', '-q', url(repo), path)
    assert.equal(await git('-C', path, 'rev-parse', 'HEAD'), revision)
    await git('-C', path, 'fsck', '--full')
    return path
  }
  const existing = await clone(first, 'old-tip')
  await putBlock(later.bundle.id, withheld)
  await ready(third)
  const file = await api('blob', '?path=file.txt&rev=' + third.commit)
  assert.equal((await file.json()).revision.commit, third.commit)
  const pin = Buffer.from(first.updateId, 'base64').toString('base64url')
  const pinned = await api('commit', '?rev=update:' + pin)
  assert.equal((await pinned.json()).revision.commit, first.commit)
  const raw = await fetch(reader.origin + '/git/' + first.hash + '/raw/file.txt?rev=' + first.commit)
  assert.equal(await raw.text(), 'alpha first\n')
  assert.equal(raw.headers.get('content-security-policy'), 'sandbox')
  assert.equal((await api('blob', '?path=absent')).status, 404)
  await git('-C', existing, 'fetch', '-q', 'origin')
  assert.equal(await git('-C', existing, 'rev-parse', 'origin/main'), third.commit)
  // All objects exist, but the middle signed edge goes backwards.
  let previous = null
  for (const data of [null, later, initial, later]) {
    const record = data ? await createGitRecord(owner, {
      anbot: 1, type: 'git-update', repo: { format: 'anproto', id: broken.id },
      ref: 'refs/heads/main', objectFormat: 'sha1', commit: data.commit,
      bundle: data.bundle, previous
    }) : broken
    const saved = await fetch(reader.origin + '/records', { method: 'POST', body: JSON.stringify(record) })
    assert.ok(saved.ok, await saved.text())
    if (data) previous = record.id
  }
  await sleep(3500)
  const rejected = await fetch(reader.origin + '/api/git/' + brokenHash + '/overview')
  assert.equal(rejected.status, 409)
  assert.equal((await rejected.json()).error, 'conflict')
  assert.equal(await status({ hash: brokenHash }), 409)
  await reader.stop()
  reader = await relay('reader', first.hash + ',' + second.hash)
  await ready(third)
  await ready(second)
  await Promise.all([clone(third, 'restarted-alpha'), clone(second, 'restarted-beta')])
})
