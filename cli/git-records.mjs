// Signed Git records as Wiredove messages: YAML front matter carrying the
// Git fields, in the same ANProto envelope as social posts. JSON content
// is rejected everywhere: readers accept only Wiredove messages. The
// signed content of a Git update names the AndFS bundle blob the update
// requires; materializing an update fetches that blob before serving.
import { decodeHash, requireThat } from './core.mjs'
import { fullBundleFormat, incrementalBundleFormat } from './git-bundles.mjs'
import { createMessage, hasFrontMatter, parseFrontMatter, readMessage } from './wiredove-content.mjs'

export const gitRecordTypes = ['git-repo', 'git-writers', 'git-update', 'git-push-receipt', 'git-push', 'git-merge-proposal']

export function isGitRecordType(type) {
  return gitRecordTypes.includes(type)
}

export async function peekRecordType(content) {
  if (!hasFrontMatter(content)) return null
  const parsed = await parseFrontMatter(content)
  return typeof parsed?.type === 'string' ? parsed.type : null
}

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

const isCommit = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
const isRef = value => {
  if (typeof value !== 'string' || !value.startsWith('refs/heads/') || value.length > 1024) return false
  const name = value.slice('refs/heads/'.length)
  return Boolean(name) && !/[\x00-\x20~^:?*[\\\]]/.test(name) && !name.includes('..') &&
    !name.includes('@{') && !name.includes('//') && !name.endsWith('/') && !name.endsWith('.') &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && !part.endsWith('.lock'))
}

function validateRepoRef(repo) {
  requireThat(repo && typeof repo === 'object' && repo.format === 'anproto' && isHash(repo.id),
    'Invalid repository reference')
}

// A pinned head: repo + exact signed update + commit. Fork anchors and
// merge proposals pin heads this way; neither moves any ref by itself.
function validatePinnedHead(head) {
  requireThat(head && typeof head === 'object' && head.format === 'anproto' &&
    isHash(head.id) && isHash(head.update) && isCommit(head.commit),
  'Invalid pinned repository head')
}

function validateBundle(fields) {
  const { bundle } = fields
  requireThat(bundle && typeof bundle === 'object' && isBundleId(bundle.id) &&
    (bundle.format === fullBundleFormat || bundle.format === incrementalBundleFormat),
  'Invalid bundle reference')
  if (bundle.format === fullBundleFormat) {
    requireThat(bundle.baseCommit === undefined, 'Full bundles cannot name a prerequisite')
  } else {
    requireThat(isCommit(bundle.baseCommit) && bundle.baseCommit !== fields.commit &&
      isHash(fields.previous) && fields.mergeParents === undefined && fields.proposal === undefined,
    'Incremental bundles need one signed predecessor and prerequisite commit')
  }
}

function validateFields(fields) {
  requireThat(fields?.anbot === 1 && typeof fields.type === 'string', 'Expected a Git record')
  if (fields.authorPrevious !== undefined) requireThat(isHash(fields.authorPrevious), 'Invalid Git author predecessor')
  switch (fields.type) {
    case 'git-repo':
      requireThat(typeof fields.name === 'string' &&
        (fields.defaultRef === undefined || isRef(fields.defaultRef)), 'Invalid repository record')
      if (fields.forkOf !== undefined) validatePinnedHead(fields.forkOf)
      break
    case 'git-merge-proposal':
      // Pins both heads; advances nothing. The upstream owner accepts
      // with a separate git-update referencing this proposal by ID.
      validatePinnedHead(fields.upstream)
      validatePinnedHead(fields.fork)
      requireThat(isRef(fields.ref) && fields.upstream.id !== fields.fork.id &&
        fields.upstream.update !== fields.fork.update, 'Invalid Git merge proposal')
      break
    case 'git-writers':
      validateRepoRef(fields.repo)
      requireThat(Number.isSafeInteger(fields.epoch) && fields.epoch > 0 &&
        (fields.epoch === 1 ? (fields.previousPolicy ?? null) === null : isHash(fields.previousPolicy)) &&
        isHash(fields.base) && isRef(fields.ref) &&
        Array.isArray(fields.writers) && fields.writers.length <= 128 &&
        fields.writers.every(isHash) && new Set(fields.writers).size === fields.writers.length,
      'Invalid Git writer policy')
      break
    case 'git-update':
      validateRepoRef(fields.repo)
      requireThat(isRef(fields.ref) && fields.objectFormat === 'sha1' && isCommit(fields.commit),
        'Invalid Git update')
      validateBundle(fields)
      requireThat(fields.policy === undefined || isHash(fields.policy),
        'Invalid update policy')
      requireThat(fields.mergeParents === undefined || (isHash(fields.previous) && Array.isArray(fields.mergeParents) &&
        fields.mergeParents.length > 0 && fields.mergeParents.length <= 8 && fields.mergeParents.every(isHash) &&
        new Set([fields.previous, ...fields.mergeParents]).size === fields.mergeParents.length + 1),
        'Invalid Git merge parents')
      requireThat(fields.proposal === undefined || (isHash(fields.proposal) &&
        isHash(fields.previous) && fields.mergeParents === undefined), 'Invalid accepted Git proposal')
      requireThat(fields.previous === undefined || fields.previous === null || isHash(fields.previous),
        'Invalid previous record')
      requireThat(fields.pushId === undefined || fields.pushId === null || isHash(fields.pushId),
        'Invalid push receipt reference')
      break
    case 'git-push-receipt':
      validateRepoRef(fields.repo)
      requireThat(fields.announcement && typeof fields.announcement === 'object' &&
        typeof fields.announcement.id === 'string' && typeof fields.announcement.signature === 'string' &&
        typeof fields.announcement.content === 'string', 'Invalid push announcement')
      requireThat(Number.isSafeInteger(fields.count) && fields.count > 0 && Array.isArray(fields.commits) &&
        fields.commits.length === Math.min(fields.count, 20) && fields.commits.every(item =>
          isCommit(item?.hash) && typeof item.subject === 'string'), 'Invalid Git push receipt')
      break
    case 'git-push':
      requireThat(isHash(fields.repoId) && isRef(fields.ref) && isCommit(fields.commit),
        'Invalid push announcement')
      break
    default:
      requireThat(false, 'Expected a Git record')
  }
  return fields
}

export async function createGitRecord(identity, fields, body = '', { name, image } = {}) {
  validateFields(fields)
  // Git clients use a repository record's name as the repository label.
  const attribution = fields.type === 'git-repo' ? { authorName: name } : { name }
  return createMessage(identity, { ...attribution, image, ...fields }, body)
}

export async function verifyGitRecord(record, author) {
  const { parsed, ...message } = await readMessage(record)
  requireThat(record.signature?.slice(0, 44) === author, 'Record author mismatch')
  return { ...message, body: validateFields(parsed) }
}

export async function verifyPushAnnouncement(record, author, repoId) {
  const { id, timestamp, body } = await verifyGitRecord(record, author)
  requireThat(body.type === 'git-push' && body.repoId === repoId, 'Invalid push announcement')
  return { id, author, timestamp, ref: body.ref, commit: body.commit }
}

export async function verifyPushReceipt({ announcement, count, commits }, repoId) {
  requireThat(Number.isSafeInteger(count) && count > 0 && Array.isArray(commits) &&
    commits.length === Math.min(count, 20) && commits.every(item =>
      isCommit(item?.hash) && typeof item.subject === 'string'), 'Invalid Git push receipt')
  const author = announcement?.signature?.slice(0, 44)
  return verifyPushAnnouncement(announcement, author, repoId)
}
