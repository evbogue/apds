// A clone downloads the bundles its head needs, not every published bundle,
// and stays usable for publishing and for cloning an exact older update.
// A Git push then adds only the changed objects.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { recordAuthor, recordPath } from '../core.mjs'
import { verifyGitRecord } from '../git-records.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(root, 'cli/apds.mjs')
const run = promisify(execFile)
const scratch = await mkdtemp(join(tmpdir(), 'apds-thin-clone-'))
const home = join(scratch, 'home')
await mkdir(home)
const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const services = []
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args],
  { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

async function service(args, settings, ready) {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(done => socket.close(done))
  const child = spawn(process.execPath, args(port), { cwd: root, env: { ...env, ...settings(port) },
    stdio: ['ignore', 'ignore', 'inherit'] })
  services.push(child)
  const http = 'http://127.0.0.1:' + port
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(http + ready).then(async response => {
      await response.body?.cancel()
      return response.ok
    }).catch(() => false)
    if (ok) return { http, ws: 'ws://127.0.0.1:' + port }
    await new Promise(done => setTimeout(done, 100))
  }
  throw Error('Fixture service did not start')
}
const relay = name => service(() => ['serve-node.mjs'], port => ({
  APDS_DATA_DIR: join(scratch, name), APDS_HOST: '127.0.0.1', APDS_PORT: String(port)
}), '/records/sync').then(addresses => ({ ...addresses, blocks: join(scratch, name, 'andfs-blocks') }))
const apds = (store, ...args) => run(process.execPath, [cli, ...args],
  { env: { ...env, ANBOT_APDS_ORIGIN: store.http } }).then(({ stdout }) => JSON.parse(stdout.trim().split('\n').at(-1)))
async function bundleOf(store, id) {
  const response = await fetch(store.http + '/records/sync?' + new URLSearchParams({ id }))
  const { records: [record] } = await response.json()
  assert.equal(record?.id, id, 'Every signed update must be held')
  return (await verifyGitRecord(record, recordAuthor(record))).body.bundle.id
}

try {
  const [writer, reader, empty, pinnedReader, httpReader] =
    await Promise.all(['writer', 'reader', 'empty', 'pinned', 'http'].map(relay))
  const source = join(scratch, 'source')
  const state = join(scratch, 'writer-state')
  execFileSync('git', ['init', '-q', '-b', 'main', '--object-format=sha1', source], { env })
  const commit = async (cwd, text) => {
    await writeFile(join(cwd, 'note'), text)
    await writeFile(join(cwd, 'data.bin'), randomBytes(4096))
    git(cwd, 'add', '.')
    git(cwd, 'commit', '-qm', text)
    return git(cwd, 'rev-parse', 'HEAD')
  }
  const updates = []
  for (const text of ['first', 'second', 'third']) {
    await commit(source, text)
    updates.push(await apds(writer, 'publish', '--data', state, '--source', source, '--branch', 'main', '--name', 'thin', '--full'))
  }
  const [first, second, third] = updates
  const repo = recordPath(first.repoId)
  const bundles = await Promise.all(updates.map(({ updateId }) => bundleOf(writer, updateId)))
  const held = store => bundles.map(id => existsSync(join(store.blocks, id)))

  const checkout = join(scratch, 'clone')
  const cloneState = join(scratch, 'clone-state')
  const cloned = await apds(reader, 'clone', repo, checkout, '--data', cloneState, '--peer', writer.ws)
  assert.equal(cloned.commit, third.commit)
  assert.equal(git(checkout, 'rev-list', '--count', 'HEAD'), '3')
  git(checkout, 'fsck', '--full')
  assert.deepEqual(held(reader), [false, false, true], 'Clone must fetch only the newest full bundle')
  assert.deepEqual(await Promise.all(updates.map(({ updateId }) => bundleOf(reader, updateId))), bundles)

  // Publish from the thin clone to a peer that has never seen the repository.
  const next = await commit(checkout, 'from the clone')
  const pushed = await apds(reader, 'publish', '--data', cloneState, '--identity-data', state,
    '--source', checkout, '--branch', 'main', '--peer', empty.ws)
  assert.equal(pushed.commit, next)
  assert.equal(pushed.peers[0].confirmed, true)
  const again = join(scratch, 'again')
  const recloned = await apds(empty, 'clone', repo, again, '--data', join(scratch, 'again-state'), '--peer', empty.ws)
  assert.equal(recloned.commit, next)
  git(again, 'fsck', '--full')

  // An exact older update brings its own bundle over WebSocket and HTTP.
  const exact = join(scratch, 'exact')
  assert.equal((await apds(pinnedReader, 'clone', recordPath(first.updateId), exact,
    '--data', join(scratch, 'exact-state'), '--peer', writer.ws)).commit, first.commit)
  assert.equal(await readFile(join(exact, 'note'), 'utf8'), 'first')
  const gateway = await service(port => [cli, 'serve', '--data', state, '--port', String(port)],
    () => ({ ANBOT_APDS_ORIGIN: writer.http }), '/sync/status')
  const overHttp = (update, name) => apds(httpReader, 'clone', '--data', join(scratch, 'http-state'),
    '--repo=' + repo, '--peer', gateway.http, '--update=' + update.updateId, join(scratch, name))
  assert.equal((await overHttp(second, 'http-second')).commit, second.commit)
  assert.deepEqual(held(httpReader), [false, true, true])
  // The head is already selected here; the pinned bundle must still arrive.
  assert.equal((await overHttp(first, 'http-first')).commit, first.commit)
  assert.equal(await readFile(join(scratch, 'http-first', 'note'), 'utf8'), 'first')
  // Git pushes and merges of older branches store small increments on a large checkpoint.
  const big = join(scratch, 'big')
  const bigState = join(scratch, 'big-state')
  const agent = join(scratch, 'agent')
  execFileSync('git', ['init', '-q', '-b', 'main', '--object-format=sha1', big], { env })
  await writeFile(join(big, 'large.bin'), randomBytes(600000))
  await commit(big, 'large')
  const { stdout: key } = await run(process.execPath, [cli, 'identity', '--data', agent], { env: { ...env, ANBOT_APDS_ORIGIN: writer.http } })
  const base = await apds(writer, 'publish', '--data', bigState, '--source', big, '--branch', 'main', '--name', 'big')
  await apds(writer, 'writers', '--data', bigState, '--allow', key.trim())
  const bigRepo = recordPath(base.repoId)
  const increment = async (store, updateId) => {
    const { records: [record] } = await (await fetch(store.http + '/records/sync?' + new URLSearchParams({ id: updateId }))).json()
    const { bundle } = (await verifyGitRecord(record, recordAuthor(record))).body
    assert.equal(bundle.format, 'andfs-git-increment-v1')
    const { size } = JSON.parse(await readFile(join(store.blocks, bundle.id), 'utf8'))
    assert(size < 20000, 'An increment must hold only the changed objects, not ' + size + ' bytes')
  }
  const bin = join(scratch, 'bin')
  await mkdir(bin)
  await symlink(join(root, 'cli/git-remote-anproto.mjs'), join(bin, 'git-remote-anproto'))
  git(big, 'remote', 'add', 'anproto', 'anproto://' + bigRepo)
  const push = async () => {
    await run('git', ['-C', big, 'push', '-q', 'anproto', 'main'], { env: { ...env,
      PATH: bin + ':' + env.PATH, ANBOT_APDS_ORIGIN: writer.http, ANBOT_GIT_PEERS: writer.ws,
      ANPROTO_ANNOUNCE_IDENTITY: agent } })
    const state = join(home, '.local/state/apds-git', bigRepo, 'selected.json')
    return JSON.parse(await readFile(state, 'utf8')).updateId
  }
  await commit(big, 'direct push')
  await increment(writer, await push())
  git(big, 'branch', 'older', base.commit)
  git(big, 'switch', '-q', 'older')
  await writeFile(join(big, 'side'), 'side')
  git(big, 'add', '.')
  git(big, 'commit', '-qm', 'side')
  git(big, 'switch', '-q', 'main')
  git(big, 'merge', '-q', '--no-ff', '--no-edit', 'older')
  await increment(writer, await push())
  const served = git(big, 'rev-parse', 'HEAD')
  const fresh = join(scratch, 'big-clone')
  const final = await apds(empty, 'clone', bigRepo, fresh, '--data', join(scratch, 'big-clone-state'), '--peer', writer.ws)
  assert.equal(final.commit, served)
  await increment(empty, final.update)
  git(fresh, 'fsck', '--full')
  assert.equal(git(fresh, 'rev-list', '--count', 'HEAD'), '4')
  console.log('PASS: direct and merge pushes store only changed objects and clone cleanly')
  console.log('PASS: thin clone, publish from it to an empty peer, and exact older updates over WebSocket and HTTP')
} finally {
  await Promise.all(services.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }))
  await rm(scratch, { recursive: true, force: true })
}
