// Optional cross-repository integration driver for merge-proposal.sh.
// Use a built ANProto App checkout with shared Playwright dependencies.
// All identities and data below are disposable fixtures created by the shell test.
import assert from 'node:assert/strict'
import { createPrivateKey } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [checkout, dir, gateway, repo, proposal, relay] = process.argv.slice(2)
const appRoot = resolve(checkout)
const apdsRoot = fileURLToPath(new URL('../../', import.meta.url))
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
  ANPROTO_GIT_REPOSITORIES: JSON.stringify({ [repo]: gateway }), APDS_ALTERNATE_RELAY_URL: '',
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
  // Serve the local browser APDS implementation in place of its CDN import.
  // Seed only a disposable key and keep all signing, storage and UI code real.
  await context.route('https://esm.sh/gh/evbogue/apds@4934fac/**', route => {
    const filename = new URL(route.request().url()).pathname.split('@4934fac/')[1]
    if (!/^(?:apds|lib\/[a-z0-9-]+)\.js$/.test(filename)) return route.abort()
    let body = readFileSync(join(apdsRoot, filename), 'utf8')
    if (filename === 'apds.js') body += `
      const start = apds.start
      apds.start = async name => {
        const store = await cachekv(name)
        await start(name, store, store)
        await apds.put('keypair', ${JSON.stringify(keypair)})
      }`
    return route.fulfill({ contentType: 'application/javascript',
      headers: { 'access-control-allow-origin': '*' }, body })
  })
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
  await page.getByRole('button', { name: 'New repository' }).click()
  const create = page.getByRole('dialog')
  await create.getByLabel('Name', { exact: true }).fill('browser-origin')
  await create.getByLabel('Default branch').fill('main')
  await create.getByRole('button', { name: 'Create', exact: true }).click()
  await page.waitForURL(url => url.hash.startsWith('#git/') && url.hash !== '#git/' + repo)
  const created = page.url().split('#git/')[1]
  assert.match(created, /^[a-zA-Z0-9_-]{43}$/)
  const cli = (...args) => execFileSync(process.execPath, [join(apdsRoot, 'cli/apds.mjs'), ...args], { encoding: 'utf8' })
  const developer = join(dir, 'new-repo-writer')
  const key = cli('identity', '--data', developer).trim()
  await page.getByRole('button', { name: 'Add writer' }).click()
  const grant = page.getByRole('dialog')
  await grant.getByLabel('Writer public key').fill(key)
  await grant.getByRole('button', { name: 'Grant access' }).click()
  await page.getByText(key, { exact: true }).waitFor()
  const newUrl = '/git/' + created + '.git'
  cli('sync', '--data', developer, '--repo=' + created, '--peer', relay.replace('http:', 'ws:'))
  const first = JSON.parse(cli('publish', '--data', developer, '--source', join(dir, 'source'), '--branch', 'main'))
  const { records: [record] } = await (await fetch(relay + '/records/sync?id=' + encodeURIComponent(first.updateId))).json()
  assert.equal(record.signature.slice(0, 44), key)
  await page.reload()
  await page.getByRole('link', { name: 'Permalink at commit ' + first.commit }).waitFor()
  execFileSync('git', ['clone', '-q', origin + newUrl, join(dir, 'from-browser')])
  assert.equal(execFileSync('git', ['-C', join(dir, 'from-browser'), 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }).trim(), first.commit)
  console.log('PASS: browser created an unmapped repo and granted its first CLI writer; app gateway served its exact clone')
  const conflictDir = join(dir, 'browser-conflict')
  mkdirSync(conflictDir)
  execFileSync('sh', [join(apdsRoot, 'cli/test/owner-conflict.sh'), join(apdsRoot, 'cli/apds.mjs'),
    conflictDir, gateway, '--leave-conflict'])
  const conflict = JSON.parse(readFileSync(join(conflictDir, 'conflict-view.json')))
  await page.goto(origin + '/#git/' + conflict.repo)
  await page.getByText('Conflicting signed branch updates: ' + conflict.tips.join(', '), { exact: true }).waitFor()
  console.log('PASS: browser displays both conflicting owner-signed tips')

  await page.goto(origin + '/#git/' + repo)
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
