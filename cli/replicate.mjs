// Move signed Git updates between this node's store and WebSocket APDS peers.
import { base64Encode, decodeHash, maxManifest, recordAuthor, validateManifest, verifyBlock } from './core.mjs'
import { bundlePayloadPlan, incrementalBundleFormat } from './git-bundles.mjs'
import { verifyGitRecord } from './git-records.mjs'
import { readAuthorizedUpdate, readSignedGitRecord } from './git-writers.mjs'
import { pushToPeers, withGitPeers } from './peer-git.mjs'
import { createFsStore, parseJson, recordPath, requireThat } from './storage.mjs'
import { pullFromPeer } from './sync-loop.mjs'

export async function pullFromWebSocket(root, addresses, repo) {
  return withGitPeers(addresses, async peers =>
    pullFromPeer(root, undefined, { transport: await peers.transport(repo), expectedRepo: repo }))
}

// Download the bundles for signed updates a pull did not select, such as the
// other head when two writers published at once.
export async function fetchUpdates(root, addresses, repo, updateIds) {
  const store = createFsStore(root)
  const read = id => readSignedGitRecord(store, id)
  const repoId = base64Encode(decodeHash(repo, 32, true))
  const { author: owner } = await read(repoId)
  const authorized = id => readAuthorizedUpdate(read, repoId, owner, id)
  await withGitPeers(addresses, async peers => {
    const transport = await peers.transport(repo)
    async function block(hash) {
      const held = await store.getBlock(hash, maxManifest)
      if (held) return held
      const bytes = await transport.block(hash)
      requireThat(await verifyBlock(bytes, hash), 'Corrupt AndFS block')
      await store.putBlock(hash, bytes)
      return bytes
    }
    for (const id of updateIds) {
      for (const { body } of await bundlePayloadPlan(await authorized(id), authorized)) {
        for (const hash of validateManifest(await block(body.bundle.id)).chunks) await block(hash)
      }
    }
  })
}

// Announce records to peers; relays auto-pull the bundle, then confirm.
// Requires at least one peer confirmation (pushToPeers throws otherwise).
export async function replicateToPeers(root, peers, recordIds, repoId, updateId) {
  const store = createFsStore(root)
  // Announce dependency closure, not just the tip: repo record,
  // previous/merge-parent chain, policy/proposal references. A peer
  // confirming only B cannot clone when A was never announced.
  const records = []
  const updates = new Map()
  const seen = new Set()
  const queue = [...new Set(recordIds.filter(Boolean))]
  const required = new Set(queue)
  while (queue.length) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    const bytes = await store.getRecord(id)
    if (!bytes) {
      requireThat(!required.has(id), 'Missing local record ' + id)
      continue
    }
    const record = parseJson(bytes)
    records.push(record)
    let body
    try { ({ body } = await verifyGitRecord(record, recordAuthor(record))) } catch { continue }
    if (body.type === 'git-update') updates.set(id, { record, body })
    const deps = [body.repo?.id, body.previous, body.policy, body.proposal,
      body.previousPolicy, body.base, ...(body.mergeParents ?? []),
      body.upstream?.id, body.upstream?.update, body.fork?.id, body.fork?.update,
      body.forkOf?.id, body.forkOf?.update]
    for (const dep of deps.filter(Boolean)) {
      if (!seen.has(dep)) { queue.push(dep); if (body.type === 'git-update' || body.type === 'git-writers') required.add(dep) }
    }
  }
  const selected = updates.get(updateId)
  requireThat(selected, 'Peer confirmation requires a signed Git update')
  const { ref, commit } = selected.body
  const history = [...updates.values()]
  const mixed = history.some(({ body }) =>
    body.repo.id === repoId && body.bundle.format === incrementalBundleFormat)
  const plan = await bundlePayloadPlan(selected, id => {
    const entry = updates.get(id)
    requireThat(entry, 'Missing local Git bundle predecessor')
    return entry
  })
  // A clone keeps only the bundles its head needs. Offer older ones when held.
  const needed = new Set(plan.map(({ record }) => record.id))
  const payloads = mixed
    ? [...plan, ...history.filter(({ body }) => body.repo.id !== repoId)]
    : history
  const blocks = []
  const blockSeen = new Set()
  const bundleByUpdate = new Map()
  for (const { record, body } of payloads) {
    const bundle = body.bundle.id
    if (blockSeen.has(bundle)) {
      bundleByUpdate.set(record.id, bundle)
      continue
    }
    const manifestBytes = await store.getBlock(bundle, maxManifest)
    if (!manifestBytes && !needed.has(record.id)) continue
    requireThat(manifestBytes, 'Missing local bundle manifest ' + bundle)
    const manifest = validateManifest(manifestBytes)
    requireThat(manifest.size > 0, 'Invalid Git bundle manifest ' + bundle)
    const chunks = await Promise.all(manifest.chunks.map(async chunk => [chunk, await store.getBlock(chunk, maxManifest)]))
    const missing = chunks.find(([, bytes]) => !bytes)
    if (missing && !needed.has(record.id)) continue
    requireThat(!missing, 'Missing local bundle chunk ' + missing?.[0])
    bundleByUpdate.set(record.id, bundle)
    for (const [hash, bytes] of [[bundle, manifestBytes], ...chunks]) {
      if (!blockSeen.has(hash)) { blockSeen.add(hash); blocks.push({ hash, bytes }) }
    }
  }
  return pushToPeers(peers, { records, blocks, bundleByUpdate, repo: recordPath(repoId), update: recordPath(updateId), ref, commit })
}
