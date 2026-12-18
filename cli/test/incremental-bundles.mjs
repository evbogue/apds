import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bundlePayloadPlan, bundlePrerequisites, fullBundleFormat, incrementalBundleFormat, maxBundleIncrements } from '../git-bundles.mjs'
import { createGitRecord } from '../git-records.mjs'
import { gitEnv, repositoryAtUpdate } from '../repository.mjs'
import { withGitPeers } from '../peer-git.mjs'
import { pullFromPeer } from '../sync-loop.mjs'
import { createFsStore, loadIdentity, storeBundle, writeGitRecord } from '../storage.mjs'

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
async function startRelay(folder) {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  const relay = spawn(process.execPath, [new URL('../../serve-node.mjs', import.meta.url).pathname], {
    env: { ...process.env, APDS_DATA_DIR: folder, APDS_HOST: '127.0.0.1', APDS_PORT: String(port),
      APDS_PEER: '', APDS_GIT_REPOS: '' }, stdio: ['ignore', 'ignore', 'inherit']
  })
  relays.push(relay)
  const origin = 'http://127.0.0.1:' + port
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(origin + '/records?after=0', { signal: AbortSignal.timeout(1000) })
      await r.body?.cancel()
      if (r.ok) return { port, origin }
    } catch { /* Wait for the disposable relay. */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('Local relay did not start')
}

async function localBundle(name, ...revisions) {
  const path = join(scratch, name + '.bundle')
  git(source, 'bundle', 'create', path, ref, ...revisions)
  return storeBundle(node, path)
}

try {
  const { port, origin } = await startRelay(data)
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
  const write = (commit, previous, bundle, signer = identity) =>
    writeGitRecord(node, signer, { anbot: 1, type: 'git-update', repo: { format: 'anproto', id: repoId },
      ref, objectFormat: 'sha1', commit, previous, bundle })
  const r0 = await write(genesis, null, { format: fullBundleFormat, id: genesisBundle })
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

  // A separate APDS instance discovers the signed update over WebSocket.
  // Verify failed transfer leaves no selection; retry fetches only missing
  // checkpoint/increment blocks, never the pre-checkpoint manifest.
  const replica = await startRelay(join(scratch, 'replica'))
  const replicaState = join(scratch, 'replica-state')
  await mkdir(replicaState)
  process.env.ANBOT_APDS_ORIGIN = replica.origin
  try {
    await withGitPeers(['ws://127.0.0.1:' + port], async peers => {
      const transport = await peers.transport(repoHash)
      const attempted = []
      let withhold = true
      const observe = { ...transport, async block(id) {
        attempted.push(id)
        if (id === incrementBundle && withhold) throw Error('Fixture withheld increment')
        return transport.block(id)
      } }
      const pull = () => pullFromPeer(replicaState, undefined, { transport: observe, expectedRepo: repoHash })
      await assert.rejects(pull(), /withheld increment/)
      assert.equal(await createFsStore(replicaState).getSelection(), undefined)
      assert(attempted.includes(checkpointBundle))
      assert(!attempted.includes(genesisBundle))
      attempted.length = 0
      withhold = false
      const result = await pull()
      assert.equal(result.updateId, r2)
      assert(attempted.includes(incrementBundle))
      assert(!attempted.includes(checkpointBundle), 'Retry should reuse verified checkpoint blocks')
      assert(!attempted.includes(genesisBundle))
      assert.equal((await createFsStore(replicaState).getSelection()).updateId, r2)
    })
  } finally { process.env.ANBOT_APDS_ORIGIN = origin }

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
  console.log('Incremental reading: checkpoint recovery, legacy reader compatibility, and validation checks passed')
} finally {
  for (const relay of relays) relay.kill()
  await rm(scratch, { recursive: true, force: true })
}
