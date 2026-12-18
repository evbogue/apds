// Background sync: keep a serving node fresh by pulling from a configured
// peer on an interval. Node-only: it drives the filesystem store and the
// Git materialize verification path.
//
// Running the loop in the server process is safe. Serving re-reads
// selected.json on every request and keys its bare-repository cache by
// selection, so a selection advanced by a pull is picked up by the next
// request while in-flight requests keep serving the old, immutable bare
// repository; nothing needs invalidating. Records and blocks install
// without overwriting, and the selection is written last through an
// atomic rename, so a failed or interrupted pull leaves the previous
// selection usable. A failed tick is logged and the loop continues; a
// tick never overlaps a pull still running.

import { recordAuthor, utf8Encode } from './core.mjs'
import { createFsStore, listVerifiedPosts, loadIdentity, parseJson, readPollCursor, recordPollCursor, recordSyncAttempt } from './storage.mjs'
import { isGitRecordType, peekRecordType, verifyGitRecord, verifyPushReceipt } from './git-records.mjs'
import { verifySocialRecord } from './social.mjs'
import { rememberAvatarSource } from './avatar-store.mjs'
import { rememberMediaSource } from './media-store.mjs'
import { readFollows } from './follows.mjs'
import { verifySelection } from './repository.mjs'
import { pull } from './sync.mjs'

// Verify one incoming record and store it through the store's operations,
// remembering avatar/media sources for posts. Returns true when the record
// was newly stored. This is the one verify + store path shared by the poll
// client below and the live WebSocket feed (live.mjs): a record arriving
// over either transport is checked exactly the same way before it is kept.
export async function storeLiveRecord(root, record, url, follows = null) {
  const store = createFsStore(root)
  const bytes = utf8Encode(JSON.stringify(record))
  if (isGitRecordType(await peekRecordType(record.content))) {
    const { body } = await verifyGitRecord(record, recordAuthor(record))
    if (body.type === 'git-push-receipt') await verifyPushReceipt(body, body.repo.id)
    return store.putRecord(record.id, bytes)
  }
  const post = await verifySocialRecord(record)
  // Posts follow the same local filter as the poll client: a node stores
  // only followed authors' posts when a follow list exists. Git records
  // are never filtered.
  if (follows && !follows.has(post.author)) return false
  if (url && post.type === 'profile' && post.avatar) rememberAvatarSource(root, post.id, url)
  if (url && post.media?.length) rememberMediaSource(root, post.id, url)
  return store.putPost(record.id, bytes)
}

// One pull from the peer, verified through the same materialize path
// publication uses before the selection advances. The follow list is
// re-read for every pull, so edits take effect without a restart.
// Every attempt — success or failure — is recorded in sync-status.json
// next to selected.json. A status-write failure is logged, never thrown,
// so it can never fail the pull itself.
// replication.onStored, when given, is called with each newly stored
// record (live.mjs uses it to forward pulled records to subscribers).
export async function pullFromPeer(root, url, replication = {}) {
  const { onStored, ...rest } = replication
  const store = createFsStore(root)
  // Poll cursor persistence (SYNC_IMPLEMENTATION_WORK_ORDER.md §4):
  // the pull resumes from the stored cursor for this peer origin, and a
  // successful pull records the last usable nextSince it saw. A failed
  // pull keeps the last good cursor; a missing or malformed checkpoint
  // means a full re-page. Cursor reads and writes are guarded so they
  // can never fail the pull itself. Room replication has no peer origin
  // and keeps starting from the beginning.
  const origin = url ? new URL(url).origin : null
  let resumeCursor = null
  if (origin) {
    try {
      resumeCursor = readPollCursor(root, origin)
    } catch (error) {
      console.error(`poll cursor read failed: ${error.message}`)
    }
  }
  const recordCursor = cursor => {
    if (!origin || !cursor) return
    try {
      recordPollCursor(root, origin, cursor)
    } catch (error) {
      console.error(`poll cursor write failed: ${error.message}`)
    }
  }
  const recordAttempt = outcome => {
    try {
      recordSyncAttempt(root, outcome)
    } catch (error) {
      console.error(`sync status write failed: ${error.message}`)
    }
  }
  // The follow list is read once per pull and shared by the poll filter
  // and the store wrappers, so both agree on what gets kept.
  const follows = readFollows(root)
  try {
    const result = await pull({
    ...store,
    async putPost(id, bytes) {
      const record = parseJson(bytes)
      const stored = await storeLiveRecord(root, record, url, follows)
      if (stored) onStored?.(record)
      return stored
    },
    async putRecord(id, bytes) {
      const record = parseJson(bytes)
      const stored = await storeLiveRecord(root, record, url, follows)
      if (stored) onStored?.(record)
      return stored
    }
  }, url, {
    ...rest,
    resumeCursor,
    follows,
    listHeldPosts: () => listVerifiedPosts(root),
    verifyIncrementalBundles: true,
    async verifyBundle(update) {
      await verifySelection(root, { repoId: update.repoId, ref: update.body.ref, updateId: update.id })
    }
  })
    recordCursor(result.nextSince)
    recordAttempt({ ok: true, ...result })
    return result
  } catch (error) {
    recordAttempt({ ok: false, error: error.message, updateId: error.updateId ?? null, bundleId: error.bundleId ?? null,
      pendingRevision: error.pendingRevision, missing: error.missing })
    throw error
  }
}

export function startSyncLoop({
  root, url, pullPeer = () => pullFromPeer(root, url), intervalSeconds, log = console.log, logError = console.error
}) {
  let running = false
  let stopped = false
  // One guarded pull: returns false when a pull is already running, so a
  // live-triggered pull never overlaps a tick (the in-flight pull picks
  // the record up, and the next tick covers anything it missed).
  async function requestPull() {
    if (stopped || running) return false
    running = true
    try {
      const result = await pullPeer()
      log(`sync: update ${result.updateId} stored=${result.stored} fetched=${result.fetched} posts=${result.posts} gaps=${result.gaps?.length ?? 0}`)
      return true
    } catch (error) {
      logError(`sync failed: ${error.message}`)
      return false
    } finally {
      running = false
    }
  }
  async function tick() {
    if (stopped) return
    if (running) {
      log('sync: previous pull still running, skipping tick')
      return
    }
    await requestPull()
  }
  const timer = setInterval(tick, intervalSeconds * 1000)
  tick()
  return {
    stop() {
      stopped = true
      clearInterval(timer)
    },
    requestPull
  }
}
