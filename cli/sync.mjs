// Isomorphic pull client: sync signed records and AndFS blocks from a peer
// over HTTP or a supplied replication transport, verify everything before storing, and advance the selection
// only after the bundle verifies.
//
// pull(store, baseUrl, { verifyBundle }) fetches the peer's poll pages,
// verifies each record envelope and content before storing it, follows the
// repository's update chain back until it reaches updates already held,
// fetches the missing manifests and chunks the selected head needs, and calls
// verifyBundle before writing the selection. That is its newest full bundle
// plus later increments: older full bundles repeat the same Git history, so
// they stay with the peer. options.pinnedUpdate also fetches one older update.
// The default verifyBundle reassembles the bundle from the store and verifies
// its size; Node passes a hook that runs the Git materialize path. Partial failure never advances
// the selection. Re-pulling is a no-op: records and blocks already held
// are skipped.
//
// Poll records that are social posts are verified with verifySocialRecord
// and stored through the store's post operations. Posts have no chain, no
// blocks, and no effect on bundle verification or selection advancement:
// a pull that brings only new posts still stores them, and a re-pull
// stores nothing twice.
//
// A caller may pass options.follows, a Set of author keys: only posts
// whose verified author is in the set are stored. Git records are never
// filtered. The filter applies after verification, and a null or absent
// set stores every post, as before. The list itself stays with the
// caller: it is never sent to the peer or stored with the records.
//
// A caller may pass options.resumeCursor, the stored poll cursor for
// this peer (SYNC_IMPLEMENTATION_WORK_ORDER.md §4): the pull starts
// there instead of the beginning, and the result carries the last usable
// non-null nextSince seen (nextSince) plus whether the peer rejected the
// stored cursor and the pull fell back once to a full replay
// (cursorReplay). The cursor is efficiency only: a missing or deleted
// cursor means a full re-page, and deduplication by record ID stays as
// the backstop. The peer URL is the node origin; a clone URL works too,
// since only its origin is used.

import {
  chunkSize, concat, decodeHash, envelopeTimestamp, maxManifest, parseJson, recordAuthor, recordPath,
  requireThat, utf8Decode, utf8Encode, validateManifest, verifyBlock
} from './core.mjs'
import { isGitRecordType, peekRecordType, verifyGitRecord } from './git-records.mjs'
import { bundlePayloadPlan, fullBundleFormat, incrementalBundleFormat } from './git-bundles.mjs'
import { checkConflictingTips, chooseWriterPolicy, readAuthorizedUpdate, readSignedGitRecord, updateParents, verifyMergeProposal, walkWriterEpoch, writerAllowed } from './git-writers.mjs'
import { verifySocialRecord } from './social.mjs'
import { readRecordSyncPage } from '../lib/record-sync.js'
import { findGaps } from './chain.mjs'

const maxPages = 1000
const maxPollBytes = 8 * 1024 * 1024
const requestTimeout = 30000
// Discovery bounds (SYNC_IMPLEMENTATION_WORK_ORDER.md §3), each named so a
// tripped limit is reported as incomplete work, not complete history.
const maxHeadsPages = 100
const maxDiscoveryPosts = 1000
const maxChainDepth = 10000

async function fetchChecked(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(requestTimeout) })
  if (!response.ok) {
    const error = new Error(`Sync request failed with status ${response.status}`)
    error.status = response.status
    throw error
  }
  return response
}

async function fetchRecordSync(base, params) {
  const response = await fetchChecked(`${base}/records/sync?${params}`)
  const ids = params.getAll('id')
  // A single 2 MiB envelope can grow up to sixfold under JSON escaping.
  // For larger batches, cap memory and retry as separate smaller reads.
  const limit = ids.length === 1 ? 16 * 1024 * 1024 : maxPollBytes
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) break
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (size <= limit) return parseJson(text + decoder.decode())
  requireThat(ids.length > 1, 'APDS sync response too large')
  const mid = Math.ceil(ids.length / 2)
  const left = await fetchRecordSync(base, new URLSearchParams(ids.slice(0, mid).map(id => ['id', id])))
  const right = await fetchRecordSync(base, new URLSearchParams(ids.slice(mid).map(id => ['id', id])))
  requireThat(Array.isArray(left.records) && Array.isArray(right.records), 'Invalid exact record response')
  return { records: [...left.records, ...right.records] }
}

function parsePoll(text) {
  requireThat(text.length <= maxPollBytes, 'Poll response too large')
  const body = parseJson(text)
  requireThat(body && typeof body === 'object' && Array.isArray(body.records) &&
    (body.nextSince === null || typeof body.nextSince === 'string'), 'Invalid poll response')
  return body
}

async function fetchBlock(base, hash) {
  return new Uint8Array(await (await fetchChecked(`${base}/blocks/${hash}`)).arrayBuffer())
}

// Reassemble a bundle from blocks held in the store, verifying the manifest
// structure, each chunk hash and length, and the reconstructed size.
export async function reassembleBundle(store, bundleId) {
  const manifestBytes = await store.getBlock(bundleId, maxManifest)
  requireThat(manifestBytes, 'Missing AndFS block')
  requireThat(await verifyBlock(manifestBytes, bundleId), 'Corrupt AndFS block')
  const manifest = validateManifest(manifestBytes)
  const parts = []
  let remaining = manifest.size
  for (const hash of manifest.chunks) {
    const expected = Math.min(chunkSize, remaining)
    const chunk = await store.getBlock(hash, expected)
    requireThat(chunk, 'Missing AndFS block')
    requireThat(chunk.length === expected, 'Unexpected AndFS chunk length')
    requireThat(await verifyBlock(chunk, hash), 'Corrupt AndFS block')
    parts.push(chunk)
    remaining -= chunk.length
  }
  requireThat(remaining === 0, 'Unexpected AndFS file size')
  return concat(...parts)
}

function isGitRepo(body) {
  return body?.anbot === 1 && body.type === 'git-repo' && typeof body.name === 'string'
}

function belongsToRepo(body, repoId) {
  return body?.repo?.id === repoId
}

function isGitUpdate(body, repoId, supportsIncremental) {
  return body?.anbot === 1 && body.type === 'git-update' &&
    body.repo?.format === 'anproto' && body.repo.id === repoId &&
    typeof body.ref === 'string' && typeof body.commit === 'string' &&
    (body.bundle?.format === fullBundleFormat ||
      (supportsIncremental && body.bundle?.format === incrementalBundleFormat)) &&
    typeof body.bundle.id === 'string' &&
    (body.previous === undefined || body.previous === null || typeof body.previous === 'string')
}

export async function pull(store, baseUrl, options = {}) {
  const base = baseUrl?.replace(/\/+$/, '')
  const { transport, expectedRepo, releaseRevision, pinnedUpdate } = options
  // The block verifier alone cannot prove a prerequisite is present and
  // cleanly applied. Do not let a browser/block-only caller opt in.
  const supportsIncremental = options.verifyIncrementalBundles === true &&
    typeof options.verifyBundle === 'function'
  const readPoll = transport ? async cursor => {
    const bytes = await transport.poll(cursor)
    requireThat(bytes instanceof Uint8Array && bytes.byteLength <= maxPollBytes, 'Invalid poll response')
    return parsePoll(utf8Decode(bytes))
  } : async cursor => {
    const page = await readRecordSyncPage(params => fetchRecordSync(base, params), cursor)
    return {
      records: page.records,
      nextSince: page.records.length || page.reset || !cursor ? page.cursor : null,
      more: page.more,
      reset: page.reset,
    }
  }
  const readBlock = transport ? async hash => {
    const bytes = await transport.block(hash)
    requireThat(bytes instanceof Uint8Array, 'Invalid AndFS block response')
    return bytes
  } : hash => fetchBlock(base, hash)
  requireThat(!options.follows || typeof options.follows.has === 'function',
    'Invalid follows option')

  // The local selection is read before polling: bootstrap with no local
  // selection requires a full replay, so a stored cursor is only usable
  // once a selection exists.
  const previous = await store.getSelection()
  const startCursor = previous ? (options.resumeCursor ?? null) : null

  // Page through the poll from the starting cursor, tracking the last
  // usable non-null nextSince seen. An empty terminal page preserves
  // the prior usable cursor: nextSince stays null when nothing new
  // arrived. If the peer rejects a stored cursor (400), fall back once
  // to a full replay from the beginning.
  async function fetchVerified() {
    const run = async start => {
      const found = []
      let cursor = start
      let nextSince = null
      let replayed = false
      for (let page = 0; page < maxPages; page++) {
        const body = await readPoll(cursor)
        replayed ||= Boolean(body.reset)
        for (const record of body.records) {
          const author = recordAuthor(record)
          if (isGitRecordType(await peekRecordType(record.content))) {
            found.push({ record, body: (await verifyGitRecord(record, author)).body })
          } else {
            found.push({ record, post: await verifySocialRecord(record) })
          }
        }
        if (body.nextSince !== null) nextSince = body.nextSince
        if (body.more === false || body.records.length === 0 || body.nextSince === null) return { found, nextSince, replayed }
        cursor = body.nextSince
      }
      throw new Error('Poll page limit exceeded')
    }
    try {
      return await run(startCursor)
    } catch (error) {
      if (error?.status === 400 && startCursor) {
        return { ...(await run(null)), replayed: true }
      }
      throw error
    }
  }

  async function requestBlock(hash, kind) {
    try {
      await store.enqueueBlock?.(hash)
      const bytes = await readBlock(hash)
      requireThat(await verifyBlock(bytes, hash), 'Corrupt AndFS block')
      return bytes
    } catch (error) {
      error.missing = { id: hash, kind }
      throw error
    }
  }

  async function ensureBundle(update) {
    const bundleId = update.body.bundle.id
    let fetched = 0
    let manifestBytes = await store.getBlock(bundleId, maxManifest)
    if (manifestBytes === undefined) {
      manifestBytes = await requestBlock(bundleId, 'manifest')
      requireThat(manifestBytes.length <= maxManifest, 'Block exceeds size limit')
      await store.putBlock(bundleId, manifestBytes)
      fetched++
    } else {
      requireThat(await verifyBlock(manifestBytes, bundleId), 'Corrupt AndFS block')
    }
    const manifest = validateManifest(manifestBytes)
    let remaining = manifest.size
    for (const hash of manifest.chunks) {
      const expected = Math.min(chunkSize, remaining)
      let chunk = await store.getBlock(hash, expected)
      if (chunk === undefined) {
        chunk = await requestBlock(hash, 'chunk')
        requireThat(chunk.length === expected, 'Unexpected AndFS chunk length')
        await store.putBlock(hash, chunk)
        fetched++
      } else {
        requireThat(chunk.length === expected, 'Unexpected AndFS chunk length')
        requireThat(await verifyBlock(chunk, hash), 'Corrupt AndFS block')
      }
      remaining -= chunk.length
    }
    requireThat(remaining === 0, 'Unexpected AndFS file size')
    return fetched
  }

  const pages = await fetchVerified()
  const verified = pages.found
  const nextSince = pages.nextSince
  const cursorReplay = pages.replayed
  const repos = verified.filter(({ body }) => isGitRepo(body))
  let repoId
  let publisher
  let repoBody
  let localCurrent = null
  if (previous) {
    // An incremental page may contain only social records or no records:
    // load and verify the locally selected repository, publisher, and
    // update when the page does not repeat them. The peer is only
    // required to repeat the repository record when it repeats git-repo
    // records at all; a page with none still names the same repository
    // through the updates it carries.
    repoId = previous.repoId
    const repoBytes = await store.getRecord(repoId)
    requireThat(repoBytes, 'Local repository record is missing')
    const repoRecord = parseJson(repoBytes)
    repoBody = (await verifyGitRecord(repoRecord, recordAuthor(repoRecord))).body
    requireThat(isGitRepo(repoBody), 'Local repository record is invalid')
    publisher = recordAuthor(repoRecord)
    if (previous.updateId) {
      const currentBytes = await store.getRecord(previous.updateId)
      requireThat(currentBytes, 'Local selected update is missing')
      const currentRecord = parseJson(currentBytes)
      const currentBody = (await verifyGitRecord(currentRecord, recordAuthor(currentRecord))).body
      requireThat(isGitUpdate(currentBody, repoId, supportsIncremental) && currentBody.ref === previous.ref, 'Local selected update is invalid')
      await readAuthorizedUpdate(id => readSignedGitRecord(store, id), repoId, publisher, previous.updateId)
      localCurrent = { record: currentRecord, body: currentBody, timestamp: envelopeTimestamp(currentRecord.signature) }
    }
  } else {
    const matches = expectedRepo === undefined ? repos : repos.filter(({ record }) => recordPath(record.id) === expectedRepo)
    requireThat(matches.length === 1, matches.length === 0
      ? 'Remote serves no matching repository' : 'Select a repository hash when the peer serves multiple repositories')
    const repoEntry = matches[0]
    repoId = repoEntry.record.id
    publisher = recordAuthor(repoEntry.record)
    repoBody = repoEntry.body
  }

  requireThat(expectedRepo === undefined || recordPath(repoId) === expectedRepo,
    'Remote serves a different repository than requested')
  if (releaseRevision) {
    requireThat(transport && !previous, 'Release recovery requires a fresh peer-backed selection')
    requireThat(publisher === releaseRevision.publisher, 'Repository publisher differs from release')
  }
  const received = new Map(verified.filter(entry => entry.body).map(entry => [entry.record.id, entry]))
  const read = async id => {
    const entry = received.get(id)
    return entry ? { ...entry, author: recordAuthor(entry.record) } : readSignedGitRecord(store, id)
  }
  const policyRefs = new Set(verified.filter(({ record, body }) =>
    body?.type === 'git-writers' && body.repo.id === repoId && recordAuthor(record) === publisher)
    .map(({ body }) => body.ref))
  requireThat(previous || policyRefs.size <= 1, 'Select a Git ref before syncing multiple writer policies')
  const selectedRef = previous?.ref ?? releaseRevision?.ref ?? repoBody?.defaultRef ?? [...policyRefs][0]
  const ref = selectedRef ?? 'refs/heads/master'
  const { id: policyId, policies } = await chooseWriterPolicy(
    read, repoId, publisher, previous?.policyId ?? localCurrent?.body.policy, verified.filter(entry => entry.body), ref)
  const policy = policies.get(policyId)
  const allowedUpdate = ({ record, body }) => isGitUpdate(body, repoId, supportsIncremental) &&
    (!selectedRef || body.ref === selectedRef) &&
    (!body.policy || policies.get(body.policy)?.ref === body.ref) &&
    writerAllowed(policies.get(body.policy), recordAuthor(record), publisher, body.ref)

  const held = verified.filter(entry => {
    const { record, body } = entry
    if (isGitRepo(body)) return record.id === repoId
    if (!belongsToRepo(body, repoId)) return false
    if (body.type === 'git-writers') return policies.has(record.id)
    if (body.type === 'git-update') return allowedUpdate(entry)
    return recordAuthor(record) === publisher || [...policies.values()].some(policy =>
      policy.writers.includes(recordAuthor(record)))
  })
  // HTTP compatibility retains the existing cutoff at a previously stored record.
  // Room replication walks to the selected head so a retry fetches all missing
  // bundles even when an earlier pull stored the update records already.
  const heldBefore = new Set()
  if (!transport) {
    for (const { record } of held) {
      if ((await store.getRecord(record.id)) !== undefined) heldBefore.add(record.id)
    }
    // The selected update is the walk cutoff even when the incremental
    // page does not repeat it.
    if (previous?.updateId) heldBefore.add(previous.updateId)
  }
  let stored = 0
  const proposalDependencies = new Map()
  async function readProposalDependency(id) {
    if (proposalDependencies.has(id)) return proposalDependencies.get(id)
    requireThat(proposalDependencies.size < 32768, 'Merge proposal dependency limit exceeded')
    let entry
    try { entry = await read(id) }
    catch (error) {
      if (!error.missing) throw error
      let record
      if (transport?.record) record = await transport.record(id)
      else if (!transport) {
        const { records } = await fetchRecordSync(base, new URLSearchParams({ id }))
        requireThat(Array.isArray(records) && records.length <= 1, 'Invalid exact Git record response')
        record = records[0]
        if (record) requireThat(utf8Encode(JSON.stringify(record)).length <= 128 * 1024, 'Git record exceeds size limit')
      }
      if (!record) throw error
      requireThat(record.id === id, 'Unexpected Git record ID')
      const author = recordAuthor(record)
      entry = { record, author, body: (await verifyGitRecord(record, author)).body }
    }
    if (await store.putRecord(id, utf8Encode(JSON.stringify(entry.record)))) stored++
    proposalDependencies.set(id, entry)
    return entry
  }
  for (const { record } of held) {
    if (await store.putRecord(record.id, utf8Encode(JSON.stringify(record)))) stored++
  }

  let expectedSelection = previous ?? null
  if (previous && policyId && previous.policyId !== policyId) {
    expectedSelection = { ...previous, policyId }
    await store.putSelection(expectedSelection, previous)
  }

  // Posts replicate independently of the git chain: verify each post's
  // shape, store it through the post operations, and never let it touch
  // the chain walk or the selection below.
  let posts = 0
  for (const { record, post } of verified) {
    if (!post) continue
    if (!post.wiredove || (options.follows && !options.follows.has(post.author))) continue
    if (await store.putPost(record.id, utf8Encode(JSON.stringify(record)))) posts++
  }

  // Head discovery and gap repair (SYNC_IMPLEMENTATION_WORK_ORDER.md §3):
  // fetch the peer's public tip inventory on every pull, fetch unknown
  // tips and missing ancestors directly by ID, and recompute the
  // per-author gap list. Transport pulls skip discovery: the replication
  // transport has no heads/posts endpoints. A peer that 404s the heads
  // inventory predates discovery and the pull proceeds poll-only. Other
  // discovery failures fail the pull before the selection advances; a
  // 404 for a single post leaves a retryable gap. Each missing ID is
  // attempted at most once per pull.
  let gaps = []
  let limitsHit = []
  if (!transport) {
    const discovered = await discoverHeads()
    gaps = discovered.gaps
    limitsHit = discovered.limitsHit
    posts += discovered.posts
  }

  async function fetchHeads(after) {
    const url = after ? `${base}/gossip/heads?after=${encodeURIComponent(after)}` : `${base}/gossip/heads`
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(requestTimeout) })
    if (response.status === 404) return null
    requireThat(response.ok, `Heads request failed with status ${response.status}`)
    const text = await response.text()
    requireThat(text.length <= maxPollBytes, 'Heads response too large')
    const body = parseJson(text)
    requireThat(body && typeof body === 'object' && Array.isArray(body.heads) &&
      (body.nextAfter === null || typeof body.nextAfter === 'string') &&
      body.heads.every(entry => entry && typeof entry.author === 'string' && typeof entry.id === 'string'),
      'Invalid heads response')
    for (const head of body.heads) {
      decodeHash(head.author, 32)
      decodeHash(head.id, 32)
    }
    return body
  }

  async function fetchPostById(id) {
    const { records } = await fetchRecordSync(base, new URLSearchParams({ id }))
    requireThat(Array.isArray(records) && records.length <= 1, 'Invalid exact record response')
    const [record] = records
    if (!record) return null
    const post = await verifySocialRecord(record)
    requireThat(post.id === id, 'Post ID does not match the request')
    return { record, post }
  }

  async function discoverHeads() {
    const limits = []
    const fetchStatus = new Map()
    const fetchedCache = new Map()
    const attempted = new Set()
    let fetchedCount = 0
    let storedCount = 0

    async function lookupPost(id, author) {
      const held = await store.getPost(id)
      if (held !== undefined) {
        try {
          const post = await verifySocialRecord(parseJson(held))
          if (post.id === id) {
            fetchStatus.set(id, 'held')
            return post
          }
        } catch {
          // Corrupt held bytes: fall through and fetch the good copy.
        }
      }
      let fetched = fetchedCache.get(id)
      if (!fetched) {
        if (attempted.has(id)) return undefined
        attempted.add(id)
        if (fetchedCount >= maxDiscoveryPosts) {
          if (!limits.includes('fetched-posts')) limits.push('fetched-posts')
          fetchStatus.set(id, 'limited')
          return undefined
        }
        fetched = await fetchPostById(id)
        if (!fetched) {
          fetchStatus.set(id, 'not-found')
          return undefined
        }
        fetchedCount++
        fetchStatus.set(id, 'fetched')
        fetchedCache.set(id, fetched)
      }
      if (fetched.post.author === author && (!options.follows || options.follows.has(author))) {
        if (await store.putPost(fetched.record.id, utf8Encode(JSON.stringify(fetched.record)))) storedCount++
      }
      return fetched.post
    }

    const heads = []
    let after = null
    let pages = 0
    for (;;) {
      const page = await fetchHeads(after)
      if (page === null) return { gaps: [], limitsHit: limits, posts: 0 }
      heads.push(...page.heads)
      if (page.nextAfter === null) break
      after = page.nextAfter
      if (++pages >= maxHeadsPages) {
        limits.push('heads-pages')
        break
      }
    }

    // Resolve every advertised tip: fetch unknown ones, check the
    // advertised author, and walk the chains that check out. A tip the
    // peer will not serve stays a missing gap; a tip whose author does
    // not match the advertisement is a wrong-author gap.
    const starts = []
    const tipGaps = []
    for (const head of heads) {
      if (options.follows && !options.follows.has(head.author)) continue
      const post = await lookupPost(head.id, head.author)
      if (post === undefined) {
        if (fetchStatus.get(head.id) === 'not-found') {
          tipGaps.push({ author: head.author, id: head.id, reason: 'missing' })
        }
        continue
      }
      if (post.author !== head.author) {
        tipGaps.push({ author: head.author, id: head.id, reason: 'wrong-author' })
        continue
      }
      starts.push(post)
    }

    // Check every held branch, not just the advertised tips, so gaps
    // behind already-held ancestors are retried on later pulls.
    if (options.listHeldPosts) {
      for (const { post } of await options.listHeldPosts()) starts.push(post)
    }
    const found = await findGaps(starts, lookupPost, { maxDepth: maxChainDepth })
    if (found.limited && !limits.includes('chain-depth')) limits.push('chain-depth')
    const seen = new Set(found.gaps.map(gap => `${gap.author}\0${gap.id}\0${gap.reason}`))
    for (const gap of tipGaps) {
      const key = `${gap.author}\0${gap.id}\0${gap.reason}`
      if (seen.has(key)) continue
      seen.add(key)
      found.gaps.push(gap)
    }
    found.gaps.sort((a, b) =>
      (a.author < b.author ? -1 : a.author > b.author ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
      (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0))
    return { gaps: found.gaps, limitsHit: limits, posts: storedCount }
  }

  const updates = []
  for (const entry of verified) {
    if (!allowedUpdate(entry)) continue
    updates.push({ ...entry, timestamp: envelopeTimestamp(entry.record.signature) })
  }
  if (!updates.length && !previous) {
    requireThat(!releaseRevision, 'Signed update differs from release or is missing')
    requireThat(isGitRepo(repoBody) && (repoBody.defaultRef ?? ref) === ref,
      'Invalid empty repository genesis')
    const selection = { repoId, ref, updateId: null, policyId }
    await store.putSelection(selection, expectedSelection)
    return { repoId, ref, updateId: null, stored, fetched: 0, posts, gaps, limitsHit, nextSince, cursorReplay }
  }
  if (!updates.length && previous && !previous.updateId) {
    return { repoId, ref, updateId: null, stored, fetched: 0, posts, gaps, limitsHit, nextSince, cursorReplay }
  }
  // Resolve Git ancestry against both newly verified records and the
  // verified local selection: the locally selected update joins the tip
  // race, so a stale page tip cannot move the selection backward and a
  // page with no new updates keeps the current head.
  if (localCurrent && !updates.some(update => update.record.id === localCurrent.record.id)) {
    updates.push(localCurrent)
  }
  requireThat(updates.length > 0, 'Remote has no updates')
  const byId = new Map(updates.map(update => [update.record.id, update]))
  let head
  if (releaseRevision) {
    head = byId.get(releaseRevision.updateId)
    requireThat(head?.body.ref === releaseRevision.ref && head.body.commit === releaseRevision.commit,
      'Signed update differs from release or is missing')
    const pinnedPolicy = policies.get(head.body.policy)
    if (pinnedPolicy) {
      await walkWriterEpoch(read, repoId, publisher, head.body.policy, pinnedPolicy, [head.record.id])
    }
  } else {
    const referenced = new Set(updates.flatMap(update => updateParents(update.body)))
    let tips = updates.filter(update => !referenced.has(update.record.id))
    if (policy) {
      const eligible = updates.filter(update => update.body.policy === policyId)
      const epoch = eligible.length
        ? await walkWriterEpoch(read, repoId, publisher, policyId, policy, eligible.map(entry => entry.record.id))
        : new Map()
      const parents = new Set([...epoch.values()].flatMap(update => updateParents(update.body)))
      tips = eligible.filter(update => !parents.has(update.record.id))
      if (!tips.length) {
        const fallback = localCurrent ?? await read(policy.base)
        tips = [{ ...fallback, timestamp: envelopeTimestamp(fallback.record.signature) }]
      }
    }
    checkConflictingTips(tips)
    requireThat(tips.length > 0, 'Update chain has no tip')
    tips.sort((a, b) => (a.timestamp - b.timestamp) ||
      (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0))
    head = tips.at(-1)
  }

  // Failures past the tip carry the incomplete update (and bundle, when a
  // bundle fetch fails) on the error, so the sync status can name what is
  // missing. Nothing else changes: the error still throws and the
  // selection still never advances on failure.
  let fetched = 0
  try {
    const segment = []
    const seen = new Set()
    const pending = [head]
    while (pending.length) {
      const current = pending.pop()
      if (seen.has(current.record.id)) continue
      seen.add(current.record.id)
      if (transport ? previous?.updateId === current.record.id : heldBefore.has(current.record.id)) continue
      segment.push(current)
      for (const parent of updateParents(current.body)) {
        const entry = byId.get(parent)
        if (entry) pending.push(entry)
        else if (policy) pending.push(await read(parent))
        else if ((await store.getRecord(parent)) === undefined) {
          throw Object.assign(Error('Update chain is incomplete: ' + parent), {
            missing: { kind: 'record', id: parent },
          })
        }
      }
    }

    if (transport && previous?.updateId) {
      requireThat(seen.has(previous.updateId), 'Peer does not extend the selected update')
    }
    if (previous && !previous.updateId) {
      requireThat(head.body.previous == null && (!policy || head.body.policy === policyId),
        'First Git update must extend the empty repository base')
    }

    const payloadPlan = update => bundlePayloadPlan(update,
      id => readAuthorizedUpdate(readProposalDependency, repoId, publisher, id))
    const pinnedPayloads = pinnedUpdate && pinnedUpdate !== head.record.id
      ? await payloadPlan(await readAuthorizedUpdate(readProposalDependency, repoId, publisher, pinnedUpdate))
      : []
    if (previous?.updateId === head.record.id && segment.length === 0) {
      for (const update of pinnedPayloads) fetched += await ensureBundle(update)
      return { repoId, ref: head.body.ref, updateId: head.record.id, stored, fetched, posts, gaps, limitsHit, nextSince, cursorReplay }
    }
    const targets = segment.includes(head) ? segment : [head, ...segment]
    for (const update of targets) {
      await verifyMergeProposal(readProposalDependency, repoId, publisher, update.body, recordAuthor(update.record))
    }
    // No historical Git payload is needed before a verified checkpoint,
    // but the signed records and authorization history stay available.
    const payloads = [...await payloadPlan(head), ...pinnedPayloads]
    for (const update of payloads) {
      try {
        fetched += await ensureBundle(update)
      } catch (error) {
        if (error && typeof error === 'object') {
          error.updateId ??= update.record.id
          error.bundleId ??= update.body.bundle.id
          error.pendingRevision = { repoId, ref: head.body.ref, commit: head.body.commit,
            selectedUpdateId: previous?.updateId ?? null }
        }
        throw error
      }
    }
    const verify = options.verifyBundle ??
      (async ({ body }) => { await reassembleBundle(store, body.bundle.id) })
    await verify({ id: head.record.id, body: head.body, repoId })
    await store.putSelection({ repoId, ref: head.body.ref, updateId: head.record.id, policyId }, expectedSelection)
    return { repoId, ref: head.body.ref, updateId: head.record.id, stored, fetched, posts, gaps, limitsHit, nextSince, cursorReplay }
  } catch (error) {
    if (error && typeof error === 'object') {
      error.updateId ??= head.record.id
      if (error.missing) error.pendingRevision ??= { repoId, ref: head.body.ref, commit: head.body.commit,
        selectedUpdateId: previous?.updateId ?? null }
    }
    throw error
  }
}
