// Signed upload authorizations as Wiredove messages: YAML front matter
// carrying the grant fields, in the same ANProto envelope as posts and
// Git records. JSON content is rejected everywhere, including
// authorizations: readers accept only Wiredove messages.
import { decodeHash, requireThat } from './core.mjs'
import { createMessage, hasFrontMatter, parseFrontMatter, readMessage } from './wiredove-content.mjs'

function isHash(value) {
  if (typeof value !== 'string') return false
  try {
    decodeHash(value, 32)
    return true
  } catch {
    return false
  }
}

function isBundleId(value) {
  if (typeof value !== 'string') return false
  try {
    decodeHash(value, 32, true)
    return true
  } catch {
    return false
  }
}

function validateFields(fields) {
  requireThat(fields?.anbot === 1 && fields.type === 'andfs-upload-v1', 'Expected an upload grant')
  requireThat(typeof fields.origin === 'string' && fields.origin.length > 0, 'Invalid grant origin')
  requireThat(isHash(fields.postId), 'Invalid grant post')
  requireThat(isBundleId(fields.manifest), 'Invalid grant manifest')
  requireThat(Number.isSafeInteger(fields.size) && fields.size > 0, 'Invalid grant size')
  requireThat(typeof fields.mime === 'string' && fields.mime.length > 0, 'Invalid grant media type')
  requireThat(fields.purpose === undefined || fields.purpose === 'post-media', 'Invalid grant purpose')
  return fields
}

export async function createUploadGrant(identity, fields) {
  validateFields(fields)
  return createMessage(identity, fields, '')
}

export async function verifyUploadGrant(record, author) {
  const { parsed, ...message } = await readMessage(record)
  requireThat(record.signature?.slice(0, 44) === author, 'Record author mismatch')
  return { ...message, body: validateFields(parsed) }
}

export async function peekGrantPurpose(content) {
  if (!hasFrontMatter(content)) return null
  const parsed = await parseFrontMatter(content)
  if (parsed?.type !== 'andfs-upload-v1') return null
  return typeof parsed.purpose === 'string' ? parsed.purpose : null
}
