// Run after merge-proposal.sh stops the writer and verifies independent replicas B and C.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, renameSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [checkout, dir, gateway, repo, b, c] = process.argv.slice(2)
const { chromium } = await import(pathToFileURL(resolve(checkout, 'shared/node_modules/playwright/index.mjs')))
const peer = port => 'http://127.0.0.1:' + port
const view = await (await fetch(gateway + '/api/git/' + repo + '/overview')).json()
const id = view.repository.updateId
const { records: [record] } = await (await fetch(peer(b) + '/records/sync?id=' + encodeURIComponent(id))).json()
const manifestId = record.content.match(/bundle:\s*\n\s*format: andfs-v1\s*\n\s*id: ([\w-]{43})/)[1]
const { chunks } = await (await fetch(peer(b) + '/andfs/blocks/' + manifestId)).json()
assert.ok(chunks.length >= 3)
const block = (port, hash) => join(dir, 'relay-' + port, 'andfs-blocks', hash)
// Leave only the first chunk on B. Withhold the second on C until after the restart.
for (const hash of chunks.slice(1)) unlinkSync(block(b, hash))
unlinkSync(block(c, chunks[0]))
renameSync(block(c, chunks[1]), join(dir, 'withheld'))
const socket = createServer().listen(0, '127.0.0.1')
await once(socket, 'listening')
const port = socket.address().port
await new Promise(done => socket.close(done))
const origin = peer(port)
const app = spawn(process.execPath, ['serve-app-node.js'], { cwd: checkout, env: {
  ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: join(dir, 'resume-app'),
  APDS_ORIGIN: peer(b), WORKSPACE_GIT_UPSTREAM: gateway, APDS_RELAY_URL: peer(b).replace('http:', 'ws:'),
  APDS_ALTERNATE_RELAY_URL: peer(c).replace('http:', 'ws:')
} })
let browser
async function launch() {
  browser = await chromium.launchPersistentContext(join(dir, 'resume-profile'), {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined, serviceWorkers: 'block'
  })
  await browser.route('**/*', route => [origin, peer(b), peer(c)].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort())
  await browser.routeWebSocket('**/*', route => route.close())
  return browser.newPage()
}
try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(origin).then(r => r.ok).catch(() => false)) break
    await new Promise(done => setTimeout(done, 100))
  }
  let page = await launch()
  await page.goto(origin + '/#git/' + repo)
  const open = async hash => {
    await page.getByRole('button', { name: 'Open by hash' }).click()
    await page.getByLabel('Repository or update hash').fill(hash)
    await page.getByRole('button', { name: 'Open', exact: true }).click()
  }
  // Resolve the older signed update as well, even after upstream has advanced.
  const base = JSON.parse(readFileSync(join(dir, 'base')))
  await open(base.updateId)
  await page.getByRole('link', {name: 'Permalink at commit ' + base.commit}).waitFor()
  await open(repo)
  await page.getByRole('link', {name: 'Permalink at commit ' + view.revision.commit}).waitFor()
  await open(id)
  const pinned = origin + '/#git/' + repo + '?rev=update%3A' + Buffer.from(id,'base64').toString('base64url')
  await page.waitForURL(pinned)
  await page.getByRole('button', {name:'Download bundle'}).click()
  await page.getByText(/Chunk 2 of .* unavailable/).waitFor()
  const cached = await page.evaluate(async hash => Boolean(await (await caches.open('anproto-bundle-chunks')).match('/blocks/' + hash)), chunks[0])
  assert.ok(cached)
  await browser.close()
  browser = null
  unlinkSync(block(b, chunks[0]))
  renameSync(join(dir, 'withheld'), block(c, chunks[1]))
  page = await launch()
  await page.goto(pinned)
  const fromC = new Set()
  page.on('response', response => {
    if (response.ok() && response.url().startsWith(peer(c) + '/andfs/blocks/')) fromC.add(response.url().split('/').pop())
  })
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name:'Download bundle' }).click()
  const bundle = join(dir, 'resumed.bundle')
  await (await download).saveAs(bundle)
  assert.ok(chunks.slice(1).every(hash => fromC.has(hash)))
  const clone = join(dir,'resumed-checkout')
  execFileSync('git',['clone','-q','--branch','main',bundle,clone])
  assert.equal(execFileSync('git',['-C',clone,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),view.revision.commit)
  assert.deepEqual(readFileSync(join(clone,'payload.bin')),readFileSync(join(dir,'fork-source/payload.bin')))
  execFileSync('git',['-C',clone,'fsck','--full'])
  console.log('PASS: repo and update lookup; browser process restart, split-peer download, offline writer and verified clone')
} finally {
  await browser?.close()
  if (app.exitCode === null) { app.kill(); await once(app,'exit') }
}
