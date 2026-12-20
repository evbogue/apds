import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { renderMarkdown, resolveRepoPath } from './markdown.mjs'
import {
  gitEnv, gitOptions, commitDiff, commitFiles, compareCommits, compareDiff, compareFiles, listCommits, listRefs,
  listTree, mergeBase, readBlobBytes, readBlob, readCommit, repositoryName, resolveRefCommit, resolveRevision,
  publishedUpdate, selectedRepositoryById, treeEntryType
} from './repository.mjs'
import { readSyncStatus, requireThat } from './storage.mjs'

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }).end(JSON.stringify(body))
}

const errors = new Map([[400, 'invalid'], [404, 'missing'], [409, 'pending'], [503, 'unavailable']])

function sendError(response, status, message) {
  sendJson(response, status, { error: errors.get(status), message })
}

function readQuery(query, view) {
  // URLSearchParams replaces invalid UTF-8 and accepts stray percent signs.
  // Reject both before decoding the parameters used to identify Git objects.
  decodeURIComponent(query)
  const params = new URLSearchParams(query)
  const viewParams = {
    tree: ['path'], blob: ['path'], diff: ['path'], commits: ['offset'], compare: ['base', 'head', 'path']
  }
  for (const key of params.keys()) {
    requireThat((view === 'compare' ? viewParams.compare.includes(key) : key === 'rev' || viewParams[view]?.includes(key)) &&
      params.getAll(key).length === 1, 'Unexpected or duplicate Git read parameter')
  }
  const path = params.get('path') ?? ''
  requireThat(path.length <= 4096 && !path.includes('\0') &&
    (!path || path.split('/').every(part => part && part !== '.' && part !== '..')) &&
    (!['blob', 'diff'].includes(view) || path), 'Invalid repository path')
  const offset = params.get('offset') ?? '0'
  requireThat(/^\d{1,7}$/.test(offset) && Number(offset) <= 1000000, 'Invalid offset')
  return { path, offset: Number(offset), rev: params.get('rev'), base: params.get('base'), head: params.get('head') }
}

function filePreview(bare, commit, path, gitBase) {
  const blob = readBlob(bare, commit, path)
  if (!blob) return null
  const state = blob.tooLarge ? 'oversized' : blob.binary ? 'binary'
    : blob.truncated ? 'truncated' : blob.size === 0 ? 'empty' : 'text'
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  return {
    state, size: blob.size, text: blob.text ?? null, shownBytes: blob.shownBytes ?? null,
    truncated: Boolean(blob.truncated),
    rawUrl: blob.tooLarge ? null : `${gitBase}/raw/${encoded}?rev=${commit}`
  }
}

function readmeLinks(bare, commit, text) {
  const links = new Map()
  const attempted = new Set()
  const collect = href => {
    if (attempted.size >= 64 || attempted.has(href)) return null
    const resolved = resolveRepoPath('', href, true)
    if (!resolved) return null
    attempted.add(href)
    const type = treeEntryType(bare, commit, resolved.path)
    if (type === 'tree' || type === 'blob') links.set(href, { href, ...resolved, kind: type })
    return null
  }
  renderMarkdown(text, collect, collect)
  return [...links.values()]
}

function readReadme(bare, commit, gitBase) {
  for (const path of ['README.md', 'README.markdown', 'README']) {
    const file = filePreview(bare, commit, path, gitBase)
    if (!file) continue
    const markdown = path !== 'README'
    const links = markdown && file.state === 'text' ? readmeLinks(bare, commit, file.text) : []
    return { path, ...file, links }
  }
  return null
}

const execGit = promisify(execFile)

async function sendBundle(response, bare, ref, commit) {
  const directory = await mkdtemp(join(tmpdir(), 'apds-git-export-'))
  const repository = join(directory, 'export.git')
  const bundle = join(directory, 'revision.bundle')
  const abort = new AbortController()
  const closed = () => abort.abort()
  response.once('close', closed)
  const git = (...args) => execGit('git', [...gitOptions, ...args], {
    env: gitEnv, signal: abort.signal, timeout: 90000
  })
  try {
    await git('init', '--bare', '--template=', '--object-format=sha1', repository)
    await git('-C', repository, 'fetch', '--no-tags', '--no-write-fetch-head', bare, commit + ':' + ref)
    await git('-C', repository, 'symbolic-ref', 'HEAD', ref)
    await git('-C', repository, 'bundle', 'create', '--version=2', bundle, 'HEAD', ref)
    const { stdout } = await git('-C', repository, 'bundle', 'list-heads', bundle)
    const refs = stdout.trim().split('\n')
    requireThat(refs.length === 2 && refs.includes(commit + ' HEAD') && refs.includes(commit + ' ' + ref),
      'Exported bundle ref mismatch')
    const { size } = await stat(bundle)
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(size),
      'Content-Disposition': 'attachment; filename="' + commit + '.bundle"',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    })
    await pipeline(createReadStream(bundle), response)
  } finally {
    response.off('close', closed)
    await rm(directory, { recursive: true, force: true })
  }
}

export async function serveGitRead(root, verified, pathname, query, response, prepared) {
  const route = /^\/api\/git\/([A-Za-z0-9_-]+)\/(overview|tree|blob|refs|commits|commit|diff|compare|bundle)$/.exec(pathname)
  if (!route) {
    sendError(response, 404, 'Repository or Git read view not found')
    return
  }
  const view = route[2]
  let request
  try {
    request = readQuery(query, view)
    requireThat(view !== 'bundle' || /^update:[A-Za-z0-9_-]{43}$/.test(request.rev ?? ''),
      'Bundle export requires a signed update pin')
  } catch {
    sendError(response, 400, 'Invalid Git read parameters')
    return
  }

  try {
    const selected = prepared?.selected ?? await selectedRepositoryById(root, route[1], verified)
    const repoId = selected.repoId
    const repoHash = route[1]
    const { bare, ref } = selected
    const head = resolveRefCommit(bare, ref)
    if (!head) {
      const repository = { id: repoHash, recordId: repoId, owner: selected.owner,
        name: selected.name, ref: selected.ref, updateId: selected.updateId, policyId: selected.policyId,
        policyEpoch: selected.policyEpoch ?? 0, writers: selected.writers ?? [] }
      const path = request.path
      if (view === 'refs') {
        sendJson(response, 200, { repository, revision: { ref, commit: null, empty: true }, path, branches: [], tags: [] })
        return
      }
      if (view === 'overview' || view === 'tree') {
        sendJson(response, 200, { repository, revision: { ref, commit: null, empty: true }, path, entries: [] })
        return
      }
      sendError(response, 404, 'Repository has no commits yet')
      return
    }
    const reachable = commit => commit === head || mergeBase(bare, commit, head) === commit
    const resolvePublished = token => {
      if (token === null) return { ref, commit: head }
      const qualified = /^refs\/(heads|tags)\/([A-Za-z0-9][A-Za-z0-9._/-]*)$/.exec(token)
      if (qualified) {
        const name = qualified[2]
        requireThat(token.length <= 128 && !name.includes('..') && !name.includes('//')
          && !name.endsWith('/') && !name.endsWith('.lock'), 'Invalid ref')
        const commit = resolveRefCommit(bare, token)
        return commit && reachable(commit) ? { ref: token, commit } : null
      }
      const resolved = resolveRevision(bare, token)
      if (!resolved || !reachable(resolved.hash)) return null
      const resolvedRef = resolved.kind === 'commit' ? null
        : `refs/${resolved.kind === 'branch' ? 'heads' : 'tags'}/${resolved.name}`
      return { ref: resolvedRef, commit: resolved.hash }
    }
    let revision, base, target, pinned
    try {
      const match = /^update:([A-Za-z0-9_-]{43})$/.exec(request.rev ?? '')
      if (match) pinned = await publishedUpdate(root, selected, match[1], prepared?.store)
      revision = match ? pinned && resolvePublished(pinned.commit) : resolvePublished(request.rev)
      if (view === 'compare') {
        requireThat(request.base !== null && request.head !== null, 'Missing comparison revision')
        base = resolvePublished(request.base)
        target = resolvePublished(request.head)
      }
    } catch {
      sendError(response, 400, 'Invalid Git revision')
      return
    }
    if (!revision || (view === 'compare' && (!base || !target))) {
      const pending = prepared ? prepared.pending : readSyncStatus(root).lastFailure?.pendingRevision
      if (pending && pending.repoId === repoId && pending.ref === ref &&
          pending.selectedUpdateId === selected.updateId &&
          [request.rev, request.base, request.head].some(token => token &&
            (pending.commit === token || pending.pin === token))) {
        sendError(response, 409, 'Waiting for Git bundle verification')
      } else {
        sendError(response, 404, 'Published revision not found')
      }
      return
    }
    if (view === 'bundle') {
      requireThat(pinned?.ref === ref, 'Signed update does not match the published ref')
      await sendBundle(response, bare, pinned.ref, revision.commit)
      return
    }
    const gitBase = `/git/${repoHash}`
    const { path, offset } = request
    const body = { pinnedUpdate: pinned?.id, repository: { id: repoHash, recordId: repoId, owner: selected.owner,
      name: selected.name, ref: selected.ref, updateId: selected.updateId, policyId: selected.policyId,
      policyEpoch: selected.policyEpoch ?? 0, writers: selected.writers ?? [] }, revision, path }
    if (view === 'refs') {
      const { branches, tags } = listRefs(bare)
      const visible = entry => reachable(entry.commit)
      sendJson(response, 200, { ...body, branches: branches.filter(visible), tags: tags.filter(visible) })
      return
    }
    if (view === 'commits') {
      const commits = listCommits(bare, revision.commit, 51, offset)
      sendJson(response, 200, { ...body, offset, commits: commits.slice(0, 50), hasMore: commits.length > 50 })
      return
    }
    if (view === 'commit' || view === 'diff') {
      const details = readCommit(bare, revision.commit)
      const files = commitFiles(bare, revision.commit)
      if (view === 'commit') {
        sendJson(response, 200, { ...body, details, files })
        return
      }
      const file = files.find(entry => entry.path === path)
      if (!file) {
        sendError(response, 404, 'Changed file not found')
        return
      }
      sendJson(response, 200, { ...body, file, patch: file.binary ? null : commitDiff(bare, revision.commit, path) })
      return
    }
    if (view === 'compare') {
      const comparison = compareFiles(bare, base.commit, target.commit)
      const compared = { ...body, revision: target, base }
      if (path) {
        const file = comparison.files.find(entry => entry.path === path)
        if (!file) {
          sendError(response, 404, 'Changed file not found')
          return
        }
        sendJson(response, 200, { ...compared, file,
          patch: file.binary ? null : compareDiff(bare, base.commit, target.commit, path) })
        return
      }
      const { commits, total } = compareCommits(bare, base.commit, target.commit)
      sendJson(response, 200, { ...compared, commits, totalCommits: total, files: comparison.files,
        totalFiles: comparison.total, truncated: comparison.truncated })
      return
    }
    if (view === 'blob') {
      const file = filePreview(bare, revision.commit, path, gitBase)
      if (!file) {
        sendError(response, 404, 'File not found')
        return
      }
      sendJson(response, 200, { ...body, file })
      return
    }

    const listing = listTree(bare, revision.commit, path)
    if (!listing) {
      if (!path) throw new Error('Cannot list the published repository root')
      sendError(response, 404, 'Directory not found')
      return
    }
    if (view === 'overview') body.readme = readReadme(bare, revision.commit, gitBase)
    sendJson(response, 200, { ...body, ...listing })
  } catch (error) {
    if (response.headersSent || response.destroyed) { response.destroy(); return }
    if (error.conflictingTips) {
      sendJson(response, 409, { error: 'conflict', message: error.message, tips: error.conflictingTips })
      return
    }
    console.error(error.message)
    sendError(response, 503, 'Published Git data unavailable')
  }
}

// Raw file bytes are never served as executable HTML: text types stay
// text/plain, and a sandbox policy neuters anything the browser might
// otherwise run if the URL is opened directly.
function rawContentType(path) {
  const extension = path.split('.').at(-1)?.toLowerCase()
  return {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml'
  }[extension] ??
    (['md', 'markdown', 'txt', 'json', 'css', 'js', 'xml', 'html', 'htm', 'csv'].includes(extension)
      ? 'text/plain; charset=utf-8' : 'application/octet-stream')
}

function serveRaw(response, blob, path) {
  response.writeHead(200, {
    'Content-Type': rawContentType(path), 'Cache-Control': 'no-store',
    'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff'
  }).end(blob.bytes)
}

function parseWebPath(rest) {
  const trimmed = rest.replace(/\/+$/, '')
  if (!trimmed) return ''
  const segments = []
  for (const raw of trimmed.split('/')) {
    let segment
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (!segment || segment === '.' || segment === '..' ||
      segment.includes('/') || segment.includes('\0')) return null
    segments.push(segment)
  }
  return segments.join('/')
}

// Scoped byte URLs stay available to Wiredove and existing download links.
export function matchRawRoute(pathname) {
  const scoped = /^\/git\/([A-Za-z0-9_-]+)(?:\/commit\/([0-9a-f]{40}))?\/raw\/(.+)$/.exec(pathname)
  if (!scoped) return null
  return { repoHash: scoped[1], commit: scoped[2], path: parseWebPath(scoped[3]) }
}

export function serveSelectedRaw(selected, route, query, response) {
  let commit = route.commit
  if (!commit) {
    const rev = new URLSearchParams(query).get('rev')
    try {
      commit = rev === null ? resolveRefCommit(selected.bare, selected.ref)
        : resolveRevision(selected.bare, rev)?.hash
    } catch {
      response.writeHead(400).end('Invalid revision\n')
      return
    }
  }
  const blob = commit && route.path && readBlobBytes(selected.bare, commit, route.path)
  if (!blob) response.writeHead(404).end('File not found\n')
  else if (blob.tooLarge) response.writeHead(413).end('File is too large to download\n')
  else serveRaw(response, blob, route.path)
}
