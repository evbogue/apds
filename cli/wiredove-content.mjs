import { createContentRecord, decodeHash, requireThat, verifyContentRecord } from './core.mjs'
import { yaml } from './vendor/apds/yaml.js'
import { authorHead } from './author-head.js'

export { authorHead }

export const hasFrontMatter = content => /^---\r?\n/.test(content ?? '')

export async function parseFrontMatter(content) {
  return yaml.parse(content)
}

export async function createMessage(identity, metadata, text) {
  const content = await yaml.create(Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => value !== undefined && value !== null)
  ), text)
  return createContentRecord(identity, content)
}

export async function readMessage(record) {
  const author = record.signature?.slice(0, 44)
  const { timestamp, contentHash } = await verifyContentRecord(record, author)
  requireThat(timestamp <= Date.now() + 300000, 'Message timestamp is in the future')
  requireThat(!record.content.trimStart().startsWith('{'), 'Expected Wiredove social content')
  const parsed = await yaml.parse(record.content)
  requireThat(typeof parsed.body === 'string' &&
    (!hasFrontMatter(record.content) || parsed.body !== record.content), 'Invalid Wiredove front matter')
  for (const id of [parsed.previous, parsed.reply ?? parsed.replyHash, parsed.replyto, parsed.edit]) {
    if (id != null) decodeHash(id, 32)
  }
  return { id: record.id, author, timestamp, contentHash, parsed, wiredove: true,
    previous: parsed.previous ?? null }
}

export function isProfileMessage({ parsed }) {
  return !parsed.body.trim() && !parsed.reply && !parsed.replyHash && !parsed.replyto &&
    !parsed.replyTo && !parsed.edit && !parsed.andfs && !parsed.blob && !parsed.type &&
    (['name', 'image', 'bio', 'background'].some(key => typeof parsed[key] === 'string') ||
      Array.isArray(parsed.links))
}
