// Offline baseline for the P1 incremental Git work order. No production peers.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createCipheriv, createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { fullBundleFormat, incrementalBundleFormat, maxBundleIncrements } from '../git-bundles.mjs'
import { withGitPeers } from '../peer-git.mjs'
import { pullFromPeer } from '../sync-loop.mjs'
import { createFsStore, readGitRecord, readRecordAuthor } from '../storage.mjs'

const run = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const input = process.argv[2]
if (!input) throw Error('Usage: node cli/test/git-publication-benchmark.mjs /path/to/ssbc [results.json] [--incremental]')
const incremental = process.argv[4] === '--incremental'
if (process.argv[4] && !incremental) throw Error('Unknown benchmark mode')
const lastStep = incremental ? maxBundleIncrements + 2 : 10
const ssbc = resolve(input)
const version = path => execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const versions = { apds: version(root), ssbc: version(ssbc), git: execFileSync('git', ['--version'], { encoding: 'utf8' }).trim(), node: process.version }
const seed = 'anproto-git-p1-fixture-v1'
const ref = 'refs/heads/main'
const scratch = await mkdtemp(join(tmpdir(), 'apds-git-benchmark-'))
const cleanups = []
const commands = []
const rows = []
const home = join(scratch, 'home')
await mkdir(home)
const env = {
  PATH: process.env.PATH,
  HOME: home,
  TMPDIR: scratch,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'P1 Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'P1 Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  TZ: 'UTC', LC_ALL: 'C', ssb_appname: 'test',
}
const redact = value => value.replaceAll(scratch, '$SCRATCH').replaceAll(root, '$APDS').replaceAll(ssbc, '$SSBC')
function log(bin, args) { commands.push([bin, ...args].map(redact)) }
async function cmd(bin, args, extra = {}) {
  log(bin, args)
  return (await run(bin, args, { env: { ...env, ...extra }, timeout: 180000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim()
}
const git = (path, ...args) => cmd('git', ['-C', path, ...args])
async function listen(server) {
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
  cleanups.push(() => server.close())
  return server.address().port
}
async function freePort() {
  const s = net.createServer()
  const p = await listen(s)
  await new Promise(resolve => s.close(resolve))
  return p
}
function spawnService(args, extra = {}) {
  log('node', args)
  const child = spawn(process.execPath, args, { env: { ...env, ...extra }, stdio: ['ignore', 'ignore', 'pipe'] })
  let errors = ''
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-8000) })
  cleanups.push(() => child.kill())
  return { child, errors: () => errors }
}
async function ready(url, service) {
  for (let i = 0; i < 100; i++) {
    if (service.child.exitCode !== null) throw Error('Service exited: ' + service.errors())
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) })
      if (res.status < 500) { await res.body?.cancel(); return }
    } catch { /* Await the disposable service. */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('Service did not start: ' + service.errors())
}
async function tcpCounter(target) {
  let sent = 0, received = 0
  const sockets = new Set()
  const server = net.createServer(client => {
    const upstream = net.connect(target, '127.0.0.1')
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    }
    client.on('data', chunk => { sent += chunk.length })
    upstream.on('data', chunk => { received += chunk.length })
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.pipe(upstream).pipe(client)
  })
  const port = await listen(server)
  cleanups.push(() => sockets.forEach(socket => socket.destroy()))
  return { port, take() { const result = { sent, received }; sent = received = 0; return result } }
}
const sum = values => values.reduce((n, value) => n + value, 0)
const snapshot = async folder => new Map(await Promise.all((await readdir(folder).catch(e => {
  if (e.code === 'ENOENT') return []
  throw e
})).map(async name => [name, (await stat(join(folder, name))).size])))
const added = (before, after) => sum([...after].filter(([id]) => !before.has(id)).map(([, bytes]) => bytes))
const statusURL = port => 'http://127.0.0.1:' + port
async function relay(name) {
  const port = await freePort(), folder = join(scratch, name)
  const service = spawnService([join(root, 'serve-node.mjs')], {
    APDS_DATA_DIR: folder, APDS_HOST: '127.0.0.1', APDS_PORT: String(port),
  })
  const origin = statusURL(port)
  await ready(origin + '/records?after=0', service)
  return { port, origin, folder, async stop() {
    const exited = once(service.child, 'exit')
    service.child.kill()
    await exited
  } }
}

function receivePack(body) {
  let offset = 0
  while (offset + 4 <= body.length) {
    const length = Number.parseInt(body.toString('ascii', offset, offset + 4), 16)
    offset += length || 4
    if (length === 0) break
    assert(length >= 4 && offset <= body.length, 'Bad receive-pack framing')
  }
  const pack = body.subarray(offset)
  if (!pack.length) return null
  assert.equal(pack.toString('ascii', 0, 4), 'PACK')
  return pack
}
async function gitSSB() {
  const base = await freePort(), ws = await freePort(), decent = await freePort()
  const state = join(scratch, 'ssb')
  const flags = ['--path', state, '--host=127.0.0.1', '--port=' + base]
  const bin = join(ssbc, 'bin.js')
  const service = spawnService([bin, 'start', ...flags, '--ws.port=' + ws,
    '--decent.host=127.0.0.1', '--decent.port=' + decent, '--ssbski.port=0', '--ssbpro.port=0', '--decent2.port=0'])
  await ready(statusURL(decent), service)
  const remote = new URL(JSON.parse(await cmd(process.execPath, [bin, 'git.create', '{"name":"p1-fixture"}', '--', ...flags])))
  assert.equal(remote.hostname, '127.0.0.1')
  const packs = []
  const proxy = http.createServer(async (incoming, outgoing) => {
    try {
      const capture = incoming.method === 'POST' && incoming.url.endsWith('/git-receive-pack')
      let body
      if (capture) {
        const chunks = []
        for await (const chunk of incoming) chunks.push(chunk)
        body = Buffer.concat(chunks)
        const pack = receivePack(body)
        if (pack) packs.push(pack)
      }
      const headers = { ...incoming.headers, host: remote.host }
      if (body) {
        delete headers['transfer-encoding']
        headers['content-length'] = body.length
      }
      const target = http.request({ host: remote.hostname, port: remote.port, method: incoming.method, path: incoming.url, headers }, response => {
        outgoing.writeHead(response.statusCode, response.headers)
        response.pipe(outgoing)
      })
      target.on('error', error => { console.error('Git-SSB relay request:', error.message, service.errors()); outgoing.destroy(error) })
      if (body) target.end(body)
      else incoming.pipe(target)
    } catch (error) { console.error('Git-SSB benchmark proxy:', error.message); outgoing.destroy(error) }
  })
  const wire = await tcpCounter(await listen(proxy))
  const measured = new URL(remote)
  measured.port = String(wire.port)
  return { remote: measured.href, packs, wire }
}

try {
  const source = join(scratch, 'source')
  await cmd('git', ['init', '-q', '-b', 'main', '--object-format=sha1', source])
  const fixture = createCipheriv('aes-256-ctr', createHash('sha256').update(seed).digest(), Buffer.alloc(16))
    .update(Buffer.alloc(32 * 1024 * 1024))
  const fixtureSha256 = createHash('sha256').update(fixture).digest('hex')
  await writeFile(join(source, 'opaque.bin'), fixture)
  const writer = await relay('apds-writer'), peer = await relay('apds-replica')
  const peerWire = await tcpCounter(incremental ? writer.port : peer.port)
  const replicaState = join(scratch, 'replica-state')
  if (incremental) await mkdir(replicaState)
  const storedBundles = new Map()
  const ssb = await gitSSB()
  const data = join(scratch, 'identity')
  // Storage helpers use the parent process origin; subprocesses get the
  // explicitly isolated environment above, never the user's normal state.
  process.env.ANBOT_APDS_ORIGIN = writer.origin
  const store = createFsStore(data)
  const cli = join(root, 'cli', 'apds.mjs')
  let previous, ids, ssbInitialClone, apdsInitialClone
  for (let step = 0; step <= lastStep; step++) {
    await writeFile(join(source, 'note.txt'), 'revision ' + step + '\n')
    await git(source, 'add', 'opaque.bin', 'note.txt')
    const date = '2020-01-01T00:00:' + String(step).padStart(2, '0') + 'Z'
    await cmd('git', ['-C', source, 'commit', '-q', '-m', 'fixture ' + step], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
    const commit = await git(source, 'rev-parse', 'HEAD')
    const peerBlocks = join(peer.folder, 'andfs-blocks')
    const before = await snapshot(peerBlocks)
    const beforePacks = ssb.packs.length
    const peerUrl = 'ws://127.0.0.1:' + peerWire.port
    const published = JSON.parse(await cmd(process.execPath, [cli, 'publish', '--data', data,
      '--source', source, '--branch', 'main', '--name', 'p1-fixture',
      ...(incremental ? ['--incremental'] : ['--peer', peerUrl])], { ANBOT_APDS_ORIGIN: writer.origin }))
    let verifiedPullMs
    if (incremental) {
      const expectedRepo = Buffer.from(published.repoId, 'base64').toString('base64url')
      const started = performance.now()
      process.env.ANBOT_APDS_ORIGIN = peer.origin
      try {
        const selected = await withGitPeers([peerUrl], async peers =>
          pullFromPeer(replicaState, undefined, { expectedRepo, transport: await peers.transport(expectedRepo) }))
        assert.equal(selected.updateId, published.updateId)
      } finally {
        process.env.ANBOT_APDS_ORIGIN = writer.origin
      }
      verifiedPullMs = Math.round(performance.now() - started)
    } else {
      assert(published.peers?.[0]?.confirmed, 'APDS replica did not confirm: ' + JSON.stringify(published.peers))
    }
    assert.equal(published.commit, commit)
    const apdsWire = peerWire.take()
    ids = published
    const author = await readRecordAuthor(data, published.updateId)
    const update = await readGitRecord(data, author, published.updateId)
    const manifestBytes = await store.getBlock(update.bundle.id, 1024 * 1024)
    const manifest = JSON.parse(new TextDecoder().decode(manifestBytes))
    const checkpoint = step === maxBundleIncrements + 1
    if (incremental) {
      assert.equal(update.bundle.format, step && !checkpoint ? incrementalBundleFormat : fullBundleFormat)
      if (step && !checkpoint) assert.equal(update.bundle.baseCommit, previous)
      storedBundles.set(step, [update.bundle.id, ...manifest.chunks])
    }
    const firstChunk = await store.getBlock(manifest.chunks[0], 1024 * 1024)
    const marker = Buffer.from(firstChunk).indexOf(Buffer.from('\n\nPACK'))
    assert(marker >= 0, 'Missing Git bundle header terminator')
    const headerBytes = marker + 2
    const newRecords = [published.updateId, ...(!step ? [published.repoId] : [])]
    const signedRecordBytes = sum(await Promise.all(newRecords.map(async id => (await store.getRecord(id)).length)))
    await git(source, '-c', 'http.postBuffer=67108864', 'push', '--no-thin', ssb.remote, ref + ':' + ref)
    const ssbWire = ssb.wire.take()
    assert.equal(ssb.packs.length, beforePacks + 1)
    const pack = ssb.packs.pop()
    const packFile = join(scratch, 'received.pack'), indexFile = join(scratch, 'received.idx')
    await rm(indexFile, { force: true })
    await writeFile(packFile, pack)
    await cmd('git', ['index-pack', '-o', indexFile, packFile])
    const ssbIndexBytes = (await stat(indexFile)).size
    await rm(packFile)
    let candidate
    if (previous) {
      const file = join(scratch, 'candidate.bundle')
      await git(source, 'bundle', 'create', file, ref, '^' + previous)
      const bytes = await readFile(file)
      const end = bytes.indexOf(Buffer.from('\n\nPACK'))
      assert(end >= 0)
      candidate = { bundleBytes: bytes.length, gitPayloadBytes: bytes.length - end - 2 }
      await rm(file)
    }
    previous = commit
    const row = { phase: incremental && checkpoint ? 'checkpoint' : step ? 'warm' : 'initial', step, commit,
      apds: { gitPayloadBytes: manifest.size - headerBytes, bundleBytes: manifest.size, manifestBytes: manifestBytes.length,
        format: update.bundle.format, ...(incremental && { verifiedPullMs }),
        indexBytesOnWire: 0, signedRecordBytes, replicaNewBlockBytes: added(before, await snapshot(peerBlocks)), wire: apdsWire },
      gitSSB: { gitPayloadBytes: pack.length, storedIndexBytes: ssbIndexBytes, pushWire: ssbWire },
      ...(candidate && { localIncrementalCandidate: candidate }) }
    rows.push(row)
    console.error(JSON.stringify(row))
    if (!step) {
      const apdsClone = join(scratch, 'apds-initial')
      const repo = Buffer.from(published.repoId, 'base64').toString('base64url')
      const cloneWire = incremental ? await tcpCounter(peer.port) : peerWire
      await cmd(process.execPath, [cli, 'clone', repo, apdsClone, '--data', join(scratch, 'initial-reader'), '--peer', 'ws://127.0.0.1:' + cloneWire.port],
        { ANBOT_APDS_ORIGIN: statusURL(cloneWire.port) })
      apdsInitialClone = cloneWire.take()
      assert.equal(await git(apdsClone, 'rev-parse', 'HEAD'), commit)
      const ssbClone = join(scratch, 'ssb-initial')
      await cmd('git', ['clone', '--branch', 'main', ssb.remote, ssbClone])
      ssbInitialClone = ssb.wire.take()
      assert.equal(await git(ssbClone, 'rev-parse', 'HEAD'), commit)
    }
  }
  let removedOldBlocks
  if (incremental) {
    await writer.stop()
    const required = new Set([...storedBundles.get(lastStep - 1), ...storedBundles.get(lastStep)])
    const obsolete = new Set([...storedBundles].filter(([step]) => step < lastStep - 1)
      .flatMap(([, hashes]) => hashes).filter(hash => !required.has(hash)))
    assert(obsolete.size > 0)
    await Promise.all([...obsolete].map(hash => rm(join(peer.folder, 'andfs-blocks', hash))))
    removedOldBlocks = obsolete.size
  }
  const finalRepo = Buffer.from(ids.repoId, 'base64').toString('base64url')
  const apdsFinal = join(scratch, 'apds-final'), ssbFinal = join(scratch, 'ssb-final')
  const coldTarget = incremental ? await relay('apds-cold-reader') : peer
  const coldWire = await tcpCounter(peer.port)
  await cmd(process.execPath, [cli, 'clone', finalRepo, apdsFinal, '--data', join(scratch, 'final-reader'), '--peer', 'ws://127.0.0.1:' + coldWire.port],
    { ANBOT_APDS_ORIGIN: coldTarget.origin })
  const finalCloneWire = coldWire.take()
  await cmd('git', ['clone', '--branch', 'main', ssb.remote, ssbFinal])
  for (const clone of [apdsFinal, ssbFinal]) {
    assert.equal(await git(clone, 'rev-parse', 'HEAD'), previous)
    assert.equal(createHash('sha256').update(await readFile(join(clone, 'opaque.bin'))).digest('hex'), fixtureSha256)
    await git(clone, 'fsck', '--full')
  }
  const totals = rows.slice(1, 11)
  const report = { seed, fixtureSha256, fixtureBytes: fixture.length, versions, commands, rows,
    initialCloneWire: { apds: apdsInitialClone, gitSSB: ssbInitialClone },
    ...(incremental && { checkpoint: rows[lastStep - 1], offlineColdClone: { removedOldBlocks, wire: finalCloneWire, commit: previous } }),
    warmGitBytes: { apds: sum(totals.map(r => r.apds.gitPayloadBytes)), gitSSB: sum(totals.map(r => r.gitSSB.gitPayloadBytes)),
      localIncrementalCandidate: sum(totals.map(r => r.localIncrementalCandidate.gitPayloadBytes)) },
    notes: ['Wire counters count loopback TCP payload in each direction, including protocol overhead, excluding IP/TCP headers.',
      incremental
        ? 'APDS peer counters measure a replica pulling from the writer and selecting only after Git materialization. The checkpoint and final clone are reported separately.'
        : 'APDS publishing measures transfer to a distinct confirmed replica.',
      'Git-SSB publishing measures push to the receiving sbot; SSB-to-SSB replication is not measured.',
      'The candidate is a local Git bundle measurement only. It does not implement incremental APDS transfer, checkpoint, or retry behavior.'] }
  const result = JSON.stringify(report, null, 2) + '\n'
  if (process.argv[3]) await writeFile(resolve(process.argv[3]), result, { flag: 'wx' })
  process.stdout.write(result)
} finally {
  for (const cleanup of cleanups.reverse()) cleanup()
  await rm(scratch, { recursive: true, force: true })
}
