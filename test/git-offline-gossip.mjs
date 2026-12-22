import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { yaml } from '../lib/yaml.js'

const exec = promisify(execFile)
test('offline publication resumes on ordinary gossip through a cold backlog and a missing chunk', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apds-offline-gossip-'))
  const children = new Set()
  t.after(async () => {
    await Promise.all([...children].map(stop => stop()))
    await rm(dir, { recursive: true, force: true })
  })
  const listener = createServer()
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  async function start(name, env) {
    const child = spawn(process.execPath, ['serve-node.mjs'], { env: {
      ...process.env, APDS_DATA_DIR: join(dir, name), APDS_HOST: '127.0.0.1', APDS_PORT: '0',
      APDS_BLOCK_ORIGINS: '', APDS_PEER: '', APDS_GIT_REPOS: '', APDS_SERVE_GIT_CLONES: '', ...env
    }, stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = new Promise(resolve => child.once('close', resolve))
    const stop = async () => { child.kill(); await exited; children.delete(stop) }
    children.add(stop)
    for await (const line of createInterface({ input: child.stdout })) {
      const address = /^APDS Node listening on (.+)$/.exec(line)?.[1]
      if (address) return { origin: 'http://' + address, stop }
    }
    throw Error('Relay failed to start')
  }
  const source = () => start('writer', { APDS_PEER: 'ws://127.0.0.1:' + port })
  const writer = await source()
  const work = join(dir, 'work')
  const git = (...args) => exec('git', ['-C', work, ...args])
  await mkdir(work)
  await git('init', '-q', '-b', 'main')
  const data = randomBytes(4900000)
  await writeFile(join(work, 'sample'), data)
  await git('add', 'sample')
  await git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'offline')
  const { stdout } = await exec(process.execPath, ['cli/apds.mjs', 'publish', '--source', work,
    '--branch', 'main', '--data', join(dir, 'state')], { env: { ...process.env, ANBOT_APDS_ORIGIN: writer.origin } })
  const { repoId, updateId, commit } = JSON.parse(stdout)
  const repo = Buffer.from(repoId, 'base64').toString('base64url')
  const signed = (await (await fetch(writer.origin + '/records/sync?id=' + encodeURIComponent(updateId))).json()).records[0]
  const update = await yaml.parse(signed.content)
  const sourceBlock = hash => join(dir, 'writer', 'andfs-blocks', hash)
  const targetBlock = hash => join(dir, 'reader', 'andfs-blocks', hash)
  const { chunks } = JSON.parse(await readFile(sourceBlock(update.bundle.id)))
  assert.ok(chunks.length >= 18)
  await writer.stop()
  const gap = chunks[1]
  await rename(sourceBlock(gap), join(dir, 'held'))
  const jobs = join(dir, 'reader', 'git-transfers')
  await mkdir(jobs, { recursive: true })
  for (let i = 0; i < 76; i++) {
    await writeFile(join(jobs, randomBytes(32).toString('base64url')),
      JSON.stringify({ repo, manifests: [randomBytes(32).toString('base64url')] }))
  }
  const reader = await start('reader', { APDS_PORT: String(port), APDS_GIT_REPOS: repo, APDS_SERVE_GIT_CLONES: '1' })
  const restarted = await source()
  async function waitFor(check, message) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return
      await sleep(200)
    }
    assert.fail(message)
  }
  await waitFor(() => readFile(targetBlock(chunks.at(-1))).catch(() => false), 'later chunk stalled')
  await assert.rejects(readFile(targetBlock(gap)), { code: 'ENOENT' })
  await rename(join(dir, 'held'), sourceBlock(gap))
  const page = reader.origin + '/api/git/' + repo + '/commit?rev=' + commit
  await waitFor(async () => (await fetch(page)).ok, 'did not resume after the gap closed')
  await restarted.stop()
  for (const hash of [update.bundle.id, ...chunks]) {
    assert.deepEqual(await readFile(targetBlock(hash)), await readFile(sourceBlock(hash)))
  }
  const copy = join(dir, 'copy')
  await exec('git', ['clone', '-q', reader.origin + '/git/' + repo + '.git', copy])
  assert.deepEqual(await readFile(join(copy, 'sample')), data)
  await exec('git', ['-C', copy, 'fsck', '--full'])
})
