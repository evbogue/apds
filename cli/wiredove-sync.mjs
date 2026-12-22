import { readRecordSyncPage } from '../lib/record-sync.js'
import { base64Encode, decodeHash, requireThat, sha256, utf8Encode, verifyContentRecord } from './core.mjs'
import { verifyWiredoveRecord } from './social.mjs'

export const hashString = async text => base64Encode(await sha256(utf8Encode(text)))

export function signedContentHash(signature) {
  if (typeof signature !== 'string' || signature.length !== 208) return undefined
  try {
    decodeHash(signature.slice(0, 44), 32)
    const proof = decodeHash(signature.slice(44), 121)
    const payload = new TextDecoder().decode(proof.subarray(64))
    if (!/^\d{13}[A-Za-z0-9+/]{43}=$/.test(payload)) return undefined
    return payload.slice(13)
  } catch {
    return undefined
  }
}

const maxResponseBytes = 16 * 1024 * 1024
const maxPages = 1000
const maxLookups = 2000

async function messagesFrom(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) })
  requireThat(response.ok, `Wiredove relay returned HTTP ${response.status}`)
  let size = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  for await (const chunk of response.body) {
    size += chunk.length
    requireThat(size <= maxResponseBytes, 'Wiredove response exceeds its allowed size')
    text += decoder.decode(chunk, { stream: true })
  }
  const body = JSON.parse(text + decoder.decode())
  requireThat(Array.isArray(body?.messages) && body.messages.every(value => typeof value === 'string'),
    'Invalid Wiredove gossip response')
  return body
}

export async function gossip(origin, value) {
  const { messages } = await messagesFrom(new URL('/gossip', origin), {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: value
  })
  return messages
}

export async function sendWiredove(origin, record, beforeSubmit) {
  const post = await verifyWiredoveRecord(record)
  if (post.media?.length) {
    requireThat(beforeSubmit, 'Upload the referenced attachments before submitting')
    await beforeSubmit(post)
  }
  const response = await fetch(new URL('/api/application', origin), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(record), redirect: 'error', signal: AbortSignal.timeout(15000)
  })
  if (response.ok) {
    const receipt = await response.json()
    requireThat(receipt.id === record.id && receipt.saved === true, 'APDS did not confirm the exact record')
    return
  }
  // Older gossip-only relays still accept text records.
  requireThat(!post.media?.length && [404, 405].includes(response.status),
    `APDS post submission failed (HTTP ${response.status})`)
  await response.body?.cancel()
  await gossip(origin, record.content)
  await gossip(origin, record.signature)
  requireThat((await gossip(origin, record.id)).includes(record.signature),
    'Wiredove relay has not confirmed the signature')
}

export async function pullWiredove(store, origin, { since, follows, admit } = {}) {
  requireThat(since === undefined || since === 0 || /^[0-9a-f-]{36}:\d+$/.test(since), 'Invalid starting APDS cursor')
  let cursor = since || undefined
  const attempted = new Set()
  const gaps = new Set()
  let posts = 0
  let lookups = 0

  async function request(params) {
    const url = new URL('/records/sync', origin)
    url.search = params
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) })
    requireThat(response.ok, 'APDS record sync failed: HTTP ' + response.status)
    let size = 0
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let text = ''
    for await (const chunk of response.body) {
      size += chunk.length
      requireThat(size <= maxResponseBytes, 'APDS response exceeds its allowed size')
      text += decoder.decode(chunk, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  }

  async function accept(record, author = record.signature.slice(0, 44)) {
    if (follows && !follows.has(author)) return
    await verifyContentRecord(record, author)
    let post
    try { post = await verifyWiredoveRecord(record) } catch { return }
    await admit?.(post)
    if (await store.putPost(record.id, utf8Encode(JSON.stringify(record)))) posts++
    return post
  }

  async function ancestors(post) {
    while (post?.previous) {
      const id = post.previous
      const key = post.author + id
      if (attempted.has(key)) return
      attempted.add(key)
      const held = await store.getPost(id)
      if (held) {
        const record = JSON.parse(new TextDecoder().decode(held))
        const parent = await verifyWiredoveRecord(record)
        post = parent.id === id && parent.author === post.author ? parent : undefined
      } else {
        const author = post.author
        requireThat(++lookups <= maxLookups, 'APDS lookup limit exceeded')
        const { records } = await request(new URLSearchParams({ id }))
        requireThat(Array.isArray(records) && records.length <= 1, 'Invalid exact record response')
        post = records[0]?.id === id ? await accept(records[0], author) : undefined
      }
      if (!post) gaps.add(id)
    }
  }

  for (let count = 0; count < maxPages; count++) {
    const page = await readRecordSyncPage(request, cursor)
    for (const record of page.records) {
      const post = await accept(record)
      if (post) {
        gaps.delete(record.id)
        await ancestors(post)
      }
    }
    cursor = page.cursor
    if (!page.more) return { posts, nextSince: cursor, gaps: [...gaps] }
  }
  throw Error('APDS record sync page limit exceeded')
}
