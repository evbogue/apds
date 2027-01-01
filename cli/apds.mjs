#!/usr/bin/env node
import { bundlePayloadPlan, incrementalBundleFormat } from './git-bundles.mjs'
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, openAsBlob, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import {
  authorizeSharedPush, checkoutRoot, clonePath, gitEnv, gitOptions, publish, readPushAnnouncements,
  createEmptyRepository, createFork, createProposal, prepareMergeAcceptance, submitMergeAcceptance, repositoryAtUpdate, selectedRepository, selectedRepositoryById, setGitWriters
} from './repository.mjs'
import {
  createFsStore, initializeStore, listVerifiedPosts, listVerifiedRecords, loadIdentity,
  persist, readRecordAuthor, recordPath, requireThat, syncDirectory
} from './storage.mjs'
import {
  base64Decode, base64Encode, decodeHash, maxManifest, parseJson, recordAuthor, utf8Encode, validateManifest, verifyBlock
} from './core.mjs'
import { postTips } from './chain.mjs'
import { pushAuth, pushWithIdentity } from './push-auth.mjs'
import { receivePush } from './receive.mjs'
import { receivePost } from './post-http.mjs'
import { followAuthor, listFollows, readFollows, unfollowAuthor, validateAuthor } from './follows.mjs'
import { publishingContext, publishingProfile, readFeed, readStagedPost, stagePost, stageTextPost, storePost, submitPost } from './social-store.mjs'
import { createMessage } from './wiredove-content.mjs'
import { createPost, verifySocialRecord, validInteraction } from './social.mjs'
import { describeMedia, mediaMime, requireMediaBudget, uploadMedia, uploadWiredoveMedia } from './media.mjs'
import { isPostMediaUpload, mediaStore } from './media-store.mjs'
import { avatarPath, createProfile, describeAvatar, maxAvatarBytes, selectProfiles, sendProfile, verifyProfile } from './profile.mjs'
import { avatarStore } from './avatar-store.mjs'
import { readSignedGitRecord, updateParents } from './git-writers.mjs'
import { peekRecordType, verifyGitRecord } from './git-records.mjs'
import { wiredoveGossip } from './wiredove-http.mjs'
import { pullWiredove, sendWiredove } from './wiredove-sync.mjs'
import { pullFromPeer, startSyncLoop } from './sync-loop.mjs'
import { attachLiveServer, createLiveHub, startLiveSync } from './live.mjs'
import { openReplicationRoom } from './vendor/apds/trystero.mjs'
import { describeRepositories, pushToPeers, withBlockFallback, withBlockPeers, withGitPeers } from './peer-git.mjs'
import { serveGitRead, matchRawRoute, serveSelectedRaw } from './git-read-http.mjs'
import { serveGit } from './git-http-backend.mjs'


const help = `Usage:
  apds relay   Start the Node relay (requires APDS_DATA_DIR)
  apds init    --data DIR --name NAME [--branch BRANCH] Create an empty repository
  apds publish --data DIR --source CHECKOUT --branch BRANCH [--name NAME] [--incremental] [--merge-update ID ... | --accept-proposal ID] [--identity-data DIR] [--peer WS_URL ...] [--host HOST] [--port PORT]
  apds publish --data DIR --retry-update ID --peer WS_URL [--peer WS_URL ...]
  apds fork HASH [directory] [--name NAME] [--peer WS_URL ...]
  apds publish | apds propose   (inside a fork checkout)
  apds fork    --data DIR --source CHECKOUT --branch BRANCH --upstream HASH --upstream-update ID --upstream-commit SHA [--name NAME] [--identity-data DIR] [--peer WS_URL ...]
  apds propose --data DIR --upstream HASH --upstream-update ID --upstream-commit SHA --fork HASH --fork-update ID --fork-commit SHA [--identity-data DIR] [--peer WS_URL ...]
  apds writers --data DIR [--allow PUBLIC_KEY ... | --owner-only] [--identity-data DIR]
  apds serve   --data DIR [--host HOST] [--port PORT] [--enable-push] [--headless] [--push-origin ORIGIN] [--sync-from NODE_URL] [--sync-interval SECONDS] [--wiredove-media-origin URL]
  apds push    --data DIR --url CLONE_URL [--source CHECKOUT] [--branch BRANCH]
  apds push    --data DIR --repo HASH [--identity-data DIR] [--source CHECKOUT] [--branch BRANCH] [--peer WS_URL ...]
  apds clone   --data DIR --repo HASH [directory] --peer WS_URL [--peer WS_URL ...] [--update HASH]
  apds clone   HASH [directory] [--data DIR] [--peer WS_URL ...]
  apds pull    [--data DIR] [--peer WS_URL ...]
  apds serve   --data DIR --peer WS_URL [--peer WS_URL ...] --repo ID [--sync-interval SECONDS]
  apds discover --peer WS_URL [--peer WS_URL ...]
  apds discover --trystero-room ROOM
  apds sync    --data DIR --peer WS_URL [--peer WS_URL ...] --repo ID
  apds sync    --data DIR --url NODE_URL [--wiredove [--since CURSOR]]
  apds sync    --data DIR --trystero-room ROOM --trystero-repo ID [--peer WS_URL ...]
  apds serve   --data DIR --trystero-room ROOM [--trystero-repo ID] [--peer WS_URL ...] [--sync-interval SECONDS]
  apds identity --data DIR
  apds post    --data DIR --target POST_ID (--reaction EMOJI | --repost) [--undo] [--url NODE_URL]
  apds post    --data DIR --target POST_ID --quote --text TEXT [--url NODE_URL]
  apds post    --data DIR [--text TEXT] [--media FILE] [--reply-to POST_ID] [--url NODE_URL]
  apds post    --data DIR --id POST_ID --url NODE_URL
  apds media   --data DIR --id POST_ID [--index 1]
  apds profile --data DIR --url NODE_URL --name NAME [--avatar FILE | --remove-avatar]
  apds follow  --data DIR --author KEY
  apds unfollow --data DIR --author KEY
  apds follows --data DIR

The default listen address is 127.0.0.1:8787. The data directory's parent must exist.
Hash clone, fork and pull use ANBOT_GIT_PEERS (comma-separated WebSocket URLs) when
no --peer is supplied. Set ANBOT_APDS_ORIGIN to your local APDS relay.
With --sync-from, the server pulls from the peer on a loop, every 60 seconds
unless --sync-interval says otherwise, and bootstraps from the peer when the
data directory holds no selection yet.`

// A peer node URL: HTTPS, or HTTP on loopback, with no userinfo, query,
// or fragment. Only the origin is used, so a clone URL works too.
function parseNodeUrl(value) {
  const remote = new URL(value)
  requireThat((remote.protocol === 'https:' ||
    (remote.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(remote.hostname))) &&
    !remote.username && !remote.password && !remote.search && !remote.hash,
  'Use an HTTPS node URL or local loopback URL')
  return remote
}

// The poll cursor is opaque to clients: the unpadded Base64url form of the
// JSON array [payloadTimestamp, recordId] of the last record served. The
// (timestamp, id) pair orders records totally and survives restarts with
// no server-side index, because both values come from verified records.
const pollPageSize = 100

function encodeCursor(timestamp, id) {
  return base64Encode(utf8Encode(JSON.stringify([timestamp, id])), true)
}

function decodeCursor(since) {
  const decoded = parseJson(base64Decode(since, true))
  requireThat(Array.isArray(decoded) && decoded.length === 2 &&
    Number.isSafeInteger(decoded[0]) && typeof decoded[1] === 'string', 'Invalid poll cursor')
  return decoded
}

function compareRecords(a, b) {
  return (a.timestamp - b.timestamp) ||
    (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0)
}

async function pollRecords(root, cursor) {
  const [records, posts] = await Promise.all([listVerifiedRecords(root), listVerifiedPosts(root)])
  const approved = posts.filter(({ post }) => post.wiredove)
  const verified = [...new Map([...records, ...approved].map(entry => [entry.record.id, entry])).values()]
  verified.sort(compareRecords)
  const after = cursor
    ? verified.filter(({ record, timestamp }) =>
      timestamp > cursor[0] || (timestamp === cursor[0] && record.id > cursor[1]))
    : verified
  const page = after.slice(0, pollPageSize)
  const last = page.at(-1)
  return {
    records: page.map(({ record }) => record),
    nextSince: last ? encodeCursor(last.timestamp, last.record.id) : null
  }
}

// Broadcast a pushed update and its receipt to live subscribers, so a peer
// learns of the push without waiting for its next sync tick.
async function broadcastPush(live, root, updateId) {
  if (!live || !updateId) return
  const store = createFsStore(root)
  const updateBytes = await store.getRecord(updateId)
  if (!updateBytes) return
  const update = parseJson(updateBytes)
  live.broadcast(update.signature, update.content)
  const { body } = await verifyGitRecord(update, recordAuthor(update))
  if (!body.pushId) return
  const receiptBytes = await store.getRecord(body.pushId)
  if (!receiptBytes) return
  const receipt = parseJson(receiptBytes)
  live.broadcast(receipt.signature, receipt.content)
}

// The heads cursor is opaque to clients: the unpadded Base64url form of
// the JSON array [author, id] of the last tip served. The (author, id)
// pair orders the inventory totally and survives restarts with no
// server-side index, because both values come from verified posts.
const headsPageSize = 100

function encodeHeadsCursor(author, id) {
  return base64Encode(utf8Encode(JSON.stringify([author, id])), true)
}

function decodeHeadsCursor(after) {
  const decoded = parseJson(base64Decode(after, true))
  requireThat(Array.isArray(decoded) && decoded.length === 2 &&
    typeof decoded[0] === 'string' && typeof decoded[1] === 'string', 'Invalid heads cursor')
  decodeHash(decoded[0], 32)
  decodeHash(decoded[1], 32)
  return decoded
}

// Public paginated inventory of all authors' public post tips
// (SYNC_IMPLEMENTATION_WORK_ORDER.md §3): every tip, including forks and
// independent legacy roots, ordered by (author, ID). Profiles are posts
// and are included; git announcements are records, not posts, and are
// outside this inventory. All stored posts are public — there is no
// pending or private post store — so every verified held post is listed.
async function serveHeads(root, response, query) {
  const after = new URLSearchParams(query).get('after')
  let cursor = null
  try {
    if (after) cursor = decodeHeadsCursor(after)
  } catch {
    response.writeHead(400).end('Invalid heads cursor\n')
    return
  }
  try {
    const tips = postTips((await listVerifiedPosts(root)).map(({ post }) => post))
    const page = cursor ? tips.filter(({ author, id }) =>
      author > cursor[0] || (author === cursor[0] && id > cursor[1])) : tips
    const entries = page.slice(0, headsPageSize)
    const last = entries.at(-1)
    response.writeHead(200, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    }).end(JSON.stringify({
      heads: entries,
      nextAfter: page.length > entries.length && last ? encodeHeadsCursor(last.author, last.id) : null
    }))
  } catch (error) {
    console.error(error.message)
    response.writeHead(503).end('Heads unavailable\n')
  }
}

async function readBlock(root, hash) {
  const bytes = await createFsStore(root).getBlock(hash, maxManifest)
  if (bytes !== undefined) requireThat(await verifyBlock(bytes, hash), 'Corrupt AndFS block')
  return bytes
}

async function serveBlock(root, response, hash) {
  try {
    const bytes = await readBlock(root, hash)
    if (bytes === undefined) {
      response.writeHead(404).end('Unknown block\n')
      return
    }
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Access-Control-Allow-Origin': '*'
    }).end(bytes)
  } catch (error) {
    if (error.message === 'Invalid encoding') {
      response.writeHead(404).end('Unknown block\n')
      return
    }
    console.error(error.message)
    response.writeHead(503).end('Block unavailable\n')
  }
}

async function serveRawPost(root, query, response) {
  const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
  const id = new URLSearchParams(query).get('post')
  try {
    recordPath(id)
  } catch {
    response.writeHead(404, headers).end('Post not found\n')
    return
  }
  try {
    const stored = await createFsStore(root).getPost(id)
    let record
    if (stored) {
      record = parseJson(stored)
      const post = await verifySocialRecord(record)
      requireThat(post.id === id, 'Stored post does not match its record ID')
      if (!post.wiredove) record = undefined
    }
    if (!record) {
      response.writeHead(404, headers).end('Post not found\n')
      return
    }
    response.writeHead(200, {
      ...headers, 'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff'
    }).end(JSON.stringify({ id: record.id, signature: record.signature, content: record.content }, null, 2) + '\n')
  } catch (error) {
    console.error(error.message)
    response.writeHead(503, headers).end('Post unavailable\n')
  }
}

async function runServer(root, identity, host, port, baseUrl, enablePush, pushOrigin, wiredoveMediaOrigin, live = null) {
  const verified = new Map()
  const { repoId } = await selectedRepository(root, verified)
  const repoHash = recordPath(repoId)
  const gitBase = `/git/${repoHash}`
  const publisher = await readRecordAuthor(root, repoId)
  const displayOrigin = new URL(pushOrigin ?? baseUrl).origin
  const auth = enablePush && pushAuth(displayOrigin, repoId, (author, ref) => authorizeSharedPush(root, author, ref))
  const avatars = avatarStore(root, displayOrigin)
  const media = mediaStore(root, displayOrigin, wiredoveMediaOrigin)
  const repoRecord = parseJson(await createFsStore(root).getRecord(repoId))
  const repoMessage = await verifyGitRecord(repoRecord, publisher)
  requireThat(repoMessage.id === repoId && repoMessage.body.type === 'git-repo', 'Invalid repository record')
  const wiredove = wiredoveGossip(root, media, avatars,
    { record: repoRecord, post: repoMessage, timestamp: repoMessage.timestamp },
    { onStored: record => live?.broadcast(record.signature, record.content) })
  let receiving = false

  const server = createServer(async (request, response) => {
    const [pathname, query = ''] = request.url.split('?', 2)
    if (pathname === '/gossip' && request.method === 'POST') {
      await wiredove.gossip(request, response)
      return
    }
    const attachment = /^\/(uploads|media)\/([A-Za-z0-9_-]{43})\/([A-Za-z0-9_-]{43})$/.exec(pathname)
    if (attachment?.[1] === 'uploads' && request.method === 'PUT' && !query) {
      const target = (await isPostMediaUpload(request)) ? media : avatars
      await target.upload(request, response, attachment[2], attachment[3])
      return
    }
    if (attachment?.[1] === 'media' && ['GET', 'HEAD'].includes(request.method) && !query) {
      if (!await media.serve(request, response, attachment[2], attachment[3])) {
        await avatars.serve(request, response, attachment[2], attachment[3])
      }
      return
    }
    if (request.method === 'POST' && pathname === '/profiles' && !query) {
      const stored = await receivePost(root, request, response, verifyProfile, avatars.requireStaged)
      if (stored) live?.broadcast(stored.signature, stored.content)
      return
    }
    if (request.method === 'POST' && pathname === '/posts' && !query) {
      const stored = await receivePost(root, request, response, undefined, media.requireStaged)
      if (stored) live?.broadcast(stored.signature, stored.content)
      return
    }
    const acceptanceRoute = /^\/api\/git\/([A-Za-z0-9_-]{43})\/accept-proposal$/.exec(pathname)
    if (acceptanceRoute && ['GET', 'POST'].includes(request.method)) {
      const reply = (status, body) => response.writeHead(status, {
        'Content-Type': 'application/json', 'Cache-Control': 'no-store'
      }).end(JSON.stringify(body))
      if (request.method === 'POST' && receiving) {
        reply(409, { error: 'Another repository update is being received. Retry.' })
        return
      }
      if (request.method === 'POST') receiving = true
      try {
        if (request.method === 'GET') {
          const params = new URLSearchParams(query)
          requireThat([...params.keys()].length === 1 && params.has('proposal'), 'Specify one proposal ID')
          const proposalId = base64Encode(decodeHash(params.get('proposal'), 32))
          reply(200, await prepareMergeAcceptance(root, acceptanceRoute[1], proposalId, verified))
        } else {
          requireThat(!query, 'Unexpected acceptance parameters')
          const chunks = []
          let size = 0
          for await (const chunk of request.iterator({ destroyOnReturn: false })) {
            size += chunk.length
            requireThat(size <= 128 * 1024, 'Git record exceeds size limit')
            chunks.push(chunk)
          }
          const record = parseJson(Buffer.concat(chunks, size))
          const result = await submitMergeAcceptance(root, acceptanceRoute[1], record, verified)
          reply(201, result)
          live?.broadcast(record.signature, record.content)
        }
      } catch (error) {
        reply(400, { error: error.message })
      } finally {
        if (request.method === 'POST') receiving = false
      }
      return
    }
    if (request.method === 'POST' && pathname === '/git/records' && !query) {
      try {
        const chunks = []
        let size = 0
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          size += chunk.length
          requireThat(size <= 2 * 1024 * 1024, 'Git record exceeds size limit')
          chunks.push(chunk)
        }
        const record = parseJson(Buffer.concat(chunks, size))
        const author = recordAuthor(record)
        const { body } = await verifyGitRecord(record, author)
        requireThat(['git-repo', 'git-writers', 'git-merge-proposal'].includes(body.type), 'Only repository, writer and proposal records are accepted here')
        if (body.type === 'git-writers') {
          const store = createFsStore(root)
          const bytes = await store.getRecord(body.repo.id)
          requireThat(bytes, 'Repository record must be available before its writer policy')
          const repoRecord = parseJson(bytes)
          const repoOwner = recordAuthor(repoRecord)
          const { body: repository } = await verifyGitRecord(repoRecord, repoOwner)
          requireThat(repository.type === 'git-repo' && author === repoOwner,
            'Only the repository owner can grant writers')
          if (body.base === body.repo.id) {
            let hasUpdates = false
            for await (const candidate of store.publicRecords()) {
              if (await peekRecordType(candidate.content) !== 'git-update') continue
              try {
                const { body: existing } = await verifyGitRecord(candidate, recordAuthor(candidate))
                if (existing.repo?.id === body.repo.id && existing.ref === body.ref) hasUpdates = true
              } catch { /* Ignore unrelated invalid records; the policy reader will reject them separately. */ }
            }
            requireThat(body.ref === (repository.defaultRef ?? 'refs/heads/master'),
              'Invalid initial writer policy base')
            requireThat(!hasUpdates, 'An empty repository policy cannot follow a branch update')
            if (body.epoch === 1) requireThat(body.previousPolicy == null, 'Invalid initial writer policy chain')
            else {
              const previousBytes = await store.getRecord(body.previousPolicy)
              requireThat(previousBytes, 'Previous writer policy is unavailable')
              const previousRecord = parseJson(previousBytes)
              const { body: previousPolicy } = await verifyGitRecord(previousRecord, recordAuthor(previousRecord))
              requireThat(previousPolicy.type === 'git-writers' && previousPolicy.repo.id === body.repo.id &&
                previousPolicy.base === body.repo.id && previousPolicy.ref === body.ref &&
                previousPolicy.epoch + 1 === body.epoch && author === recordAuthor(previousRecord),
              'Invalid initial writer policy chain')
            }
          } else {
            const baseBytes = await store.getRecord(body.base)
            requireThat(baseBytes, 'Writer policy base is unavailable')
            const baseRecord = parseJson(baseBytes)
            const { body: base } = await verifyGitRecord(baseRecord, recordAuthor(baseRecord))
            requireThat(base.type === 'git-update' && base.repo?.id === body.repo.id && base.ref === body.ref &&
              (base.policy === body.previousPolicy || (body.previousPolicy &&
                (await store.getRecord(body.previousPolicy)) !== undefined)),
            'Invalid writer policy base')
          }
        }
        await createFsStore(root).putRecord(record.id, Buffer.from(JSON.stringify(record)))
        response.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify({ id: record.id, status: 'published' }))
        live?.broadcast(record.signature, record.content)
      } catch (error) {
        response.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify({ error: error.message }))
      }
      return
    }
    if (request.method === 'GET') {
      // The CLI gateway owns no independent record inventory; proxy the
      // canonical read path to the local APDS used for storage.
      if (pathname === '/records/sync' || pathname === '/gossip/heads/v2') {
        try {
          const local = new URL(process.env.ANBOT_APDS_ORIGIN)
          requireThat(['127.0.0.1', '[::1]', 'localhost'].includes(local.hostname) &&
            ['http:', 'https:'].includes(local.protocol), 'Use a loopback APDS origin')
          const upstream = new URL(pathname, local)
          upstream.search = query
          const result = await fetch(upstream, { signal: AbortSignal.timeout(15000), redirect: 'error' })
          response.writeHead(result.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
          response.end(await result.text())
        } catch {
          if (!response.headersSent) response.writeHead(503)
          response.end()
        }
        return
      }
      if (pathname.startsWith('/api/git/')) {
        await serveGitRead(root, verified, pathname, query, response)
        return
      }
      if (pathname === '/profiles') {
        let author
        try {
          author = validateAuthor(new URLSearchParams(query).get('author'))
        } catch {
          response.writeHead(400).end('Invalid author key\n')
          return
        }
        try {
          const profiles = (await readFeed(root)).filter(post => post.type === 'profile' && post.wiredove)
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            .end(JSON.stringify(selectProfiles(profiles).get(author) ?? null))
        } catch (error) {
          console.error(error.message)
          response.writeHead(503).end('Profile unavailable\n')
        }
        return
      }
      if (pathname === '/sync/status') {
        try {
          const selection = await createFsStore(root).getSelection()
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            .end(JSON.stringify({
              selection: selection
                ? { repoId: selection.repoId, ref: selection.ref, updateId: selection.updateId }
                : null
            }))
        } catch (error) {
          console.error(error.message)
          response.writeHead(503).end('Sync status unavailable\n')
        }
        return
      }
      if (pathname === '/raw') {
        await serveRawPost(root, query, response)
        return
      }
      if (pathname === '/gossip/heads') {
        await serveHeads(root, response, query)
        return
      }
      const wiredoveBlock = /^\/blobs\/([A-Za-z0-9_-]{43})$/.exec(pathname)
      if (wiredoveBlock) {
        await wiredove.blob(response, wiredoveBlock[1])
        return
      }
      const block = /^\/blocks\/([A-Za-z0-9_-]+)$/.exec(pathname)
      if (block) {
        if (query) {
          const scope = new URLSearchParams(query)
          const record = scope.get('post')
          const attachmentId = scope.get('media')
          if (!/^[A-Za-z0-9_-]{43}$/.test(record) || !/^[A-Za-z0-9_-]{43}$/.test(attachmentId)) {
            response.writeHead(404).end('Unknown block\n')
          } else {
            await media.block(response, block[1], record, attachmentId)
          }
        } else {
          await serveBlock(root, response, block[1])
        }
        return
      }
      const route = matchRawRoute(pathname)
      if (route) {
        try {
          const selected = await selectedRepositoryById(root, route.repoHash, verified)
          serveSelectedRaw(selected, route, query, response)
        } catch (error) {
          console.error(error.message)
          if (!response.headersSent) response.writeHead(503).end('Publication unavailable\n')
        }
        return
      }
    }
    const [, repositoryPath, endpoint] =
      /^(.+\.git)(\/(?:info\/refs|git-upload-pack|git-receive-pack|anbot-auth))$/.exec(pathname) ?? []
    const prefix = /^\/git\/([A-Za-z0-9_-]+)\.git$/.exec(repositoryPath)?.[1]
    const configuredMatch = prefix && repoHash.startsWith(prefix)
    let requestedRepository = null
    if (prefix && !configuredMatch && prefix.length === 43) {
      try { requestedRepository = await selectedRepositoryById(root, prefix, verified) } catch (error) {
        if (error.conflictingTips) {
          response.writeHead(409).end(error.message + '\n')
          return
        }
      }
    }
    const matches = configuredMatch || Boolean(requestedRepository)
    const advertise = request.method === 'GET' && endpoint === '/info/refs'
    const readAdvertisement = advertise && query === 'service=git-upload-pack'
    const writeAdvertisement = advertise && query === 'service=git-receive-pack'
    const upload = request.method === 'POST' && endpoint === '/git-upload-pack' && !query
    const receive = request.method === 'POST' && endpoint === '/git-receive-pack' && !query
    const authenticate = ['GET', 'POST'].includes(request.method) && endpoint === '/anbot-auth' && !query
    const write = writeAdvertisement || receive
    if (!matches || (!readAdvertisement && !upload && !(auth && (write || authenticate)))) {
      response.writeHead(404).end('Unknown Git endpoint\n')
      return
    }

    try {
      if (authenticate) {
        await auth.challenge(request, response)
        return
      }
      if (write && !auth.authorized(request)) {
        response.writeHead(403).end('Push access denied\n')
        return
      }
      if (receive) {
        if (receiving) {
          response.writeHead(503).end('Another push is in progress. Retry shortly.\n')
          return
        }
        receiving = true
        try {
          const pushed = await receivePush(root, identity, request, response, () => auth.authorized(request))
          try {
            await broadcastPush(live, root, pushed?.updateId)
          } catch (error) {
            console.error(`live broadcast failed: ${error.message}`)
          }
        } finally {
          receiving = false
        }
        return
      }
      const selected = configuredMatch
        ? await selectedRepository(root, verified)
        : requestedRepository
      serveGit(request, response, selected.bare, endpoint, query, write)
    } catch (error) {
      if (error.conflictingTips) {
        response.writeHead(409).end(error.message + '\n')
        return
      }
      console.error(error.message)
      response.writeHead(503).end('Publication unavailable\n')
    }
  })
  server.on('error', error => {
    console.error(error.message)
    process.exitCode = 1
  })
  if (live) await attachLiveServer(server, live)
  server.listen(port, host, () => console.log(baseUrl + clonePath(repoId)))
}

function peerRepoId(id) {
  if (id.length === 43) {
    decodeHash(id, 32, true)
    return id
  }
  return recordPath(id)
}

function trysteroRoom(name, read) {
  requireThat(/^[A-Za-z0-9_-]{1,128}$/.test(name), 'Invalid Trystero room name')
  const rawIce = process.env.ANBOT_TRYSTERO_ICE_SERVERS
  const iceServers = rawIce ? parseJson(rawIce) : undefined
  requireThat(iceServers === undefined || Array.isArray(iceServers),
    'ANBOT_TRYSTERO_ICE_SERVERS must be an array')
  return openReplicationRoom(name, {
    iceServers,
    password: process.env.ANBOT_TRYSTERO_PASSWORD || undefined,
    relayUrls: process.env.ANBOT_TRYSTERO_RELAYS?.split(',').map(url => url.trim()).filter(Boolean),
    maxBlockBytes: maxManifest,
    read
  })
}

async function pullFromRoom(root, room, expectedRepo, fallbackPeers) {
  let transport
  try {
    transport = await room.connect(expectedRepo)
  } catch (error) {
    if (!fallbackPeers) throw error
    return pullFromWebSocket(root, fallbackPeers, expectedRepo)
  }
  if (!fallbackPeers) return pullFromPeer(root, undefined, { transport, expectedRepo })
  return withBlockPeers(fallbackPeers, block =>
    pullFromPeer(root, undefined, { transport: withBlockFallback(transport, block), expectedRepo }))
}

async function pullFromWebSocket(root, addresses, repo) {
  return withGitPeers(addresses, async peers =>
    pullFromPeer(root, undefined, { transport: await peers.transport(repo), expectedRepo: repo }))
}

function configuredPeers(values) {
  const peers = values.peer ?? process.env.ANBOT_GIT_PEERS?.split(',').map(value => value.trim()).filter(Boolean)
  requireThat(peers?.length > 0 && peers.length <= 16, 'Configure one to sixteen APDS peers')
  for (const address of peers) {
    const url = new URL(address)
    requireThat(['ws:', 'wss:'].includes(url.protocol) && !url.username && !url.password,
      'Use WebSocket peer URLs without credentials')
  }
  return peers
}

function checkoutGit(directory, ...args) {
  return execFileSync('git', [...gitOptions, '-C', directory, ...args],
    { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim()
}

// Announce records to peers; relays auto-pull the bundle, then confirm.
// Requires at least one peer confirmation (pushToPeers throws otherwise).
async function replicateToPeers(root, peers, recordIds, repoId, updateId) {
  const store = createFsStore(root)
  // Announce dependency closure, not just the tip: repo record,
  // previous/merge-parent chain, policy/proposal references. A peer
  // confirming only B cannot clone when A was never announced.
  const records = []
  const updates = new Map()
  const seen = new Set()
  const queue = [...new Set(recordIds.filter(Boolean))]
  const required = new Set(queue)
  while (queue.length) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    const bytes = await store.getRecord(id)
    if (!bytes) {
      requireThat(!required.has(id), 'Missing local record ' + id)
      continue
    }
    const record = parseJson(bytes)
    records.push(record)
    let body
    try { ({ body } = await verifyGitRecord(record, recordAuthor(record))) } catch { continue }
    if (body.type === 'git-update') updates.set(id, { record, body })
    const deps = [body.repo?.id, body.previous, body.policy, body.proposal,
      body.previousPolicy, body.base, ...(body.mergeParents ?? []),
      body.upstream?.id, body.upstream?.update, body.fork?.id, body.fork?.update,
      body.forkOf?.id, body.forkOf?.update]
    for (const dep of deps.filter(Boolean)) {
      if (!seen.has(dep)) { queue.push(dep); if (body.type === 'git-update' || body.type === 'git-writers') required.add(dep) }
    }
  }
  const selected = updates.get(updateId)
  requireThat(selected, 'Peer confirmation requires a signed Git update')
  const { ref, commit } = selected.body
  const history = [...updates.values()]
  const mixed = history.some(({ body }) =>
    body.repo.id === repoId && body.bundle.format === incrementalBundleFormat)
  const plan = await bundlePayloadPlan(selected, id => {
    const entry = updates.get(id)
    requireThat(entry, 'Missing local Git bundle predecessor')
    return entry
  })
  // A clone keeps only the bundles its head needs. Offer older ones when held.
  const needed = new Set(plan.map(({ record }) => record.id))
  const payloads = mixed
    ? [...plan, ...history.filter(({ body }) => body.repo.id !== repoId)]
    : history
  const blocks = []
  const blockSeen = new Set()
  const bundleByUpdate = new Map()
  for (const { record, body } of payloads) {
    const bundle = body.bundle.id
    if (blockSeen.has(bundle)) {
      bundleByUpdate.set(record.id, bundle)
      continue
    }
    const manifestBytes = await store.getBlock(bundle, maxManifest)
    if (!manifestBytes && !needed.has(record.id)) continue
    requireThat(manifestBytes, 'Missing local bundle manifest ' + bundle)
    const manifest = validateManifest(manifestBytes)
    requireThat(manifest.size > 0, 'Invalid Git bundle manifest ' + bundle)
    const chunks = await Promise.all(manifest.chunks.map(async chunk => [chunk, await store.getBlock(chunk, maxManifest)]))
    const missing = chunks.find(([, bytes]) => !bytes)
    if (missing && !needed.has(record.id)) continue
    requireThat(!missing, 'Missing local bundle chunk ' + missing?.[0])
    bundleByUpdate.set(record.id, bundle)
    for (const [hash, bytes] of [[bundle, manifestBytes], ...chunks]) {
      if (!blockSeen.has(hash)) { blockSeen.add(hash); blocks.push({ hash, bytes }) }
    }
  }
  return pushToPeers(peers, { records, blocks, bundleByUpdate, repo: recordPath(repoId), update: recordPath(updateId), ref, commit })
}

// Keep the upstream reader separate from the fork's publication history.
async function forkCheckout(repo, directory, values) {
  const peers = configuredPeers(values)
  requireThat(!existsSync(directory), 'Fork destination already exists')
  const parent = join(homedir(), '.local', 'state', 'apds-git')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const root = mkdtempSync(join(parent, 'fork-'))
  const reader = join(root, 'upstream')
  initializeStore(reader, root)
  await pullFromWebSocket(reader, peers, repo)
  const selected = await selectedRepositoryById(reader, repo, new Map())
  const { ref, updateId, commit } = selected
  requireThat(updateId && commit, 'Fork requires a published branch')
  const upstream = { id: base64Encode(decodeHash(repo, 32, true)), update: updateId, commit }
  execFileSync('git', [...gitOptions, 'clone', '--no-hardlinks', '--', selected.bare, directory],
    { env: gitEnv, stdio: 'inherit' })
  checkoutGit(directory, 'remote', 'remove', 'origin')
  const identity = await loadIdentity(root, true)
  persist(root, 'fork.json', JSON.stringify({ upstream, ref, peers, name: values.name ?? basename(directory),
    checkout: realpathSync(directory) }))
  checkoutGit(directory, 'config', '--local', 'anproto.fork', root)
  console.log(JSON.stringify({ directory, upstream, ref, author: identity.author }))
}

async function contribute(command, values) {
  const source = realpathSync(checkoutGit('.', 'rev-parse', '--show-toplevel'))
  let root
  try {
    root = checkoutGit(source, 'config', '--local', '--get', 'anproto.fork')
  } catch {
    throw Error('Run this command inside an apds fork checkout or specify --data and explicit options')
  }
  const state = parseJson(readFileSync(join(root, 'fork.json')))
  const { upstream, ref, name } = state
  requireThat(source === state.checkout, 'Use the original fork checkout')
  requireThat(checkoutGit(source, 'symbolic-ref', 'HEAD') === ref, 'Switch to ' + ref)
  requireThat(!checkoutGit(source, 'status', '--porcelain', '--untracked-files=no'), 'Commit your changes first')
  const commit = checkoutGit(source, 'rev-parse', 'HEAD')
  requireThat(commit !== upstream.commit &&
    checkoutGit(source, 'merge-base', upstream.commit, commit) === upstream.commit,
    'Commit a change on top of the fork base first')
  const peers = configuredPeers({ peer: values.peer ?? state.peers })
  const identity = await loadIdentity(root)
  const store = createFsStore(root)
  const selection = await store.getSelection()
  const branch = ref.slice('refs/heads/'.length)
  let tip
  if (selection) {
    const repo = await readSignedGitRecord(store, selection.repoId)
    requireThat(repo.author === identity.author && repo.body.forkOf?.update === upstream.update &&
      repo.body.forkOf.id === upstream.id && selection.ref === ref, 'Fork selection mismatch')
    if (selection.updateId) {
      const update = await readSignedGitRecord(store, selection.updateId)
      if (update.body.commit === commit) tip = { repoId: selection.repoId, updateId: selection.updateId, commit }
    }
  }
  if (command === 'publish') {
    // Retry an unchanged commit without generating another signed revision.
    tip ??= selection
      ? await publish(root, identity, source, branch, name, selection.updateId)
      : await createFork(root, identity, source, branch, name, upstream)
    const confirmations = await replicateToPeers(root, peers, [tip.repoId, tip.updateId], tip.repoId, tip.updateId)
    persist(root, 'confirmed.json', JSON.stringify({ update: tip.updateId }), true)
    console.log(JSON.stringify({ ...tip, repo: recordPath(tip.repoId), peers: confirmations }))
    return
  }
  const confirmed = join(root, 'confirmed.json')
  requireThat(tip && existsSync(confirmed) && parseJson(readFileSync(confirmed)).update === tip.updateId,
    'Run apds publish for this commit before proposing')
  const fork = { id: tip.repoId, update: tip.updateId, commit }
  const result = await createProposal(root, identity, upstream, fork)
  const confirmations = await replicateToPeers(root, peers,
    [upstream.id, upstream.update, fork.id, fork.update, result.proposalId], fork.id, fork.update)
  console.log(JSON.stringify({ ...result, peers: confirmations }))
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!command || command === '--help' || args.includes('--help')) {
    console.log(help)
    return
  }
  if (command === 'relay' && args.length === 0) {
    await import('../serve-node.mjs')
    return
  }
  requireThat(['init', 'publish', 'writers', 'serve', 'push', 'clone', 'pull', 'sync', 'identity', 'post', 'follow', 'unfollow', 'follows',
    'profile', 'media', 'discover', 'fork', 'propose'].includes(command), help)
  // A URL-safe hash can start with a dash. Consume the leading positional
  // hash before parseArgs so a valid ID is never interpreted as an option.
  const hashClone = ['clone', 'fork'].includes(command) && /^(?:[A-Za-z0-9_-]{43}|[A-Za-z0-9+/]{43}=)$/.test(args[0] ?? '')
    ? peerRepoId(args.shift()) : null
  const options = {
    data: { type: 'string' }, host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8787' }
  }
  if (['init', 'publish', 'writers', 'serve', 'fork', 'propose', 'push'].includes(command)) options['identity-data'] = { type: 'string' }
  if (command === 'init') Object.assign(options, {
    name: { type: 'string' }, branch: { type: 'string', default: 'master' }
  })
  if (command === 'writers') {
    options.allow = { type: 'string', multiple: true }
    options['owner-only'] = { type: 'boolean' }
  }
  if (command === 'publish') {
    Object.assign(options, {
      source: { type: 'string' }, branch: { type: 'string' }, name: { type: 'string' },
      'merge-update': { type: 'string', multiple: true }, 'accept-proposal': { type: 'string' },
      incremental: { type: 'boolean' }, 'retry-update': { type: 'string' },
      peer: { type: 'string', multiple: true }
    })
  }
  if (command === 'fork' || command === 'propose') {
    Object.assign(options, {
      source: { type: 'string' }, branch: { type: 'string' }, name: { type: 'string' },
      upstream: { type: 'string' }, 'upstream-update': { type: 'string' },
      'upstream-commit': { type: 'string' }, fork: { type: 'string' },
      'fork-update': { type: 'string' }, 'fork-commit': { type: 'string' },
      peer: { type: 'string', multiple: true }
    })
  }
  if (['sync', 'serve', 'discover'].includes(command)) {
    options['trystero-room'] = { type: 'string' }
    options['trystero-repo'] = { type: 'string' }
  }
  if (command === 'serve') {
    options['enable-push'] = { type: 'boolean' }
    // Keep accepting the old flag for existing service configurations.
    options.headless = { type: 'boolean' }
    // Accept the former opt-in so existing service configurations can upgrade.
    options['wiredove-home'] = { type: 'boolean' }
    options['push-origin'] = { type: 'string' }
    options['sync-from'] = { type: 'string' }
    options['wiredove-media-origin'] = { type: 'string' }
    options['sync-interval'] = { type: 'string' }
  }
  if (command === 'push') {
    Object.assign(options, {
      source: { type: 'string', default: '.' },
      branch: { type: 'string' }, url: { type: 'string' }, repo: { type: 'string' },
      peer: { type: 'string', multiple: true }
    })
  }
  if (command === 'clone') {
    options.repo = { type: 'string' }
    options.update = { type: 'string' }
    options.directory = { type: 'string' }
    options.peer = { type: 'string', multiple: true }
  }
  if (command === 'pull') options.peer = { type: 'string', multiple: true }
  if (command === 'post') {
    options.text = { type: 'string' }
    options.media = { type: 'string', multiple: true }
    options.target = { type: 'string' }
    options.reaction = { type: 'string' }
    options.repost = { type: 'boolean' }
    options.quote = { type: 'boolean' }
    options.undo = { type: 'boolean' }
    options['reply-to'] = { type: 'string' }
    options.id = { type: 'string' }
    options.url = { type: 'string' }
    options.wiredove = { type: 'boolean' }
  }
  if (command === 'sync') {
    options.url = { type: 'string' }
    options.wiredove = { type: 'boolean' }
    options.since = { type: 'string' }
  }
  if (command === 'profile') {
    options.name = { type: 'string' }
    options.avatar = { type: 'string' }
    options['remove-avatar'] = { type: 'boolean' }
    options.url = { type: 'string' }
  }
  if (command === 'media') {
    options.id = { type: 'string' }
    options.index = { type: 'string', default: '1' }
  }
  if (command === 'follow' || command === 'unfollow') {
    options.author = { type: 'string' }
  }
  if (['sync', 'serve', 'discover'].includes(command)) options.peer = { type: 'string', multiple: true }
  if (['sync', 'serve'].includes(command)) options.repo = { type: 'string' }
  const { values, positionals } = parseArgs({ args, options, allowPositionals: command === 'clone' || !!hashClone })
  if (command === 'fork' && hashClone) {
    requireThat(positionals.length <= 1 && Object.keys(values).every(key =>
      ['name', 'peer', 'host', 'port'].includes(key)), 'Use fork HASH [directory] [--name NAME] [--peer URL]')
    return forkCheckout(hashClone, resolve(positionals[0] ?? hashClone), values)
  }
  if (['publish', 'propose'].includes(command) && !values.data &&
      Object.keys(values).every(key => ['peer', 'host', 'port'].includes(key))) {
    return contribute(command, values)
  }
  if (command === 'discover') {
    const roomName = values['trystero-room']
    requireThat(Boolean(values.peer?.length) !== Boolean(roomName) && !values['trystero-repo'],
      'Choose WebSocket peers or a Trystero room')
    if (roomName) {
      const room = await trysteroRoom(roomName)
      try { console.log(JSON.stringify(await describeRepositories(await room.discover()))) }
      finally { await room.close() }
    } else {
      console.log(JSON.stringify(await withGitPeers(values.peer, peers => peers.discover())))
    }
    return
  }

  if (command === 'pull') {
    const checkout = checkoutGit('.', 'rev-parse', '--show-toplevel')
    const repo = peerRepoId(checkoutGit(checkout, 'config', '--local', '--get', 'anproto.repo'))
    const ref = checkoutGit(checkout, 'config', '--local', '--get', 'anproto.ref')
    const current = checkoutGit(checkout, 'symbolic-ref', '--quiet', 'HEAD')
    requireThat(current === ref, 'Switch to the tracked branch before pulling')
    requireThat(!checkoutGit(checkout, 'status', '--porcelain', '--untracked-files=no'),
      'Commit or remove local changes before pulling')
    const state = realpathSync(values.data ?? checkoutGit(checkout, 'config', '--local', '--get', 'anproto.data'))
    requireThat((await createFsStore(state).getSelection())?.repoId === base64Encode(decodeHash(repo, 32, true)),
      'The local APDS state belongs to a different repository')
    await pullFromWebSocket(state, configuredPeers(values), repo)
    const selected = await selectedRepositoryById(state, repo, new Map())
    requireThat(selected.ref === ref && selected.commit, 'No verified commit for the tracked branch')
    execFileSync('git', [...gitOptions, '-C', checkout, 'fetch', '--no-tags', '--', selected.bare, ref],
      { env: gitEnv, stdio: 'inherit' })
    execFileSync('git', [...gitOptions, '-C', checkout, 'merge', '--ff-only', selected.commit],
      { env: gitEnv, stdio: 'inherit' })
    console.log(JSON.stringify({ repo, update: selected.updateId, commit: checkoutGit(checkout, 'rev-parse', 'HEAD') }))
    return
  }
  if (hashClone && !values.data) {
    const parent = join(homedir(), '.local', 'state', 'apds-git')
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    values.data = join(parent, hashClone)
  }
  requireThat(values.data, '--data is required')
  const data = resolve(values.data)
  const parent = realpathSync(dirname(data))
  const root = existsSync(data) ? realpathSync(data) : resolve(parent, basename(data))
  const gitIdentity = create => values['identity-data']
    ? loadIdentity(resolve(values['identity-data']))
    : loadIdentity(root, create)
  if (command === 'init') {
    requireThat(values.name, '--name is required')
    initializeStore(root, dirname(root))
    const identity = await gitIdentity(true)
    const branch = values.branch.startsWith('refs/heads/') ? values.branch : 'refs/heads/' + values.branch
    const result = await createEmptyRepository(root, identity, values.name, branch)
    console.log(JSON.stringify(result))
    return
  }
  if (command === 'clone') {
    requireThat(hashClone ? !values.repo && !values.update : values.repo, 'Specify either a positional hash or --repo')
    requireThat(positionals.length <= 1 && !(values.directory && positionals.length), 'Specify one clone destination')
    const directory = resolve(values.directory ?? positionals[0] ?? hashClone ?? values.repo)
    requireThat(!existsSync(directory), `Destination already exists: ${directory}`)
    initializeStore(root, dirname(root))
    let repoHash, pinned = values.update
    if (hashClone) {
      await withGitPeers(configuredPeers(values), async peers => {
        const { repo, releaseRevision } = await peers.identify(hashClone)
        repoHash = repo
        pinned = releaseRevision?.updateId
        const selected = await createFsStore(root).getSelection()
        requireThat(!selected || recordPath(selected.repoId) === repoHash, 'Use separate state for each repository')
        if (pinned && selected) {
          requireThat(selected.updateId === pinned, 'Use separate state for each pinned update')
        } else {
          await pullFromPeer(root, undefined, { transport: await peers.transport(repo), expectedRepo: repo, releaseRevision })
        }
      })
    } else {
      repoHash = peerRepoId(values.repo)
      requireThat(values.peer?.length, 'At least one --peer is required')
      for (const peer of values.peer) {
        const remote = parseNodeUrl(peer)
        await pullFromPeer(root, remote.origin, { expectedRepo: repoHash, pinnedUpdate: pinned })
      }
    }
    const scratch = mkdtempSync(join(dirname(directory), '.apds-clone-'))
    try {
      const materialized = pinned
        ? await repositoryAtUpdate(root, repoHash, pinned, scratch)
        : await selectedRepositoryById(root, repoHash, new Map())
      execFileSync('git', [...gitOptions, 'clone', '--no-hardlinks', '--', materialized.bare, directory],
        { env: gitEnv, stdio: 'inherit' })
      if (pinned) execFileSync('git', [...gitOptions, '-C', directory, 'checkout', '--detach', materialized.commit],
        { env: gitEnv, stdio: 'inherit' })
      if (hashClone) {
        checkoutGit(directory, 'remote', 'remove', 'origin')
        checkoutGit(directory, 'config', '--local', 'anproto.repo', repoHash)
        checkoutGit(directory, 'config', '--local', 'anproto.ref', materialized.ref)
        checkoutGit(directory, 'config', '--local', 'anproto.data', root)
      }
      const commit = materialized.commit ?? null
      console.log(JSON.stringify({ repo: repoHash, update: materialized.updateId, commit: commit || null, directory }))
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
    return
  }
  if (command === 'writers') {
    requireThat(!values.allow?.length || !values['owner-only'], 'Choose --allow or --owner-only')
    const changing = values.allow || values['owner-only']
    console.log(JSON.stringify(await setGitWriters(
      root, changing ? await gitIdentity(false) : null, changing ? values.allow ?? [] : undefined)))
    return
  }
  if (command === 'identity') {
    initializeStore(root, dirname(root))
    console.log((await loadIdentity(root, true)).author)
    return
  }
  if (command === 'media') {
    requireThat(values.id && /^[1-4]$/.test(values.index), 'Supply --id and optionally --index 1 through 4')
    const bytes = await createFsStore(root).getPost(values.id)
    requireThat(bytes, 'Post not found')
    const post = await verifySocialRecord(parseJson(bytes))
    const item = post.media?.[Number(values.index) - 1]
    requireThat(post.id === values.id && item, 'Attachment not found')
    await pipeline(mediaStore(root).file(post, item), process.stdout)
    return
  }
  if (command === 'profile') {
    requireThat(values.name && values.url, '--name and --url are required')
    requireThat(!values.avatar || !values['remove-avatar'], 'Choose --avatar or --remove-avatar')
    const remote = parseNodeUrl(values.url)
    const identity = await loadIdentity(root)
    const currentUrl = new URL('/profiles?author=' + encodeURIComponent(identity.author), remote.origin)
    const response = await fetch(currentUrl, { redirect: 'error', signal: AbortSignal.timeout(15000) })
    requireThat(response.ok, 'Could not read the current profile')
    const current = await response.json()
    let bytes, avatar = null
    if (values.avatar) {
      const extension = values.avatar.split('.').at(-1).toLowerCase()
      const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[extension]
      requireThat(mime, 'Use a JPEG, PNG, or WebP avatar')
      const file = createReadStream(values.avatar, { end: maxAvatarBytes })
      const parts = []
      for await (const chunk of file) parts.push(chunk)
      bytes = Buffer.concat(parts)
      avatar = await describeAvatar(bytes, mime)
    } else if (!values['remove-avatar'] && current?.avatar) {
      const photo = await fetch(new URL(avatarPath(current), remote.origin), {
        redirect: 'error', signal: AbortSignal.timeout(10000)
      })
      requireThat(photo.ok && Number(photo.headers.get('content-length')) === current.avatar.size &&
        current.avatar.size <= maxAvatarBytes, 'Current photo unavailable. Choose --avatar or --remove-avatar.')
      const parts = []
      let size = 0
      for await (const chunk of photo.body) {
        size += chunk.length
        requireThat(size <= maxAvatarBytes, 'Current photo exceeds its allowed size')
        parts.push(chunk)
      }
      bytes = Buffer.concat(parts)
      avatar = await describeAvatar(bytes, current.avatar.mime)
      requireThat(avatar.id === current.avatar.id, 'Current photo did not verify')
    }
    const { previous } = await publishingContext(root, identity.author)
    const record = await createProfile(identity, values.name.trim(), avatar, previous ?? (current?.wiredove ? current.id : null))
    await stagePost(root, record)
    console.log(JSON.stringify(await sendProfile(identity, { record, avatar, bytes }, remote.origin)))
    return
  }
  if (command === 'follow' || command === 'unfollow') {
    requireThat(values.author, '--author is required')
    const author = validateAuthor(values.author)
    initializeStore(root, dirname(root))
    const result = command === 'follow'
      ? followAuthor(root, author) : unfollowAuthor(root, author)
    console.log(JSON.stringify(result))
    return
  }
  if (command === 'follows') {
    console.log(JSON.stringify(listFollows(root)))
    return
  }
  if (command === 'push') {
    requireThat(!values['identity-data'] || values.repo, '--identity-data requires --repo')
    requireThat(!(values.url && values.repo), 'Use either --repo or --url')
    const identity = await gitIdentity(false)
    if (values.repo) {
      if (values['identity-data']) initializeStore(root, dirname(root))
      const repoHash = peerRepoId(values.repo)
      const peers = values.peer ?? process.env.ANBOT_GIT_PEERS?.split(',').map(value => value.trim()).filter(Boolean) ?? []
      const socketPeers = peers.filter(peer => ['ws:', 'wss:'].includes(new URL(peer).protocol))
      const httpPeers = peers.filter(peer => !socketPeers.includes(peer))
      requireThat(!socketPeers.length || !httpPeers.length, 'Use either WebSocket peers or HTTP Git readers')
      if (socketPeers.length) await pullFromWebSocket(root, configuredPeers({ peer: socketPeers }), repoHash)
      for (const peer of httpPeers) {
        const remote = parseNodeUrl(peer)
        await pullFromPeer(root, remote.origin, { expectedRepo: repoHash })
      }
      const selection = await createFsStore(root).getSelection()
      requireThat(selection && recordPath(selection.repoId) === repoHash,
        'Sync the requested repository before pushing')
      const branch = values.branch ?? selection.ref.slice('refs/heads/'.length)
      requireThat(selection.ref === `refs/heads/${branch}`, 'Push branch does not match the selected repository ref')
      const source = realpathSync(checkoutRoot(realpathSync(values.source)))
      const fromSource = relative(source, root)
      requireThat(fromSource === '..' || fromSource.startsWith('..' + sep) || isAbsolute(fromSource),
        'Keep the data directory outside the source checkout')
      const commit = checkoutGit(source, 'show-ref', '--verify', '--hash', selection.ref)
      const selected = selection.updateId && await readSignedGitRecord(createFsStore(root), selection.updateId)
      const unchanged = selected && selected.body.commit === commit
      const result = unchanged
        ? { repoId: selection.repoId, updateId: selection.updateId, commit }
        : await publish(root, identity, source, branch, undefined, selection.updateId, undefined, [], undefined, {
          profileRoot: values['identity-data'] && resolve(values['identity-data'])
        })
      const confirmed = socketPeers.length
        ? await replicateToPeers(root, socketPeers, [result.repoId, result.updateId], result.repoId, result.updateId)
        : undefined
      console.log(JSON.stringify({ ...result, signer: unchanged ? selected.author : identity.author,
        ...(unchanged ? { unchanged: true } : {}), ...(confirmed ? { peers: confirmed } : {}) }))
      return
    }
    requireThat(values.url, '--url is required')
    const branch = values.branch ?? 'main'
    const profile = await publishingProfile(root, identity.author)
    const pushed = await pushWithIdentity(identity, values.url, values.source, branch, profile)
    if (pushed) {
      const { commit, repoId, origin, branch, subject } = pushed
      const target = new URL(origin)
      const repo = Buffer.from(repoId, 'base64').toString('base64url')
      const revision = `#workspace/git/${repo}/commit?rev=${commit}`
      const branchLabel = branch.replace(/[\\`]/g, '\\$&')
      const summary = subject.replace(/[\\`*_\[\]<>]/g, '\\$&')
      const id = await stageTextPost(root, identity, [
        `Pushed [\`${commit}\`](${revision}) to \`${branchLabel}\`.`, summary
      ].filter(Boolean).join('\n\n'))
      try {
        const status = await submitPost(root, identity, id, target)
        console.log(JSON.stringify({ id, status }))
      } catch (error) {
        throw new Error(`Git push succeeded. ${error.message}. Retry the announcement with post --id ${id} --url ${target.origin}`)
      }
    }
    return
  }
  if (command === 'post') {
    const retry = values.id !== undefined
    const paths = values.media ?? []
    requireThat(paths.length <= 4, 'Choose up to four attachments')
    const kinds = ['reaction', 'repost', 'quote'].filter(key => values[key] !== undefined)
    const type = kinds[0]
    const interaction = { type, target: values.target, emoji: values.reaction,
      active: type === 'quote' ? undefined : !values.undo }
    if (type || values.target !== undefined || values.undo) {
      requireThat(kinds.length === 1 && !retry && !paths.length && values['reply-to'] === undefined &&
        !(type === 'quote' && values.undo) && validInteraction({ ...interaction, body: values.text ?? '' }),
      'Use --target ID with --reaction EMOJI or --repost (optionally --undo), or --quote --text TEXT')
    }
    requireThat(retry ? values.url && values.text === undefined && values['reply-to'] === undefined && !paths.length
      : type || values.text !== undefined || paths.length, 'Supply --text or --media, or --id with --url to retry')
    const remote = values.url === undefined ? null : new URL(values.url)
    requireThat(!remote || ((remote.protocol === 'https:' ||
      (remote.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(remote.hostname))) &&
      !remote.username && !remote.password && !remote.search && !remote.hash),
    'Use an HTTPS node URL or local loopback URL')
    requireThat(!values.wiredove || remote, '--wiredove requires --url')
    const identity = await loadIdentity(root)
    const local = mediaStore(root, remote?.origin)
    let id = values.id
    if (type) {
      const { previous, name, image } = await publishingContext(root, identity.author)
      const record = await createMessage(identity, { previous, name, image, ...interaction }, values.text ?? '')
      await stagePost(root, record)
      id = record.id
    } else if (paths.length) {
      const files = [], attachments = []
      for (const path of paths) {
        const file = await openAsBlob(path)
        files.push(file)
        attachments.push(await describeMedia(file, basename(path), mediaMime(path)))
      }
      requireMediaBudget(attachments)
      const record = await createPost(identity, values.text ?? '', values['reply-to'], attachments,
        await publishingContext(root, identity.author, values['reply-to']))
      for (const [index, item] of attachments.entries()) {
        await local.stage(identity.author, record.id, item, files[index].stream())
      }
      await stagePost(root, record)
      id = record.id
    } else if (!retry) {
      id = await stageTextPost(root, identity, values.text, values['reply-to'])
    }
    let status
    if (values.wiredove) {
      const bytes = readStagedPost(root, id) ?? await createFsStore(root).getPost(id)
      requireThat(bytes, 'Local post not found')
      const record = parseJson(bytes)
      requireThat(record.id === id && record.signature.slice(0, 44) === identity.author,
        'Post must be signed by this identity')
      try {
        await sendWiredove(remote.origin, record, async post => {
          for (const item of post.media) {
            await uploadWiredoveMedia(identity, item, local.file(post, item), remote.origin)
          }
        })
        status = 'published'
      } catch (error) {
        throw new Error(`${error.message}. Retry with --wiredove --id ${id} --url ${remote.origin}`)
      }
    } else if (remote) {
      try {
        status = await submitPost(root, identity, id, remote, async (record, post) => {
          for (const item of post.media ?? []) {
            await uploadMedia(identity, record, item, local.file(post, item), remote.origin)
          }
        })
      } catch (error) {
        throw new Error(`${error.message}. Retry an existing local post with --id ${id} --url ${remote.origin}`)
      }
    }
    if (!remote || status === 'published') {
      const bytes = readStagedPost(root, id) ?? await createFsStore(root).getPost(id)
      const record = parseJson(bytes)
      const post = await verifySocialRecord(record)
      await local.requireStaged(post)
      await storePost(root, record)
    }
    console.log(JSON.stringify({ id, status }))
    return
  }
  const roomName = values['trystero-room']
  const trysteroRepo = values['trystero-repo']
  requireThat(trysteroRepo === undefined || roomName, '--trystero-repo requires --trystero-room')
  const expectedRepo = trysteroRepo === undefined ? undefined : peerRepoId(trysteroRepo)

  const hybridPeers = expectedRepo && (values.peer || process.env.ANBOT_GIT_PEERS)
    ? configuredPeers(values) : undefined
  requireThat(!hybridPeers || !values.repo, 'Use --trystero-repo for a mixed-transport sync')
  const webSocketSync = ['sync', 'serve'].includes(command) && !hybridPeers && Boolean(values.peer || values.repo)
  if (webSocketSync) {
    requireThat(values.peer?.length && values.repo && !roomName && !values.url && !values.wiredove &&
      values.since === undefined && !values['sync-from'],
    'Use --peer with --repo and without other replication sources')
  }
  const webSocketRepo = webSocketSync ? peerRepoId(values.repo) : undefined
  if (command === 'sync' && webSocketSync) {
    initializeStore(root, dirname(root))
    await loadIdentity(root, true)
    console.log(JSON.stringify(await pullFromWebSocket(root, values.peer, webSocketRepo)))
    return
  }

  if (command === 'sync' && roomName !== undefined) {
    requireThat(expectedRepo && values.url === undefined && !values.wiredove && values.since === undefined,
      'Use --trystero-room and --trystero-repo together, without --url, --wiredove or --since')
    initializeStore(root, dirname(root))
    await loadIdentity(root, true)
    const room = await trysteroRoom(roomName)
    try {
      console.log(JSON.stringify(await pullFromRoom(root, room, expectedRepo, hybridPeers)))
    } finally {
      await room.close()
    }
    return
  }

  if (command === 'sync') {
    requireThat(values.since === undefined || (values.wiredove && /^[0-9a-f-]{36}:\d+$/.test(values.since)),
      '--since requires --wiredove and an APDS sync cursor')
    requireThat(values.url, '--url is required')
    const remote = parseNodeUrl(values.url)
    initializeStore(root, dirname(root))
    await loadIdentity(root, true)
    const result = values.wiredove ? await pullWiredove(createFsStore(root), remote.origin, {
      since: values.since,
      follows: readFollows(root),
      admit(post) {
        const directory = resolve(root, 'wiredove-sources')
        mkdirSync(directory, { mode: 0o700, recursive: true })
        syncDirectory(root)
        persist(directory, recordPath(post.id), Buffer.from(remote.origin))
      }
    }) : await pullFromPeer(root, remote.origin)
    console.log(JSON.stringify(result))
    return
  }
  const port = Number(values.port)
  requireThat(/^\d+$/.test(values.port) && port >= 1 && port <= 65535, 'Invalid port')
  requireThat(/^[a-zA-Z0-9.-]+$/.test(values.host), 'Use an IPv4 address or hostname')
  const baseUrl = `http://${values.host}:${port}`

  if (command === 'serve') {
    const syncFrom = values['sync-from'] && parseNodeUrl(values['sync-from']).origin
    requireThat(!(syncFrom && expectedRepo), 'Choose one background sync source')
    const syncing = Boolean(syncFrom || expectedRepo || webSocketSync)
    const raw = values['sync-interval'] ?? '60'
    requireThat(syncing || values['sync-interval'] === undefined,
      '--sync-interval requires a replication source')
    requireThat(/^\d+$/.test(raw), 'Invalid sync interval')
    const intervalSeconds = Number(raw)
    requireThat(intervalSeconds >= 1 && intervalSeconds <= 86400,
      'Use a sync interval between 1 and 86400 seconds')
    if (syncing) initializeStore(root, dirname(root))
    const identity = await gitIdentity(syncing)
    const live = createLiveHub()
    let room
    let stopSync
    let stopLive
    try {
      if (roomName !== undefined) {
        room = await trysteroRoom(roomName, {
          async repository() {
            const selection = await createFsStore(root).getSelection()
            return selection ? recordPath(selection.repoId) : null
          },
          async inventory() {
            const selection = await createFsStore(root).getSelection()
            if (!selection) return []
            const bytes = await createFsStore(root).getRecord(selection.repoId)
            return bytes ? [parseJson(bytes)] : []
          },
          async poll(cursor) {
            if (!(await createFsStore(root).getSelection())) throw new Error('Publication unavailable')
            return pollRecords(root, cursor ? decodeCursor(cursor) : null)
          },
          async block(hash) {
            const block = await readBlock(root, hash)
            if (block === undefined) throw new Error('Unknown block')
            return block
          }
        })
      }
      let pullPeer = () => pullFromPeer(root, syncFrom, { onStored: record => live.broadcast(record.signature, record.content) })
      if (expectedRepo) pullPeer = () => pullFromRoom(root, room, expectedRepo, hybridPeers)
      if (webSocketSync) pullPeer = () => pullFromWebSocket(root, values.peer, webSocketRepo)
      if (syncing && !(await createFsStore(root).getSelection())) await pullPeer()
      await runServer(root, identity, values.host, port, baseUrl,
        values['enable-push'], values['push-origin'],
        values['wiredove-media-origin'] && parseNodeUrl(values['wiredove-media-origin']).origin,
        live)
      let requestSync
      if (syncing) {
        const loop = startSyncLoop({ pullPeer, intervalSeconds })
        stopSync = loop.stop
        requestSync = loop.requestPull
      }
      // A live subscription to the sync peer: pushes arrive over the
      // WebSocket instead of waiting for the next loop tick. The loop
      // stays as the fallback, and a (re)connect triggers a pull for
      // catch-up from the persisted cursor.
      if (syncFrom && requestSync) {
        stopLive = startLiveSync({
          root, url: syncFrom, requestPull: requestSync,
          onStored: record => live.broadcast(record.signature, record.content)
        })
      }
      if (room) {
        const leave = async () => {
          stopSync?.()
          stopLive?.()
          await room.close()
        }
        process.once('SIGTERM', () => void leave().finally(() => process.exit(143)))
        process.once('SIGINT', () => void leave().finally(() => process.exit(130)))
      }
    } catch (error) {
      await room?.close()
      throw error
    }
    return
  }

  if (command === 'fork' || command === 'propose') {
    initializeStore(root, dirname(root))
    const identity = await gitIdentity(true)
    const head = (id, update, commit) => ({
      id: base64Encode(decodeHash(peerRepoId(id), 32, true)), update, commit })
    requireThat(values.upstream && values['upstream-update'] && values['upstream-commit'],
      '--upstream, --upstream-update and --upstream-commit are required')
    const upstream = head(values.upstream, values['upstream-update'], values['upstream-commit'])
    if (command === 'propose') {
      requireThat(values.fork && values['fork-update'] && values['fork-commit'],
        '--fork, --fork-update and --fork-commit are required')
      const fork = head(values.fork, values['fork-update'], values['fork-commit'])
      const result = await createProposal(root, identity, upstream, fork)
      const peers = values.peer?.length
        ? await replicateToPeers(root, values.peer,
            [upstream.id, upstream.update, fork.id, fork.update, result.proposalId], fork.id, fork.update)
        : undefined
      console.log(JSON.stringify({ ...result, ...(peers ? { peers } : {}) }))
      return
    }
    requireThat(values.source && values.branch, '--source and --branch are required')
    const source = realpathSync(checkoutRoot(realpathSync(values.source)))
    const result = await createFork(root, identity, source, values.branch,
      values.name ?? basename(source), upstream)
    const peers = values.peer?.length
      ? await replicateToPeers(root, values.peer, [result.repoId, result.updateId], result.repoId, result.updateId)
      : undefined
    console.log(JSON.stringify({ ...result, ...(peers ? { peers } : {}) }))
    return
  }

  if (values['retry-update']) {
    requireThat(values.peer?.length && !values.source && !values.branch && !values.incremental &&
      !values['merge-update'] && !values['accept-proposal'],
    'Use --retry-update with --data and --peer')
    const selected = await createFsStore(root).getSelection()
    requireThat(selected?.updateId && recordPath(selected.updateId) === peerRepoId(values['retry-update']),
    'Retry must name the locally selected update')
    const { repoId, updateId } = selected
    const peers = await replicateToPeers(root, values.peer, [repoId, updateId], repoId, updateId)
    const { commit } = peers.find(peer => peer.confirmed)
    console.log(JSON.stringify({ repoId, updateId, commit, cloneUrl: baseUrl + clonePath(repoId), peers }))
    return
  }
  requireThat(values.source && values.branch, '--source and --branch are required')
  const source = realpathSync(checkoutRoot(realpathSync(values.source)))
  const fromSource = relative(source, root)
  requireThat(fromSource === '..' || fromSource.startsWith('..' + sep) ||
    isAbsolute(fromSource), 'Keep the data directory outside the source checkout')
  initializeStore(root, dirname(root))
  const identity = await gitIdentity(true)
  const result = await publish(root, identity, source, values.branch, values.name ?? basename(source),
    undefined, undefined, values['merge-update'], values['accept-proposal'],
    { incremental: values.incremental })
  const peers = values.peer?.length
    ? await replicateToPeers(root, values.peer,
        [result.repoId, result.updateId, values['accept-proposal']], result.repoId, result.updateId)
    : undefined
  console.log(JSON.stringify({ ...result, cloneUrl: baseUrl + clonePath(result.repoId),
    ...(peers ? { peers } : {}) }))
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
