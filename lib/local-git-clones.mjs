import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { selectedRepositoryById } from '../cli/repository.mjs'
import { serveGitRead, matchRawRoute, serveSelectedRaw } from '../cli/git-read-http.mjs'
import { serveGit } from '../cli/git-http-backend.mjs'
import { requireThat, utf8Encode } from '../cli/core.mjs'

const interval = 2000

// One bounded loop for all configured repositories. APDS gossip is responsible
// for replication. The HTTP path never starts sync or materializes a bundle.
export function localGitClones({ dataDir, repositories, records, blocks, recordReset, wantGit }) {
  const cache = join(dataDir, 'git-clone-cache')
  mkdirSync(cache, { mode: 0o700, recursive: true })
  const root = mkdtempSync(join(cache, 'relay-'))
  const states = new Map(repositories.map(repo => [repo, { verified: new Map(), retired: new Set() }]))
  const historyStore = {
    async getRecord(id) {
      const record = await records.readGitEnvelope(id)
      return record && utf8Encode(JSON.stringify(record))
    }
  }
  const leases = new Map()
  let timer, stopped = false
  let running = Promise.resolve()

  function prune(state) {
    for (const [key, bare] of state.verified) {
      if (bare === state.current?.bare || bare === state.previous?.bare) continue
      state.verified.delete(key)
      state.retired.add(bare)
    }
    for (const bare of state.retired) {
      if (leases.has(bare)) continue
      rmSync(dirname(bare), { recursive: true, force: true })
      state.retired.delete(bare)
    }
  }

  async function refresh(repo, state) {
    const reset = recordReset()
    if (state.reset !== reset) {
      wantGit?.(repo, null)
      state.current = state.previous = undefined
      state.version = undefined
      state.retryAt = 0
      state.missingHash = undefined
      state.pending = undefined
      state.conflict = false
      state.reset = reset
      prune(state)
    }
    const snapshot = await records.gitSnapshot(repo)
    if (snapshot.version === state.version) {
      if (state.missingHash) {
        try { if (!blocks.readLocal(state.missingHash)) return } catch { /* Reverify and reject corruption. */ }
      } else if (!state.retryAt || Date.now() < state.retryAt) return
    }
    state.version = snapshot.version
    state.retryAt = 0
    state.missingHash = undefined
    if (!snapshot.ids.length) return
    let missingHash
    const store = {
      ...historyStore,
      async *gitRecords() {
        for (const id of snapshot.ids) {
          const record = await records.readGitEnvelope(id)
          requireThat(record, 'Local Git record temporarily unavailable')
          yield record
        }
      },
      async getBlock(hash, limit) {
        const bytes = blocks.readLocal(hash)
        if (!bytes) {
          // AndFS normalizes failed lookups; track actual absence separately
          // from corrupt or invalid bytes.
          missingHash = hash
          return undefined
        }
        requireThat(bytes.length <= limit, 'Local Git block exceeds size limit')
        return bytes
      }
    }
    try {
      const selected = await selectedRepositoryById(root, repo, state.verified, { store, allowFallback: false })
      if (reset !== recordReset()) return
      if (state.current?.bare !== selected.bare) state.previous = state.current
      state.current = selected
      state.pending = undefined
      state.conflict = false
    } catch (error) {
      state.conflict = Boolean(error.conflictingTips || error.nonFastForward)
      // A missing block may leave an older tip available, but never serve
      // through a changed policy, rejected history, or conflicting tips.
      if (!missingHash || error.gitPolicyId !== state.current?.policyId) {
        state.current = state.previous = undefined
      }
      state.pending = undefined
      if (missingHash) {
        if (error.gitManifests && wantGit) wantGit(repo, error.gitManifests)
        else blocks.enqueueBlock?.(missingHash)
        state.pending = error.gitPending
      }
      state.missingHash = missingHash
      // Fixed signed histories cannot heal on a timer. A new inventory
      // version or reset still re-enters verification.
      state.retryAt = state.conflict ? 0 : Date.now() + 5000
    } finally {
      if (!missingHash) wantGit?.(repo, null)
      prune(state)
    }
  }

  function start() {
    if (stopped || timer) return
    timer = setTimeout(() => {
      timer = undefined
      running = (async () => {
        for (const [repo, state] of states) {
          if (stopped) break
          try { await refresh(repo, state) }
          catch (error) { console.error('[local Git clone] refresh failed:', error.message) }
        }
      })().finally(start)
    }, interval)
    timer.unref()
  }

  // Read only already verified snapshots. Hold the repository across async
  // history lookups and bundle exports, even if a new selection replaces it.
  function lease(state, bare) {
    leases.set(bare, (leases.get(bare) ?? 0) + 1)
    return () => {
      const count = leases.get(bare)
      if (count > 1) leases.set(bare, count - 1)
      else leases.delete(bare)
      prune(state)
    }
  }

  async function browse(request, response, url) {
    if (!['GET', 'HEAD'].includes(request.method)) return false
    const raw = matchRawRoute(url.pathname)
    const repo = raw?.repoHash ?? /^\/api\/git\/([A-Za-z0-9_-]{43})\//.exec(url.pathname)?.[1]
    const state = states.get(repo)
    if (!state) return false
    const selected = state.reset === recordReset() && state.current
    if (!selected) {
      const conflict = state.reset === recordReset() && state.conflict
      response.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ error: conflict ? 'conflict' : 'pending' }))
      return true
    }
    const release = lease(state, selected.bare)
    try {
      const query = url.search.slice(1)
      if (raw) serveSelectedRaw(selected, raw, query, response)
      else {
        const pending = state.pending && { repoId: selected.repoId, ref: selected.ref,
          selectedUpdateId: selected.updateId, commit: state.pending.commit,
          pin: 'update:' + Buffer.from(state.pending.updateId, 'base64').toString('base64url') }
        await serveGitRead(root, state.verified, url.pathname, query, response, { selected, store: historyStore, pending })
      }
      return true
    } finally { release() }
  }

  function handle(request, response, url) {
    const route = /^\/git\/([A-Za-z0-9_-]{43})\.git(\/info\/refs|\/git-upload-pack)$/.exec(url.pathname)
    const state = route && states.get(route[1])
    if (!state) return false
    const endpoint = route[2]
    const read = (request.method === 'GET' && endpoint === '/info/refs' && url.search === '?service=git-upload-pack') ||
      (request.method === 'POST' && endpoint === '/git-upload-pack' && url.search === '')
    if (!read) {
      response.writeHead(404).end('Unknown Git endpoint\n')
      return true
    }
    const selected = state.reset === recordReset() && state.current
    if (!selected) {
      const conflict = state.reset === recordReset() && state.conflict
      response.writeHead(conflict ? 409 : 503, { 'Cache-Control': 'no-store', ...(conflict ? {} : { 'Retry-After': '5' }) })
        .end(conflict ? 'Conflicting signed Git history\n' : 'Git repository is not ready locally\n')
      return true
    }
    const { bare } = selected
    const child = serveGit(request, response, bare, endpoint, url.search.slice(1))
    child.once('close', lease(state, bare))
    return true
  }

  return {
    start, handle, browse,
    stop() {
      stopped = true
      clearTimeout(timer)
    },
    async close() {
      await running
      rmSync(root, { recursive: true, force: true })
    }
  }
}
