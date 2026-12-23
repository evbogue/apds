import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readRecordSyncPage } from '../lib/record-sync.js'
import { an } from '../lib/an.js'

async function waitFor(check, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await check()
    if (result) return result
    await delay(50)
  }
  assert.fail(description)
}

async function launch(t, env) {
  const child = spawn(process.execPath, ['serve-node.mjs'], { env })
  let output = ''
  let failure
  const stop = () => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null || failure) return resolve()
    child.once('exit', resolve)
    child.kill('SIGTERM')
  })
  t.after(stop)
  child.on('error', error => { failure = error })
  child.stdout.on('data', text => { output += text })
  child.stderr.on('data', text => { output += text })
  const { port, publicKey } = await waitFor(() => {
    if (failure) throw failure
    if (child.exitCode !== null) assert.fail(output)
    const port = output.match(/listening on (?:http:\/\/)?127\.0\.0\.1:(\d+)/i)?.[1]
    const publicKey = output.match(/pubkey: (\S+)/)?.[1]
    return port && publicKey && { port, publicKey }
  }, 'node relay did not start')
  return { http: `http://127.0.0.1:${port}`, publicKey, stop }
}

async function record(keypair, label) {
  const body = label
  const hash = await an.hash(body)
  return { body, hash, signature: await an.sign(hash, keypair) }
}

async function publish(relay, messages, concurrency = 5) {
  const queue = [...messages]
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const body = queue.shift()
      const response = await fetch(relay.http + '/gossip', { method: 'POST', body })
      assert.equal(response.status, 200, body.slice(0, 80))
      await response.json()
    }
  })
  await Promise.all(workers)
}

async function timedPoll(relay) {
  const started = Date.now()
  const request = async params => {
    const response = await fetch(relay.http + '/records/sync?' + params)
    assert.equal(response.status, 200)
    return response.json()
  }
  let page = await readRecordSyncPage(request)
  const messages = []
  while (true) {
    for (const item of page.records) messages.push(item.signature, item.content)
    if (!page.more) break
    page = await readRecordSyncPage(request, page.cursor)
  }
  return { ms: Date.now() - started, messages }
}

test('polls stay fast as signed records accumulate (incremental rebuild)', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'apds-rebuild-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = {
    ...process.env,
    APDS_DATA_DIR: directory,
    APDS_HOST: '127.0.0.1',
    APDS_PORT: '0',
    APDS_NAMESPACE: 'apds-rebuild-' + randomUUID(),
    APDS_PEER: '',
    APDS_GIT_REPOS: ''
  }
  let relay = await launch(t, env)
  const keypair = await an.gen()
  const first = []
  for (let i = 0; i < 150; i++) first.push(await record(keypair, 'rebuild record ' + i))
  await publish(relay, first.map(r => r.body))
  await publish(relay, first.map(r => r.signature))
  const poll1 = await timedPoll(relay)
  assert.ok(poll1.messages.length >= 300, `first poll returned ${poll1.messages.length} messages`)
  for (const r of first) {
    assert.ok(poll1.messages.includes(r.signature), 'first poll missing signature ' + r.hash)
    assert.ok(poll1.messages.includes(r.body), 'first poll missing body ' + r.hash)
  }

  const second = []
  for (let i = 150; i < 300; i++) second.push(await record(keypair, 'rebuild record ' + i))
  await publish(relay, second.map(r => r.body))
  await publish(relay, second.map(r => r.signature))
  const poll2 = await timedPoll(relay)
  assert.ok(poll2.messages.length >= 600, `second poll returned ${poll2.messages.length} messages`)
  // Before the incremental rebuild, a poll at 300 sigs took ~5s and grew
  // linearly with the record count; it must stay flat now.
  const warmStarted = Date.now()
  const warmPage = await (await fetch(relay.http + '/records/sync?recent=1')).json()
  assert.equal(warmPage.ids.length, 16)
  assert.ok(Date.now() - warmStarted < 2000, 'warm inventory slow')

  // A signature that arrives before its content must not be advertised,
  // until its complete envelope can be retrieved.
  const late = await record(keypair, 'late content record')
  await publish(relay, [late.signature])
  const poll3 = await timedPoll(relay)
  assert.ok(!poll3.messages.includes(late.signature), 'pending signature advertised in complete inventory')
  assert.ok(!poll3.messages.includes(late.body), 'content present before it was published')
  await publish(relay, [late.body])
  const poll4 = await timedPoll(relay)
  assert.ok(poll4.messages.includes(late.signature), 'late record sig missing after content arrived')
  assert.ok(poll4.messages.includes(late.body), 'late record content missing after publish')

  // A malformed `previous` (far longer than a 44-char hash) must not 500:
  // the file-backed store treats overlong keys as absent.
  const badPrevious = '---\nprevious: ' + 'x'.repeat(300) + '\n---\nbad previous body'
  const bad = await fetch(relay.http + '/gossip', { method: 'POST', body: badPrevious })
  assert.equal(bad.status, 200, 'overlong previous returned ' + bad.status)
  await bad.json()
  // Unsigned content never appears in the poll (only signed records do),
  // but it must be stored and retrievable by hash.
  const badHash = await an.hash(badPrevious)
  const badBlob = await fetch(relay.http + '/blobs/' + encodeURIComponent(badHash))
  assert.equal(badBlob.status, 200, 'malformed-previous content not stored')
  assert.equal(await badBlob.text(), badPrevious)
  const poll5 = await timedPoll(relay)
  assert.ok(poll5.messages.length >= 600, 'relay stopped answering polls')

  // Restart: the cold rebuild re-verifies everything once, then polls
  // are fast again and every record survives.
  await relay.stop()
  relay = await launch(t, env)
  const cold = await timedPoll(relay)
  assert.ok(cold.ms < 20000, `cold poll after restart took ${cold.ms}ms`)
  for (const r of [...first, ...second, late]) {
    assert.ok(cold.messages.includes(r.signature), 'restart poll missing signature ' + r.hash)
    assert.ok(cold.messages.includes(r.body), 'restart poll missing body ' + r.hash)
  }
  const warm = await timedPoll(relay)
  assert.ok(warm.ms < 10000, `warm full sync after restart took ${warm.ms}ms`)
  await relay.stop()
})

test('legacy gossip and complete publication share durable record admission', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'apds-record-commit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = { ...process.env, APDS_DATA_DIR: directory, APDS_HOST: '127.0.0.1',
    APDS_PORT: '0', APDS_PEER: '', APDS_GIT_REPOS: '' }
  let relay = await launch(t, env)
  const keypair = await an.gen()
  const pending = await record(keypair, 'body persisted after restart')
  const complete = await record(keypair, 'body persisted with envelope')
  const envelope = async ({ signature, body }) => ({ id: await an.hash(signature), signature, content: body })
  const pendingRecord = await envelope(pending)
  const completeRecord = await envelope(complete)
  const exact = async entry => (await (await fetch(relay.http + '/records/sync?id=' + encodeURIComponent(entry.id))).json()).records
  const submit = entry => fetch(relay.http + '/records', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entry)
  })

  await publish(relay, [pending.signature])
  assert.deepEqual(await exact(pendingRecord), [])
  assert.equal((await submit({ ...completeRecord, content: 'wrong body' })).status, 422)
  assert.deepEqual(await exact(completeRecord), [])
  assert.equal((await submit(completeRecord)).status, 201)
  await publish(relay, [complete.body, complete.signature])
  await relay.stop()

  relay = await launch(t, env)
  assert.deepEqual(await exact(pendingRecord), [])
  await publish(relay, [pending.body])
  for (const entry of [pendingRecord, completeRecord]) {
    assert.equal((await submit(entry)).status, 200)
    assert.deepEqual(await exact(entry), [entry])
  }
  const { ids } = await (await fetch(relay.http + '/records/sync')).json()
  assert.deepEqual(new Set(ids), new Set([pendingRecord.id, completeRecord.id]))
  assert.equal(ids.length, 2)
})

test('AndFS blocks are served at /blobs/<43-char> as well as /andfs/blocks/', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'apds-blobs-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = {
    ...process.env,
    APDS_DATA_DIR: directory,
    APDS_HOST: '127.0.0.1',
    APDS_PORT: '0',
    APDS_NAMESPACE: 'apds-blobs-' + randomUUID(),
    APDS_PEER: '',
    APDS_GIT_REPOS: ''
  }
  const relay = await launch(t, env)
  const bytes = Buffer.from('andfs blobs alias fixture')
  const hash = createHash('sha256').update(bytes).digest('base64url')
  assert.equal(hash.length, 43)
  const put = await fetch(`${relay.http}/andfs/blocks/${hash}`, { method: 'PUT', body: bytes })
  assert.equal(put.status, 201, 'PUT block returned ' + put.status)
  const direct = await fetch(`${relay.http}/andfs/blocks/${hash}`)
  assert.equal(direct.status, 200)
  assert.deepEqual(new Uint8Array(await direct.arrayBuffer()), new Uint8Array(bytes))
  const alias = await fetch(`${relay.http}/blobs/${hash}`)
  assert.equal(alias.status, 200, 'GET /blobs/<43-char> returned ' + alias.status)
  assert.deepEqual(new Uint8Array(await alias.arrayBuffer()), new Uint8Array(bytes))
  const head = await fetch(`${relay.http}/blobs/${hash}`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  // A missing AndFS block 404s instead of 400ing.
  const missingHash = createHash('sha256').update('not stored').digest('base64url')
  const missing = await fetch(`${relay.http}/blobs/${missingHash}`)
  assert.equal(missing.status, 404, 'missing AndFS block returned ' + missing.status)
  // Legacy 44-char blobs are untouched: missing ones still 404, garbage still 400.
  const legacyMissing = await fetch(`${relay.http}/blobs/${encodeURIComponent(await an.hash('not stored'))}`)
  assert.equal(legacyMissing.status, 404)
  const garbage = await fetch(`${relay.http}/blobs/not-a-hash`)
  assert.equal(garbage.status, 400, 'garbage blob hash returned ' + garbage.status)
  await relay.stop()
})

test('image reconciliation survives restart and stores verified blocks and metadata', { timeout: 45000 }, async t => {
  const firstDir = await mkdtemp(join(tmpdir(), 'apds-image-a-'))
  const secondDir = await mkdtemp(join(tmpdir(), 'apds-image-b-'))
  t.after(() => Promise.all([firstDir, secondDir].map(dir => rm(dir, { recursive: true, force: true }))))
  const env = dir => ({ ...process.env, APDS_DATA_DIR: dir, APDS_HOST: '127.0.0.1', APDS_PORT: '0',
    APDS_NAMESPACE: 'apds-image-' + randomUUID(), APDS_PEER: '', APDS_GIT_REPOS: '' })
  const a = await launch(t, env(firstDir))
  const secondEnv = { ...env(secondDir), APDS_PEER: a.http.replace('http:', 'ws:') }
  let b = await launch(t, secondEnv)
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
  const digest = value => createHash('sha256').update(value).digest('base64url')
  const chunk = digest(bytes)
  const manifest = Buffer.from(JSON.stringify({ andfs: 1, size: bytes.length, chunkSize: 262144, chunks: [chunk] }))
  const id = digest(manifest)
  const signed = await record(await an.gen(), `---\n---\n![fixture](/#${id})`)
  await publish(b, [signed.body, signed.signature], 1)
  async function status() { return (await fetch(b.http + '/andfs/images/status')).json() }
  for (let i = 0; i < 200 && !(await status()).pending; i++) await delay(50)
  assert.equal((await status()).pending, 1)
  await b.stop()
  assert.equal((await fetch(`${a.http}/andfs/blocks/${chunk}`, { method: 'PUT', body: 'corrupted' })).status, 422)
  for (const [hash, body] of [[id, manifest], [chunk, bytes]]) {
    assert.equal((await fetch(`${a.http}/andfs/blocks/${hash}`, { method: 'PUT', body })).status, 201)
  }
  b = await launch(t, secondEnv)
  let complete = false
  for (let i = 0; i < 400; i++) {
    if ((await status()).complete === 1) { complete = true; break }
    await delay(50)
  }
  assert.ok(complete, 'image did not reconcile after restart')
  const block = await fetch(`${b.http}/andfs/blocks/${chunk}`)
  assert.deepEqual(Buffer.from(await block.arrayBuffer()), bytes)
  const metadata = await (await fetch(`${b.http}/andfs/media/${id}`)).json()
  assert.equal(metadata.mime, 'image/png')
  assert.equal(metadata.media_size, bytes.length)
  assert.equal((await status()).pending, 0)
})

test('exact reads repair a stale local inventory generation without accepting wrong bytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apds-stale-inventory-'))
  const relay = await launch(t, { ...process.env, APDS_DATA_DIR: dir, APDS_PORT: '0' })
  t.after(async () => { await relay.stop(); await rm(dir, { recursive: true, force: true }) })
  const key = await an.gen()
  const original = await record(key, 'Original record for disk recovery')
  const other = await record(key, 'Another record survives recovery')
  await publish(relay, [original.body, original.signature, other.body, other.signature], 1)
  const id = await an.hash(original.signature)
  const second = await an.hash(other.signature)
  const request = async params => {
    const response = await fetch(relay.http + '/records/sync?' + params)
    assert.equal(response.status, 200)
    return response.json()
  }
  const full = await readRecordSyncPage(request)
  assert.ok(full.records.some(item => item.id === id))
  const disk = join(dir, Buffer.from(id).toString('hex'))
  const saved = await readFile(disk)
  await writeFile(disk, other.signature)
  await assert.rejects(readRecordSyncPage(request), /Incomplete APDS record sync batch/)
  const repaired = await readRecordSyncPage(request, full.cursor)
  assert.equal(repaired.reset, true)
  assert.deepEqual(repaired.records.map(item => item.id), [second])
  await writeFile(disk, saved)
  const restored = await request(new URLSearchParams({ id }))
  assert.deepEqual(restored.records, [{ id, signature: original.signature, content: original.body }])
  const resumed = await readRecordSyncPage(request, repaired.cursor)
  assert.equal(resumed.reset, false)
  assert.deepEqual(resumed.records.map(item => item.id), [id])
})
