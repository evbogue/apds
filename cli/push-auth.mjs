// Open Git pushes: anyone may publish, with no allowlist. The pusher
// proves identity with a challenge/response exchange and signs a
// git-push announcement (a Wiredove message) for the exact ref and
// commit; the server verifies the announcement before issuing a short
// lived bearer token for the push. Git records themselves are Wiredove
// messages; JSON content is rejected everywhere.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  base64Decode, base64Encode, importAuthorKey, parseJson, requireThat, signBytes,
  utf8Encode, verifyBytes
} from './core.mjs'
import { createGitRecord, verifyPushAnnouncement } from './git-records.mjs'

const challengeLifetime = 60_000
const tokenLifetime = 5 * 60_000
const maxEntries = 1024
const identifier = () => base64Encode(globalThis.crypto.getRandomValues(new Uint8Array(32)), true)
const message = (origin, repoId, nonce) =>
  utf8Encode(JSON.stringify(['anbot-git-push-v1', origin, repoId, nonce]))

function store(map, identity, lifetime, announcement) {
  const now = Date.now()
  for (const [key, entry] of map) {
    if (entry.expires <= now) map.delete(key)
  }
  requireThat(map.size < maxEntries, 'Too many pending authentications')
  const key = identifier()
  map.set(key, { identity, expires: now + lifetime, announcement })
  return key
}

async function readBody(request) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    requireThat(bytes <= 16384, 'Authentication request too large')
    chunks.push(chunk)
  }
  return parseJson(Buffer.concat(chunks))
}

function json(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store'
  }).end(JSON.stringify(value))
}

export function pushAuth(origin, repoId, authorize = async () => {}) {
  const challenges = new Map()
  const tokens = new Map()

  return {
    async challenge(request, response) {
      try {
        if (request.method === 'GET') {
          const author = request.headers['x-anbot-author']
          await importAuthorKey(author)
          const nonce = store(challenges, author, challengeLifetime)
          json(response, 200, { repoId, nonce })
          return
        }
        const { author, nonce, proof, announcement } = await readBody(request)
        const entry = challenges.get(nonce)
        challenges.delete(nonce)
        requireThat(entry?.expires > Date.now() && author === entry.identity &&
          typeof proof === 'string', 'Invalid authentication')
        const signature = base64Decode(proof)
        requireThat(signature.length === 64 &&
          await verifyBytes(await importAuthorKey(author), message(origin, repoId, nonce), signature),
        'Invalid authentication')
        const { ref } = await verifyPushAnnouncement(announcement, author, repoId)
        await authorize(author, ref)
        json(response, 200, { token: store(tokens, author, tokenLifetime, announcement) })
      } catch {
        json(response, 403, { error: 'Push access denied' })
      }
    },
    authorized(request) {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization)?.[1]
      const entry = tokens.get(token)
      return entry?.expires > Date.now() ? entry : null
    }
  }
}

export async function pushWithIdentity(identity, remote, source, branch, profile, preparedAnnouncement) {
  const url = new URL(remote)
  requireThat((url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) &&
    !url.username && !url.password && !url.search && !url.hash,
  'Use an HTTPS clone URL or local loopback URL')
  const authUrl = url.href.replace(/\/$/, '') + '/anbot-auth'
  const options = { redirect: 'error', signal: AbortSignal.timeout(15000) }
  const challenge = await fetch(authUrl, {
    ...options, headers: { 'X-ANBot-Author': identity.author }
  })
  requireThat(challenge.ok, 'Push access denied or unavailable for ' + identity.author)
  const { repoId, nonce } = await challenge.json()
  const ref = `refs/heads/${branch}`
  const commit = execFileSync('git', ['-C', source, 'show-ref', '--verify', '--hash', ref],
    { encoding: 'utf8' }).trim()
  const announcement = preparedAnnouncement ?? await createGitRecord(identity, { anbot: 1, type: 'git-push', repoId, ref, commit }, '', profile)
  if (preparedAnnouncement) {
    const verified = await verifyPushAnnouncement(announcement, identity.author, repoId)
    requireThat(verified.ref === ref && verified.commit === commit, 'Saved announcement does not match the push')
  }
  const proof = base64Encode(await signBytes(identity.privateKey, message(url.origin, repoId, nonce)))
  const accepted = await fetch(authUrl, {
    ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ author: identity.author, nonce, proof, announcement })
  })
  requireThat(accepted.ok, 'Push access denied for ' + identity.author)
  const { token } = await accepted.json()
  requireThat(/^[A-Za-z0-9_-]{43}$/.test(token), 'Invalid push token')
  // Keep the event loop running during the transfer. A blocked process cannot
  // see a server close its idle connections, and would reuse a dead one later.
  const child = spawn('git', ['-C', source, 'push', '--porcelain', '--', url.href,
    `${commit}:${ref}`], {
    stdio: ['inherit', 'pipe', 'inherit'],
    env: {
      ...process.env, GIT_CONFIG_COUNT: '3', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'http.extraHeader', GIT_CONFIG_VALUE_1: 'Authorization: Bearer ' + token,
      GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false'
    }
  })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  process.stdout.write(output)
  requireThat(status === 0, 'Git push failed')
  const changed = output.split('\n').some(line => {
    const [status, refs] = line.split('\t')
    return [' ', '*', '+'].includes(status) && refs === `${commit}:${ref}`
  })
  if (!changed) return null
  const subject = execFileSync('git', ['-C', source, 'show', '-s', '--format=%<(240,trunc)%s', commit],
    { encoding: 'utf8' }).trim()
  return { commit, repoId, origin: url.origin, branch, subject }
}
