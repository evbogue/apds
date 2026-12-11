// Optional cross-repository integration driver for merge-proposal.sh.
// Use a built ANProto App checkout with shared Playwright dependencies.
// All identities and data below are disposable fixtures created by the shell test.
import assert from 'node:assert/strict'
import { createPrivateKey } from 'node:crypto'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [checkout, dir, gateway, repo, proposal, relay] = process.argv.slice(2)
const appRoot = resolve(checkout)
const { chromium } = await import(pathToFileURL(join(appRoot, 'shared/node_modules/playwright/index.mjs')))
const { d, x } = createPrivateKey(readFileSync(join(dir, 'fork-owner/identity.pem'))).export({ format: 'jwk' })
const publicBytes = Buffer.from(x, 'base64url')
const writer = publicBytes.toString('base64')
const keypair = writer + Buffer.concat([Buffer.from(d, 'base64url'), publicBytes]).toString('base64')
const base = JSON.parse(readFileSync(join(dir, 'base')))
const fork = JSON.parse(readFileSync(join(dir, 'fork-head')))
const endpoint = '/api/git/' + repo + '/accept-proposal'
const socket = createServer().listen(0, '127.0.0.1')
await once(socket, 'listening')
const port = socket.address().port
await new Promise(done => socket.close(done))
const origin = 'http://127.0.0.1:' + port
const app = spawn(process.execPath, ['serve-app-node.js'], { cwd: appRoot, env: {
  ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: join(dir, 'app'),
  APDS_ORIGIN: relay, FEED_ROWS_UPSTREAM: relay, ANPROTO_RECORD_SYNC: '0',
  WORKSPACE_GIT_UPSTREAM: gateway, APDS_RELAY_URL: relay.replace('http:', 'ws:'),
  APDS_ALTERNATE_RELAY_URL: '',
} })
let browser
try {
  await new Promise((ready, fail) => {
    let logs = ''
    const timer = setTimeout(() => fail(Error('App startup timed out: ' + logs)), 15000)
    app.stderr.on('data', data => { logs += data })
    app.stdout.on('data', data => {
      logs += data
      if (logs.includes('ANProto App listening on 127.0.0.1:' + port)) {
        clearTimeout(timer); ready()
      }
    })
    app.once('exit', code => { clearTimeout(timer); fail(Error('App exited: ' + code + ' ' + logs)) })
  })
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined })
  const context = await browser.newContext({ viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true, colorScheme: 'dark', serviceWorkers: 'block' })
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  // Only the browser's APDS identity store is stubbed; all Git requests reach the actual gateway.
  await context.route('https://esm.sh/gh/evbogue/apds@4934fac/apds.js', route => route.fulfill({
    contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' },
    body: `const key = ${JSON.stringify(keypair)}; const store = new Map();
      export const apds = { start: async () => {}, pubkey: async () => key.slice(0,44), keypair: async () => key,
        query: async () => [], get: async key => store.get(key), put: async (k,v) => store.set(k,v),
        getOpenedLog: async () => [], getHashLog: async () => [], getLatest: async () => null };`
  }))
  await context.routeWebSocket('**/*', route => route.close())
  const submissions = []
  const receipts = []
  await context.route(origin + endpoint, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    submissions.push(JSON.parse(route.request().postData()))
    const response = await route.fetch()
    assert.equal(response.status(), 201, await response.text())
    receipts.push(await response.json())
    if (submissions.length === 1) return route.abort() // publication succeeds; browser loses receipt
    return route.fulfill({ response })
  })
  const page = await context.newPage()
  await page.goto(origin + '/#git/' + repo)
  const skip = page.getByRole('button', { name: 'Skip', exact: true })
  if (await skip.isVisible({ timeout: 1000 })) await skip.click()
  await page.getByRole('link', { name: 'Permalink at commit ' + base.commit }).waitFor()
  const downloadBundle = page.getByRole('button', { name: 'Download bundle' })
  await context.route('**/blocks/*', route => route.fulfill({ body: '{}' }), { times: 1 })
  await downloadBundle.click()
  await page.getByText('Bundle manifest failed verification.').waitFor()
  const received = page.waitForEvent('download')
  await downloadBundle.click()
  const bundle = join(dir, 'browser.bundle')
  await (await received).saveAs(bundle)
  assert.equal(execFileSync('git', ['bundle', 'list-heads', bundle], { encoding: 'utf8' }).trim(),
    base.commit + ' refs/heads/main')
  await page.getByRole('button', { name: 'Accept merge', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Merge proposal ID').fill(proposal)
  assert.equal(await dialog.getByLabel('Fork bundle ID').count(), 0)
  await dialog.getByRole('button', { name: 'Review proposal' }).click()
  await dialog.getByText(fork.commit, { exact: false }).waitFor()
  assert.equal(submissions.length, 0)
  await dialog.getByRole('button', { name: 'Accept merge', exact: true }).click()
  await dialog.getByRole('button', { name: 'Accept merge', exact: true }).waitFor()
  await dialog.getByRole('button', { name: 'Accept merge', exact: true }).click()
  await page.getByRole('link', { name: 'Permalink at commit ' + fork.commit }).waitFor()
  assert.equal(submissions.length, 2)
  assert.deepEqual(submissions[0], submissions[1])
  assert.equal(receipts[0].id, submissions[0].id)
  assert.equal(receipts[1].id, submissions[0].id)
  assert.equal(submissions[0].signature.slice(0, 44), writer)
  const stale = await fetch(gateway + endpoint + '?proposal=' + encodeURIComponent(proposal))
  assert.equal(stale.status, 400)
  writeFileSync(join(dir, 'accepted'), JSON.stringify({ commit: fork.commit }))
  console.log('PASS: actual ANProto App mobile browser signed delegated writer acceptance via APDS; exact retry and stale proposal rejection')
} finally {
  await browser?.close()
  if (app.exitCode === null) { app.kill(); await once(app, 'exit') }
}
