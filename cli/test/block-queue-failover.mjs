import assert from 'node:assert/strict'
import { execFile, fork, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer as httpServer } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { WebSocket, WebSocketServer } from 'ws'
import { maxManifest, recordPath } from '../core.mjs'
import { incrementalBundleFormat } from '../git-bundles.mjs'
import { createFsStore, readGitRecord, readRecordAuthor } from '../storage.mjs'
import { openReplicationRoom } from '../vendor/apds/trystero.mjs'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(root, 'cli/apds.mjs')
const worker = process.argv[2] === '--publisher'
const relayOnly = process.argv[2] === '--relay-only'

if (worker) {
  const { relay, room, repo, records, drop } = JSON.parse(process.argv[3])
  const store = createFsStore('/')
  await openReplicationRoom(room, {
    relayUrls: [relay], iceServers: [], maxBlockBytes: maxManifest,
    read: {
      repository: async () => repo,
      poll: async () => ({ records, nextSince: null }),
      async block(hash) {
        if (hash === drop) {
          process.send({ drop: hash })
          return new Promise(() => {})
        }
        return store.getBlock(hash, maxManifest)
      }
    }
  })
  process.send({ ready: true })
} else {
  await exercise()
}

async function exercise() {
  const scratch = await mkdtemp(join(tmpdir(), 'apds-queue-failover-'))
  const children = []
  const servers = []
  const sockets = new Set()
  const origin = (server, protocol = 'http') => protocol + '://127.0.0.1:' + server.address().port
  const listen = async server => {
    servers.push(server)
    server.on('connection', socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return server
  }
  const git = async (...args) => (await run('git', args)).stdout.trim()
  const stop = async child => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  const relay = async (name, origins = '') => {
    const directory = join(scratch, name)
    const child = spawn(process.execPath, [join(root, 'serve-node.mjs')], {
      env: { ...process.env, APDS_DATA_DIR: directory, APDS_HOST: '127.0.0.1',
        APDS_PORT: '0', APDS_PEER: '', APDS_BLOCK_ORIGINS: origins },
      stdio: ['ignore', 'pipe', 'inherit']
    })
    children.push(child)
    let output = ''
    for await (const bytes of child.stdout.iterator({ destroyOnReturn: false })) {
      output += bytes.toString()
      const url = /APDS Node listening on (127\.0\.0\.1:\d+)/.exec(output)?.[1]
      if (url) {
        child.stdout.resume()
        return { directory, url: 'http://' + url, child }
      }
    }
    throw Error(output || 'Fixture relay exited before listening')
  }

  try {
    const signaling = await listen(httpServer())
    const nostr = new WebSocketServer({ server: signaling })
    const subscriptions = new Map()
    nostr.on('connection', socket => {
      const filters = new Map()
      subscriptions.set(socket, filters)
      socket.on('close', () => subscriptions.delete(socket))
      socket.on('message', data => {
        const [op, value, filter] = JSON.parse(data)
        if (op === 'REQ') {
          filters.set(value, filter)
          socket.send(JSON.stringify(['EOSE', value]))
        } else if (op === 'CLOSE') {
          filters.delete(value)
        } else if (op === 'EVENT') {
          socket.send(JSON.stringify(['OK', value.id, true, '']))
          for (const [target, entries] of subscriptions) {
            for (const [id, query] of entries) {
              if (value.tags.some(([tag, topic]) => tag === 'x' && query['#x'].includes(topic))) {
                target.send(JSON.stringify(['EVENT', id, value]))
              }
            }
          }
        }
      })
    })

    const source = await relay('writer')
    process.env.ANBOT_APDS_ORIGIN = source.url
    const checkout = join(scratch, 'source')
    const state = join(scratch, 'publisher')
    await git('init', '-qb', 'main', checkout)
    await writeFile(join(checkout, 'base.bin'), randomBytes(1536 * 1024))
    await git('-C', checkout, 'add', '.')
    await git('-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
    const publish = async () => JSON.parse((await run(process.execPath, [cli, 'publish', '--data', state,
      '--source', checkout, '--branch', 'main', '--incremental'])).stdout)
    const checkpoint = await publish()
    const added = randomBytes(640 * 1024)
    await writeFile(join(checkout, 'increment.bin'), added)
    await git('-C', checkout, 'add', '.')
    await git('-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'increment')
    const head = await publish()
    const repo = recordPath(head.repoId)
    const sourceStore = createFsStore(state)
    const author = await readRecordAuthor(state, head.updateId)
    const fields = await readGitRecord(state, author, head.updateId)
    assert.equal(fields.bundle.format, incrementalBundleFormat)
    const manifest = JSON.parse(Buffer.from(await sourceStore.getBlock(fields.bundle.id, maxManifest)))
    assert.ok(manifest.chunks.length > 2)
    const [first, drop] = manifest.chunks
    const records = await Promise.all([head.repoId, checkpoint.updateId, head.updateId]
      .map(async id => JSON.parse(Buffer.from(await sourceStore.getRecord(id)))))

    if (relayOnly) {
      const replica = await relay('background', source.url)
      for (const record of records) {
        const response = await fetch(replica.url + '/records', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record) })
        assert.ok(response.ok, await response.text())
      }
      let stored = []
      for (let attempt = 0; attempt < 100; attempt++) {
        stored = await readdir(join(replica.directory, 'andfs-blocks'))
        if ([fields.bundle.id, ...manifest.chunks].every(id => stored.includes(id))) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.ok([fields.bundle.id, ...manifest.chunks].every(id => stored.includes(id)))
      await stop(source.child)
      const target = join(scratch, 'background-clone')
      await run(process.execPath, [cli, 'clone', repo, target, '--data', join(scratch, 'background-state'),
        '--peer', replica.url.replace('http:', 'ws:')], { env: { ...process.env, ANBOT_APDS_ORIGIN: replica.url } })
      assert.equal(await git('-C', target, 'rev-parse', 'HEAD'), head.commit)
      assert.deepEqual(await readFile(join(target, 'increment.bin')), added)
      await git('-C', target, 'fsck', '--full')
      console.log('PASS: relay recovered an incremental chain over HTTP from signed records alone')
      return
    }

    const cert = join(scratch, 'cert.pem'), key = join(scratch, 'key.pem')
    await run('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert])

    for (const transport of ['WebSocket', 'HTTPS']) {
      const replica = await relay(transport)
      const directory = join(scratch, transport + '-selection')
      const requests = []
      let fallback
      if (transport === 'WebSocket') {
        const proxy = await listen(httpServer((request, response) => response.writeHead(503).end()))
        new WebSocketServer({ server: proxy }).on('connection', downstream => {
          const upstream = new WebSocket(source.url.replace('http:', 'ws:') + '/andfs/peer')
          downstream.on('message', (data, binary) => {
            requests.push(JSON.parse(data).hash)
            const send = () => upstream.send(data, { binary })
            if (upstream.readyState === WebSocket.CONNECTING) upstream.once('open', send)
            else if (upstream.readyState === WebSocket.OPEN) send()
          })
          upstream.on('message', (data, binary) => {
            if (downstream.readyState === WebSocket.OPEN) downstream.send(data, { binary })
          })
          upstream.on('error', () => downstream.terminate())
          downstream.on('error', () => upstream.terminate())
          downstream.on('close', () => upstream.close())
        })
        fallback = origin(proxy, 'ws')
      } else {
        const proxy = await listen(httpsServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
          const hash = req.url?.match(/^\/andfs\/blocks\/([A-Za-z0-9_-]{43})$/)?.[1]
          if (!hash) return res.writeHead(404).end()
          requests.push(hash)
          const bytes = await sourceStore.getBlock(hash, maxManifest)
          res.writeHead(bytes ? 200 : 404).end(bytes)
        }))
        proxy.on('upgrade', (req, socket) => socket.destroy())
        fallback = origin(proxy, 'wss')
      }

      const room = 'queue-fixture-' + transport
      const publisher = fork(fileURLToPath(import.meta.url), ['--publisher', JSON.stringify({
        room, repo, records, drop, relay: origin(signaling, 'ws')
      })], { env: { ...process.env, ANBOT_APDS_ORIGIN: source.url } })
      children.push(publisher)
      assert.deepEqual((await once(publisher, 'message'))[0], { ready: true })
      const disconnected = once(publisher, 'message').then(async ([message]) => {
        assert.deepEqual(message, { drop })
        assert.ok((await readdir(join(replica.directory, 'block-queue'))).includes(drop))
        const received = await fetch(replica.url + '/andfs/blocks/' + first)
        assert.equal(received.status, 200, 'the first incremental chunk must be durable')
        await received.body.cancel()
        await stop(publisher)
      })
      const synchronized = run(process.execPath, [cli, 'sync', '--data', directory,
        '--trystero-room', room, '--trystero-repo', repo, '--peer', fallback], {
        env: { ...process.env, ANBOT_APDS_ORIGIN: replica.url, ANBOT_TRYSTERO_RELAYS: origin(signaling, 'ws'),
          ANBOT_TRYSTERO_ICE_SERVERS: '[]', NODE_EXTRA_CA_CERTS: cert },
        timeout: 100000
      })
      const [result] = await Promise.all([synchronized, disconnected])
      assert.equal(JSON.parse(result.stdout).updateId, head.updateId)
      assert.deepEqual(requests, manifest.chunks.slice(1))
      assert.deepEqual(await readdir(join(replica.directory, 'block-queue')), [])
      const target = join(scratch, transport + '-clone')
      await run(process.execPath, [cli, 'clone', repo, target, '--data', join(scratch, transport + '-clone-state'),
        '--peer', replica.url.replace('http:', 'ws:')], { env: { ...process.env, ANBOT_APDS_ORIGIN: replica.url } })
      assert.equal(await git('-C', target, 'rev-parse', 'HEAD'), head.commit)
      assert.deepEqual(await readFile(join(target, 'increment.bin')), added)
      await git('-C', target, 'fsck', '--full')
      console.log('PASS: interrupted Trystero incremental transfer resumed over ' + transport)
    }
  } finally {
    await Promise.all(children.map(stop))
    for (const socket of sockets) socket.destroy()
    await Promise.all(servers.map(server => new Promise(done => server.close(done))))
    await rm(scratch, { recursive: true, force: true })
  }
}
