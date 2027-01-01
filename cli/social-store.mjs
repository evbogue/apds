import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { peekRecordType, verifyGitRecord } from './git-records.mjs'
import { authorHead } from './wiredove-content.mjs'
import { createPost, verifyPost, verifySocialRecord } from './social.mjs'
import { createFsStore, listVerifiedPosts, parseJson, persist, readOptional, recordPath, requireThat, syncDirectory } from './storage.mjs'

export async function publishingContext(root, author, replyTo, { publicFeed } = {}) {
  const feed = publicFeed ?? await signedAuthorMessages(root, author, replyTo)
  const local = await readLocalAuthorRecords(root, author)
  const context = [...new Map([...feed, ...local].map(post => [post.id, post])).values()]
  return { previous: authorHead(context, author)?.id, ...signedProfile(context, author),
    replyAuthor: feed.find(post => post.id === replyTo)?.author }
}

function signedProfile(posts, author) {
  const authored = posts.filter(post => post.author === author && post.wiredove)
    .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return {
    name: authored.find(post => typeof post.name === 'string')?.name,
    image: authored.find(post => typeof post.image === 'string')?.image
  }
}

// Git updates predate a separate author link. Their top-level previous
// belongs to the repository DAG, so never treat it as a social predecessor.
async function signedAuthorMessages(root, author, replyTo) {
  const messages = []
  for await (const record of createFsStore(root).publicRecords()) {
    if (!record.signature?.startsWith(author) && record.id !== replyTo) continue
    try {
      if (await peekRecordType(record.content) === 'git-update') {
        const update = await verifyGitRecord(record, author)
        if (update.body.type !== 'git-update') continue
        messages.push({ ...update, previous: update.body.authorPrevious,
          name: update.body.name, image: update.body.image })
      } else {
        messages.push(await verifySocialRecord(record))
      }
    } catch { /* Ignore unverified and unrelated inventory records. */ }
  }
  return messages
}

export async function publishingProfile(root, author) {
  const { previous, name, image } = await publishingContext(root, author)
  return { authorPrevious: previous, name, image }
}

async function composePost(root, identity, text, replyTo) {
  return createPost(identity, text, replyTo, undefined,
    await publishingContext(root, identity.author, replyTo))
}

export async function publishPost(root, identity, text, replyTo) {
  const record = await composePost(root, identity, text, replyTo)
  await storePost(root, record)
  return record.id
}

export async function stageTextPost(root, identity, text, replyTo) {
  const record = await composePost(root, identity, text, replyTo)
  await stagePost(root, record)
  return record.id
}

export async function storePost(root, record) {
  return createFsStore(root).putPost(record.id, Buffer.from(JSON.stringify(record)))
}

export async function stagePost(root, record) {
  await verifySocialRecord(record)
  const directory = join(root, 'post-outbox')
  mkdirSync(directory, { mode: 0o700, recursive: true })
  syncDirectory(root)
  const bytes = Buffer.from(JSON.stringify(record))
  const key = recordPath(record.id)
  if (persist(directory, key, bytes)) return
  requireThat(readOptional(join(directory, key))?.equals(bytes), 'Staged post does not match its record ID')
}

export function readStagedPost(root, id) {
  const key = recordPath(id)
  return readOptional(join(root, 'post-outbox', key)) ?? readOptional(join(root, 'posts', key))
}

export async function submitPost(root, identity, id, url, upload) {
  const bytes = readStagedPost(root, id) ?? await createFsStore(root).getPost(id)
  requireThat(bytes, 'Local post not found')
  const record = parseJson(bytes)
  const post = await verifyPost(record)
  requireThat(post.id === id && post.author === identity.author, 'Post must be signed by this identity')
  if (upload) await upload(record, post)
  const endpoint = new URL('/posts', url.origin)
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bytes,
    redirect: 'error', signal: AbortSignal.timeout(15000)
  })
  requireThat(response.ok, `Post submission failed (HTTP ${response.status})`)
  const result = await response.json()
  requireThat(result.id === id, 'Server returned the wrong post ID')
  return response.status === 202 ? 'pending' : 'published'
}

export async function readFeed(root) {
  const records = await listVerifiedPosts(root)
  return records.map(({ post }) => post)
    .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? -1 : 1))
}

// Legacy local records can supply an author predecessor without importing them.
async function readLocalAuthorRecords(root, author) {
  const posts = []
  for (const name of ['posts', 'post-outbox']) {
    const directory = join(root, name)
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^[A-Za-z0-9_-]{43}$/.test(entry.name)) continue
      const record = parseJson(readFileSync(join(directory, entry.name)))
      if (!record.signature?.startsWith(author)) continue
      const post = await verifySocialRecord(record)
      requireThat(recordPath(post.id) === entry.name, 'Post file does not match its record ID')
      posts.push(post)
    }
  }
  return posts
}
