import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { WebSocket, WebSocketServer } from 'ws'
import { fullBundleFormat, incrementalBundleFormat, maxBundleIncrements } from '../git-bundles.mjs'
import { verifyGitRecord } from '../git-records.mjs'
import { recordAuthor, recordPath } from '../core.mjs'
import { loadIdentity } from '../storage.mjs'

const appCheckout = process.argv[2] && resolve(process.argv[2])
const exportOnly = process.argv[3] === '--export-only'
if (exportOnly && !appCheckout) throw Error('Browser export requires a built ANProto App checkout')
const root = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(root, 'cli/apds.mjs')
const run = promisify(execFile)
const fixture = await mkdtemp(join(tmpdir(), 'apds-peer-checkpoint-'))
const home = join(fixture, 'home')
await mkdir(home)
const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Peer Test', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Peer Test', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const services = []
const git = (...args) => execFileSync('git', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const origin = port => 'http://127.0.0.1:' + port
const ws = port => 'ws://127.0.0.1:' + port
async function freePort() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(done => socket.close(done))
  return port
}
async function service(args, endpoint, settings, cwd = root) {
  const child = spawn(process.execPath, args, { cwd, env: { ...env, ...settings }, stdio: ['ignore', 'ignore', 'pipe'] })
  services.push(child)
  let errors = ''
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000) })
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break
    const ready = await fetch(endpoint).then(async response => {
      await response.body?.cancel()
      return response.ok
    }).catch(() => false)
    if (ready) return child
    await new Promise(done => setTimeout(done, 100))
  }
  throw Error('Fixture service did not start: ' + errors)
}
async function relay(name) {
  const dir = join(fixture, name)
  const port = await freePort()
  const child = await service([join(root, 'serve-node.mjs')], origin(port) + '/records/sync', {
    APDS_DATA_DIR: dir, APDS_PORT: String(port), APDS_HOST: '127.0.0.1'
  })
  return { dir, port, child }
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const done = once(child, 'exit')
  child.kill()
  await done
}
async function readRecord(port, id) {
  const response = await fetch(origin(port) + '/records/sync?id=' + encodeURIComponent(id))
  assert.equal(response.status, 200)
  const { records: [record] } = await response.json()
  assert.equal(record?.id, id)
  return JSON.stringify(record)
}

async function exercise() {
  const writer = await relay('writer-relay')
  const replica = await relay('replica-relay')
  const source = join(fixture, 'source')
  const state = join(fixture, 'writer-state')
  const gate = await freePort()
  const readerState = join(fixture, 'reader-state')
  await mkdir(readerState)
  await loadIdentity(readerState, true)
  git('init', '-q', '-b', 'main', source)
  const binary = randomBytes(128 * 1024)
  await writeFile(join(source, 'fixture.bin'), binary)
  const invoke = args => run(process.execPath, [cli, 'publish', '--data', state, ...args], {
    env: { ...env, ANBOT_APDS_ORIGIN: origin(writer.port) }, timeout: 120000
  }).then(({ stdout }) => JSON.parse(stdout))
  const publish = (peer, incremental = true) => invoke([
    '--source', source, '--branch', 'main', '--name', 'peer-checkpoint', '--peer', peer,
    ...(incremental ? [] : ['--full'])
  ])
  const revise = async step => {
    await writeFile(join(source, 'README.md'), 'revision ' + step + '\n')
    git('-C', source, 'add', '.')
    git('-C', source, 'commit', '-qm', 'fixture ' + step)
    return git('-C', source, 'rev-parse', 'HEAD')
  }
  const assertReceipt = (receipt, commit) => {
    assert.equal(receipt.peers[0].confirmed, true)
    assert.equal(receipt.peers[0].ref, 'refs/heads/main')
    assert.equal(receipt.peers[0].commit, commit)
  }
  const stored = async receipt => {
    const record = JSON.parse(await readRecord(replica.port, receipt.updateId))
    const { body } = await verifyGitRecord(record, recordAuthor(record))
    const response = await fetch(origin(replica.port) + '/andfs/blocks/' + body.bundle.id)
    assert.equal(response.status, 200)
    return { ...body.bundle, chunks: (await response.json()).chunks }
  }
  const bundles = []
  let current
  for (let step = 0; step <= (exportOnly ? 1 : maxBundleIncrements); step++) {
    const commit = await revise(step)
    current = await publish(ws(replica.port))
    assertReceipt(current, commit)
    const bundle = await stored(current)
    assert.equal(bundle.format, step === 0 ? fullBundleFormat : incrementalBundleFormat)
    bundles.push(bundle)
  }
  await writeFile(join(readerState, 'selected.json'), await readFile(join(state, 'selected.json')))
  await service([cli, 'serve', '--headless', '--data', readerState, '--port', String(gate)],
    origin(gate) + '/sync/status', { ANBOT_APDS_ORIGIN: origin(replica.port) })
  const repo = recordPath(current.repoId)
  const gitUrl = origin(gate) + '/git/' + repo + '.git'
  const served = () => git('ls-remote', gitUrl, 'refs/heads/main').split(/\s+/)[0]
  assert.equal(served(), current.commit)

  if (exportOnly) {
    await stop(writer.child)
    await browserExports(replica, gate, repo, binary, [['incremental', current, current.commit]])
    return
  }

  const checkpointCommit = await revise(maxBundleIncrements + 1)
  const proxy = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  let requests = 0
  try {
    await once(proxy, 'listening')
    proxy.on('connection', downstream => {
      const upstream = new WebSocket(ws(replica.port) + '/andfs/peer')
      const terminate = () => { downstream.terminate(); upstream.terminate() }
      downstream.on('error', terminate)
      upstream.on('error', terminate)
      downstream.on('close', () => upstream.terminate())
      upstream.on('close', () => downstream.terminate())
      downstream.on('message', (data, binary) => {
        const send = () => upstream.send(data, { binary })
        if (upstream.readyState === WebSocket.CONNECTING) upstream.once('open', send)
        else if (upstream.readyState === WebSocket.OPEN) send()
      })
      upstream.on('message', (data, binary) => {
        if (binary && data.subarray(0, 6).toString() === 'AFS1RQ' && ++requests === 2) terminate()
        else if (downstream.readyState === WebSocket.OPEN) downstream.send(data, { binary })
      })
    })
    await assert.rejects(publish(ws(proxy.address().port)), /No peer confirmed replication/)
    assert.equal(requests, 2)
  } finally {
    await new Promise(done => proxy.close(done))
  }
  const { updateId } = JSON.parse(await readFile(join(state, 'selected.json'), 'utf8'))
  const signedBytes = await readRecord(writer.port, updateId)
  assert.equal(await readRecord(replica.port, updateId), signedBytes)
  assert.equal(served(), current.commit)
  const retry = await invoke(['--retry-update=' + recordPath(updateId), '--peer', ws(replica.port)])
  assert.equal(retry.updateId, updateId)
  assertReceipt(retry, checkpointCommit)
  assert.equal(await readRecord(replica.port, updateId), signedBytes)
  assert.equal(served(), checkpointCommit)
  const checkpoint = await stored(retry)
  assert.equal(checkpoint.format, fullBundleFormat)

  const incrementCommit = await revise(maxBundleIncrements + 2)
  const increment = await publish(ws(replica.port))
  assertReceipt(increment, incrementCommit)
  const newBundle = await stored(increment)
  assert.equal(newBundle.format, incrementalBundleFormat)
  const keep = new Set([checkpoint.id, newBundle.id, ...checkpoint.chunks, ...newBundle.chunks])
  const discard = new Set(bundles.flatMap(({ id, chunks }) => [id, ...chunks]).filter(id => !keep.has(id)))
  assert.ok(discard.size)
  await Promise.all([...discard].map(hash => rm(join(replica.dir, 'andfs-blocks', hash))))
  const cold = await relay('cold-relay')
  const clone = join(fixture, 'cold-checkout')
  await run(process.execPath, [cli, 'clone', repo, clone, '--data', join(fixture, 'cold-state'),
    '--peer', ws(replica.port)], { env: { ...env, ANBOT_APDS_ORIGIN: origin(cold.port) } })
  assert.equal(git('-C', clone, 'rev-parse', 'HEAD'), incrementCommit)
  assert.deepEqual(await readFile(join(clone, 'fixture.bin')), binary)
  git('-C', clone, 'fsck', '--full')

  const rollbackCommit = await revise(maxBundleIncrements + 3)
  const rollback = await publish(ws(replica.port), false)
  assertReceipt(rollback, rollbackCommit)
  assert.equal((await stored(rollback)).format, fullBundleFormat)
  await stop(writer.child)
  assert.equal(served(), rollbackCommit)
  console.log('PASS: exact peer ref, interrupted checkpoint, same-record retry, pruned cold recovery, and full-write rollback')

  await browserExports(replica, gate, repo, binary, [
    ['incremental', increment, incrementCommit],
    ['rollback', rollback, rollbackCommit]
  ])
}

async function browserExports(replica, gate, repo, binary, revisions) {
  if (appCheckout) {
    const { chromium } = await import(pathToFileURL(join(appCheckout, 'shared/node_modules/playwright/index.mjs')))
    const appPort = await freePort()
    const app = origin(appPort)
    await service(['serve-app-node.js'], app, { PORT: String(appPort), HOST: '127.0.0.1',
      DATA_DIR: join(fixture, 'app'), APDS_ORIGIN: origin(replica.port), WORKSPACE_GIT_UPSTREAM: origin(gate),
      APDS_RELAY_URL: ws(replica.port) }, appCheckout)
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined })
    try {
      const page = await browser.newPage({ serviceWorkers: 'block' })
      await page.route('**/*', route => [app, origin(replica.port)].includes(new URL(route.request().url()).origin)
        ? route.continue() : route.abort())
      await page.routeWebSocket('**/*', route => route.close())
      for (const [kind, revision, commit] of revisions) {
        const pin = 'update:' + recordPath(revision.updateId)
        await page.goto(app + '/#git/' + repo + '?' + new URLSearchParams({ rev: pin }))
        await page.getByRole('link', { name: 'Permalink at commit ' + commit }).waitFor()
        await page.getByText('Repository actions', { exact: true }).click()
        const download = page.waitForEvent('download')
        await page.getByRole('button', { name: 'Download bundle' }).click()
        const file = join(fixture, kind + '.bundle')
        await (await download).saveAs(file)
        const exported = join(fixture, kind + '-browser-checkout')
        const branch = kind === 'rollback' ? ['--branch', 'main'] : []
        git('clone', '-q', ...branch, file, exported)
        assert.equal(git('-C', exported, 'rev-parse', 'HEAD'), commit)
        assert.deepEqual(await readFile(join(exported, 'fixture.bin')), binary)
        git('-C', exported, 'fsck', '--full')
        console.log('PASS: Chromium exported and cloned the exact ' + kind + ' revision with the writer offline')
      }
    } finally {
      await browser.close()
    }
  }
}

try {
  await exercise()
} finally {
  await Promise.all(services.map(stop))
  await rm(fixture, { recursive: true, force: true })
}
