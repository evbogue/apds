import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bundlePayloadPlan, bundlePrerequisites, fullBundleFormat, incrementalBundleFormat, maxBundleIncrements } from '../git-bundles.mjs'
import { chunkSize } from '../core.mjs'
import { createGitRecord } from '../git-records.mjs'
import { gitEnv, publish, repositoryAtUpdate } from '../repository.mjs'
import { withGitPeers } from '../peer-git.mjs'
import { pullFromPeer } from '../sync-loop.mjs'
import { createFsStore, loadIdentity, readGitRecord, storeBundle, writeGitRecord } from '../storage.mjs'

const ref = 'refs/heads/main'
const hash = 'I'.repeat(43) + '='
const commit = 'a'.repeat(40)
const baseCommit = 'b'.repeat(40)
const fields = (format, id, base) => ({
  anbot: 1, type: 'git-update', repo: { format: 'anproto', id: hash },
  ref, objectFormat: 'sha1', commit,
  ...(base && { previous: hash }),
  bundle: { format, id, ...(base && { baseCommit: base }) }
})
const fake = (id, parent, previousCommit, tip, format = incrementalBundleFormat) => ({
  record: { id }, body: { ...fields(format, 'C'.repeat(43), format === fullBundleFormat ? null : previousCommit),
    commit: tip, previous: parent }
})
const a = fake('checkpoint', null, null, baseCommit, fullBundleFormat)
const b = fake('increment', 'checkpoint', baseCommit, commit)
assert.deepEqual(await bundlePayloadPlan(b, async () => a), [a, b])
await assert.rejects(bundlePayloadPlan({ ...b, body: { ...b.body, previous: b.record.id } }, async () => b), /predecessor/)
await assert.rejects(bundlePayloadPlan(b, async () => ({ ...a, body: { ...a.body, ref: 'refs/heads/other' } })), /dependency chain/)
await assert.rejects(bundlePayloadPlan(b, async () => ({ ...a, body: { ...a.body, commit } })), /signed predecessor/)
let longChain = a
const nodes = new Map([[a.record.id, a]])
for (let i = 0; i <= maxBundleIncrements; i++) {
  const item = fake(String(i), longChain.record.id, longChain.body.commit, String(i).padStart(40, '0'))
  nodes.set(item.record.id, item)
  longChain = item
}
await assert.rejects(bundlePayloadPlan(longChain, async id => nodes.get(id)), /checkpoint limit/)
assert.deepEqual(bundlePrerequisites('# v2 git bundle\n-' + baseCommit + ' base\n' + commit + ' ' + ref + '\n\nPACK'), [baseCommit])
assert.throws(() => bundlePrerequisites('# v2 git bundle\n'), /header/)

const scratch = await mkdtemp(join(tmpdir(), 'apds-incremental-read-'))
const node = join(scratch, 'identity')
const source = join(scratch, 'source')
const data = join(scratch, 'relay')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const relays = []
async function sparePort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}
async function startRelay(folder) {
  const port = await sparePort()
  const relay = spawn(process.execPath, [new URL('../../serve-node.mjs', import.meta.url).pathname], {
    env: { ...process.env, APDS_DATA_DIR: folder, APDS_HOST: '127.0.0.1', APDS_PORT: String(port),
      APDS_PEER: '', APDS_GIT_REPOS: '' }, stdio: ['ignore', 'ignore', 'inherit']
  })
  relays.push(relay)
  const origin = 'http://127.0.0.1:' + port
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(origin + '/records/sync', { signal: AbortSignal.timeout(1000) })
      await r.body?.cancel()
      if (r.ok) return { port, origin, stop: async () => {
        const exited = once(relay, 'exit')
        relay.kill()
        await exited
      } }
    } catch { /* Wait for the disposable relay. */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('Local relay did not start')
}

async function startGitGateway(folder, storageOrigin, repoHash) {
  const port = await sparePort()
  const gateway = spawn(process.execPath, [new URL('../apds.mjs', import.meta.url).pathname,
    'serve', '--data', folder, '--host', '127.0.0.1', '--port', String(port)], {
    env: { ...process.env, ANBOT_APDS_ORIGIN: storageOrigin }, stdio: ['ignore', 'ignore', 'inherit']
  })
  relays.push(gateway)
  const origin = 'http://127.0.0.1:' + port
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(origin + '/sync/status', { signal: AbortSignal.timeout(1000) })
      await r.body?.cancel()
      if (r.ok) return origin + '/git/' + repoHash + '.git'
    } catch { /* Wait for the disposable Git gateway. */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('Local Git gateway did not start')
}

async function localBundle(name, ...revisions) {
  const path = join(scratch, name + '.bundle')
  git(source, 'bundle', 'create', path, ref, ...revisions)
  return storeBundle(node, path)
}

try {
  const writer = await startRelay(data)
  const { port, origin } = writer
  process.env.ANBOT_APDS_ORIGIN = origin
  await mkdir(node)
  git(scratch, 'init', '-q', '-b', 'main', '--object-format=sha1', source)
  async function revise(text) {
    await writeFile(join(source, 'note'), text + '\n')
    git(source, 'add', 'note')
    git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', text)
    return git(source, 'rev-parse', 'HEAD')
  }
  const genesis = await revise('genesis')
  const genesisBundle = await localBundle('genesis')
  const checkpoint = await revise('checkpoint')
  const checkpointBundle = await localBundle('checkpoint')
  const head = await revise('increment')
  const incrementBundle = await localBundle('increment', '^' + checkpoint)

  const identity = await loadIdentity(node, true)
  const outsider = await mkdir(join(scratch, 'outsider')).then(() => loadIdentity(join(scratch, 'outsider'), true))
  await assert.rejects(createGitRecord(identity, fields(incrementalBundleFormat, incrementBundle, null)), /predecessor/)
  await assert.rejects(createGitRecord(identity, { ...fields(incrementalBundleFormat, incrementBundle, checkpoint), proposal: hash }), /predecessor/)
  const repoId = await writeGitRecord(node, identity, { anbot: 1, type: 'git-repo', name: 'p1-local', defaultRef: ref })
  const repoHash = Buffer.from(repoId, 'base64').toString('base64url')
  const write = (commit, previous, bundle, signer = identity, policy) =>
    writeGitRecord(node, signer, { anbot: 1, type: 'git-update', repo: { format: 'anproto', id: repoId },
      ref, objectFormat: 'sha1', commit, previous, bundle, ...(policy && { policy }) })
  const r0 = await write(genesis, null, { format: fullBundleFormat, id: genesisBundle })
  const archive = await startRelay(join(scratch, 'archive'))
  const archiveState = join(scratch, 'archive-state')
  await mkdir(archiveState)
  process.env.ANBOT_APDS_ORIGIN = archive.origin
  try {
    await withGitPeers(['ws://127.0.0.1:' + port], async peers => {
      const transport = await peers.transport(repoHash)
      assert.equal((await pullFromPeer(archiveState, undefined, {
        transport, expectedRepo: repoHash
      })).updateId, r0)
    })
  } finally { process.env.ANBOT_APDS_ORIGIN = origin }
  const r1 = await write(checkpoint, r0, { format: fullBundleFormat, id: checkpointBundle })
  const r2 = await write(head, r1, { format: incrementalBundleFormat, id: incrementBundle, baseCommit: checkpoint })

  const read = async (id, name) => {
    const directory = join(scratch, name)
    await mkdir(directory)
    return repositoryAtUpdate(node, repoHash, id, directory)
  }
  // Removing just the old manifest keeps signed history intact. The full
  // checkpoint contains its Git history, so no older payload is needed.
  await rm(join(data, 'andfs-blocks', genesisBundle))
  const recovered = await read(r2, 'recovered')
  assert.equal(recovered.commit, head)
  assert.equal(git(recovered.bare, 'rev-parse', ref), head)
  assert.equal(git(recovered.bare, 'show', ref + ':note'), 'increment')
  git(recovered.bare, 'fsck', '--full')
  const old = await read(r1, 'legacy-checkpoint')
  assert.equal(old.commit, checkpoint)

  // Begin with a cold replica, interrupt the transfer once its checkpoint
  // is durable, then restart APDS and reconnect with the same on-disk stores.
  const replicaData = join(scratch, 'replica')
  let replica = await startRelay(replicaData)
  const replicaState = join(scratch, 'replica-state')
  await mkdir(replicaState)
  const attempted = []
  const selection = () => createFsStore(replicaState).getSelection()
  const pullReplica = async (getBlock = (transport, id) => transport.block(id)) => {
    process.env.ANBOT_APDS_ORIGIN = replica.origin
    try {
      return await withGitPeers(['ws://127.0.0.1:' + port], async peers => {
        const transport = await peers.transport(repoHash)
        return pullFromPeer(replicaState, undefined, { expectedRepo: repoHash, transport: {
          ...transport, async block(id) {
            attempted.push(id)
            return getBlock(transport, id)
          }
        } })
      })
    } finally { process.env.ANBOT_APDS_ORIGIN = origin }
  }
  await assert.rejects(pullReplica((transport, id) => {
    if (id === incrementBundle) throw Error('Fixture withheld increment')
    return transport.block(id)
  }), /withheld increment/)
  assert.equal(await selection(), undefined)
  assert(attempted.includes(checkpointBundle))
  assert(!attempted.includes(genesisBundle))

  await replica.stop()
  replica = await startRelay(replicaData)
  attempted.length = 0
  assert.equal((await pullReplica()).updateId, r2)
  assert(attempted.includes(incrementBundle))
  assert(!attempted.includes(checkpointBundle), 'Restart must reuse the verified checkpoint')
  assert(!attempted.includes(genesisBundle))

  await loadIdentity(replicaState, true)
  const cloneUrl = await startGitGateway(replicaState, replica.origin, repoHash)
  const checkout = join(scratch, 'http-client')
  git(scratch, 'clone', '-q', cloneUrl, checkout)
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), head)
  git(checkout, 'fsck', '--full')

  // A damaged transport payload must not replace a usable warm selection.
  const next = await revise('next increment')
  const nextBundle = await localBundle('next', '^' + head)
  const r3 = await write(next, r2, { format: incrementalBundleFormat, id: nextBundle, baseCommit: head })
  await assert.rejects(pullReplica(async (transport, id) => {
    const bytes = await transport.block(id)
    if (id !== nextBundle) return bytes
    const damaged = new Uint8Array(bytes)
    damaged[damaged.length - 1] ^= 1
    return damaged
  }), /Corrupt AndFS block/)
  assert.equal((await selection()).updateId, r2)
  attempted.length = 0
  assert.equal((await pullReplica()).updateId, r3)
  assert(attempted.includes(nextBundle), 'Corrupt bytes must not be cached')
  assert(!attempted.includes(incrementBundle), 'Warm pull must reuse verified prior increments')

  // Rollback of the write mode is an ordinary forward update, not a ref rewind.
  const rollback = await revise('full write restored')
  const rollbackBundle = await localBundle('rollback')
  const r4 = await write(rollback, r3, { format: fullBundleFormat, id: rollbackBundle })
  assert.equal((await pullReplica()).updateId, r4)
  const fresh = await read(r4, 'full-write-restored')
  assert.equal(git(fresh.bare, 'rev-parse', ref), rollback)
  git(fresh.bare, 'fsck', '--full')

  const invalidBase = await write(head, r1, { format: incrementalBundleFormat, id: incrementBundle, baseCommit: genesis })
  await assert.rejects(read(invalidBase, 'wrong-base'), /signed predecessor/)
  const wrongHeader = await write(head, r1, { format: incrementalBundleFormat, id: checkpointBundle, baseCommit: checkpoint })
  await assert.rejects(read(wrongHeader, 'wrong-header'), /prerequisites/)
  const wrongHead = await write(genesis, r1, { format: incrementalBundleFormat, id: incrementBundle, baseCommit: checkpoint })
  await assert.rejects(read(wrongHead, 'wrong-head'), /Bundle heads/)
  const unauthorized = await write(head, r1, { format: incrementalBundleFormat, id: incrementBundle, baseCommit: checkpoint }, outsider)
  await assert.rejects(read(unauthorized, 'unauthorized'), /not a writer/)
  const replicaVerdict = await new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/andfs/peer')
    const timeout = setTimeout(() => { socket.close(); reject(Error('Relay confirm timed out')) }, 5000)
    socket.onopen = () => socket.send(JSON.stringify({ op: 'confirm', repo: repoHash,
      update: Buffer.from(r2, 'base64').toString('base64url') }))
    socket.onmessage = event => { clearTimeout(timeout); socket.close(); resolve(JSON.parse(event.data)) }
    socket.onerror = () => { clearTimeout(timeout); reject(Error('Relay confirm failed')) }
  })
  assert.equal(replicaVerdict.confirmed, false)
  assert(replicaVerdict.missing.some(reason => reason.startsWith('bundle-format-not-materialized:')))
  await rm(join(data, 'andfs-blocks', incrementBundle))
  await assert.rejects(read(r2, 'missing-increment'), /no verified source for blob/i)
  assert.equal(git(recovered.bare, 'rev-parse', ref), head, 'Failed staging must not change an existing usable repo')
  // A stale delegated writer signs an increment under its old policy after
  // revocation. The warm peer should keep the last good update without fetching it.
  const policy = (epoch, previousPolicy, writers) => writeGitRecord(node, identity, {
    anbot: 1, type: 'git-writers', repo: { format: 'anproto', id: repoId },
    ref, epoch, previousPolicy, base: r4, writers
  })
  const grant = await policy(1, null, [outsider.author])
  const revoke = await policy(2, grant, [])
  const stale = await revise('stale writer')
  const staleBundle = await localBundle('stale', '^' + rollback)
  await write(stale, r4, { format: incrementalBundleFormat, id: staleBundle, baseCommit: rollback }, outsider, grant)
  attempted.length = 0
  assert.equal((await pullReplica()).updateId, r4)
  assert.equal((await selection()).policyId, revoke)
  assert(!attempted.includes(staleBundle), 'Revoked writer must not trigger a payload fetch')

  // With the writer fully offline and the old manifest gone from its store,
  // an independent archive can still materialize the pinned pre-checkpoint ref.
  await writer.stop()
  git(checkout, 'fetch', '-q', 'origin', ref)
  assert.equal(git(checkout, 'rev-parse', 'FETCH_HEAD'), rollback)
  git(checkout, 'fsck', '--full')
  process.env.ANBOT_APDS_ORIGIN = replica.origin
  const offline = await read(r2, 'writer-offline-increment')
  assert.equal(git(offline.bare, 'rev-parse', ref), head)
  assert.equal(git(offline.bare, 'show', ref + ':note'), 'increment')
  git(offline.bare, 'fsck', '--full')
  process.env.ANBOT_APDS_ORIGIN = archive.origin
  const pinned = await read(r0, 'archival-genesis')
  assert.equal(pinned.commit, genesis)
  assert.equal(git(pinned.bare, 'rev-parse', ref), genesis)
  assert.equal(git(pinned.bare, 'show', ref + ':note'), 'genesis')
  git(pinned.bare, 'fsck', '--full')
  // A tiny checkpoint followed by a larger candidate must rotate before
  // the count limit.
  const budgetSource = join(scratch, 'budget-source')
  const budgetState = join(scratch, 'budget-state')
  await mkdir(budgetState)
  const budgetIdentity = await loadIdentity(budgetState, true)
  git(scratch, 'init', '-q', '-b', 'main', '--object-format=sha1', budgetSource)
  git(budgetSource, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'tiny checkpoint')
  const publishBudget = () => publish(budgetState, budgetIdentity, budgetSource, 'main',
    { name: 'byte-budget' })
  const budgetBase = await publishBudget()
  await writeFile(join(budgetSource, 'fixture'), Buffer.from(Array.from({ length: 2048 }, (_, i) => i % 251)))
  git(budgetSource, 'add', 'fixture')
  git(budgetSource, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'candidate larger than checkpoint')
  const rotated = await publishBudget()
  const budgetHead = await readGitRecord(budgetState, budgetIdentity.author, rotated.updateId)
  assert.equal(budgetHead.previous, budgetBase.updateId)
  assert.equal(budgetHead.bundle.format, fullBundleFormat)

  // Git declares an extra prerequisite when a merge joins a side branch forked
  // before the selected tip. The signed base contains it, so stay incremental.
  git(budgetSource, 'branch', 'side', budgetBase.commit)
  await writeFile(join(budgetSource, 'fixture'), randomBytes(chunkSize + 8192))
  git(budgetSource, 'add', 'fixture')
  git(budgetSource, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'large checkpoint')
  const mergeBase = await publishBudget()
  git(budgetSource, 'switch', '-q', 'side')
  git(budgetSource, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'side history')
  git(budgetSource, 'switch', '-q', 'main')
  git(budgetSource, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'merge', '--no-ff', '--no-edit', 'side')
  const mergeCandidate = join(scratch, 'merge-candidate.bundle')
  git(budgetSource, 'bundle', 'create', mergeCandidate, ref, '^' + mergeBase.commit)
  const header = await readFile(mergeCandidate, 'utf8')
  assert.equal(bundlePrerequisites(header).length, 2)
  const mergeUpdate = await publishBudget()
  const mergeHead = await readGitRecord(budgetState, budgetIdentity.author, mergeUpdate.updateId)
  assert.equal(mergeHead.bundle.format, incrementalBundleFormat)
  const mergedDirectory = join(scratch, 'merged')
  await mkdir(mergedDirectory)
  const merged = await repositoryAtUpdate(budgetState, Buffer.from(mergeUpdate.repoId, 'base64').toString('base64url'),
    mergeUpdate.updateId, mergedDirectory)
  assert.equal(merged.commit, mergeUpdate.commit)
  git(merged.bare, 'fsck', '--full')

  // A prerequisite outside the signed base's history must fail closed.
  git(budgetSource, 'switch', '-qc', 'foreign', mergeBase.commit)
  git(budgetSource, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'unpublished')
  const foreign = git(budgetSource, 'rev-parse', 'HEAD')
  git(budgetSource, 'switch', '-q', 'main')
  git(budgetSource, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'merge', '--no-ff', '--no-edit', 'foreign')
  const foreignBundle = join(scratch, 'foreign.bundle')
  git(budgetSource, 'bundle', 'create', foreignBundle, ref, '^' + mergeUpdate.commit, '^' + foreign)
  assert(bundlePrerequisites(await readFile(foreignBundle, 'utf8')).includes(foreign))
  const foreignUpdate = await writeGitRecord(budgetState, budgetIdentity, { anbot: 1, type: 'git-update',
    repo: { format: 'anproto', id: mergeUpdate.repoId }, ref, objectFormat: 'sha1',
    commit: git(budgetSource, 'rev-parse', 'HEAD'), previous: mergeUpdate.updateId,
    bundle: { format: incrementalBundleFormat, id: await storeBundle(budgetState, foreignBundle), baseCommit: mergeUpdate.commit } })
  const foreignDirectory = join(scratch, 'foreign')
  await mkdir(foreignDirectory)
  await assert.rejects(repositoryAtUpdate(budgetState, Buffer.from(mergeUpdate.repoId, 'base64').toString('base64url'),
    foreignUpdate, foreignDirectory), /prerequisites/)
  console.log('Incremental reading: restart, corruption recovery, revoked writer, full-write rollback, HTTP clone/fetch, and offline archive passed')
} finally {
  for (const relay of relays) relay.kill()
  await rm(scratch, { recursive: true, force: true })
}
