import { parseJson, recordAuthor, requireThat } from './core.mjs'
import { verifyGitRecord } from './git-records.mjs'

export async function readSignedGitRecord(store, id) {
  const bytes = await store.getRecord(id)
  if (!bytes) throw Object.assign(Error('Missing Git record: ' + id), {
    missing: { kind: 'record', id },
  })
  const record = parseJson(bytes)
  requireThat(record.id === id, 'Git record ID mismatch')
  const author = recordAuthor(record)
  const { body } = await verifyGitRecord(record, author)
  return { record, body, author }
}

export function writerAllowed(policy, author, owner, ref) {
  return author === owner || (policy?.ref === ref && policy.writers.includes(author))
}

export async function readWriterPolicies(read, repoId, owner, id) {
  const policies = new Map()
  let epoch
  while (id) {
    requireThat(policies.size < 1024 && !policies.has(id), 'Invalid writer policy chain')
    const { author, body } = await read(id)
    requireThat(author === owner && body.type === 'git-writers' && body.repo.id === repoId &&
      (epoch === undefined || body.epoch === epoch), 'Invalid owner writer policy')
    policies.set(id, body)
    epoch = body.epoch - 1
    id = body.previousPolicy
  }
  return policies
}

// Persisting the latest policy separately from the update lets readers keep
// serving the last verified commit while a successor bundle is unavailable.
export async function chooseWriterPolicy(read, repoId, owner, knownId, candidates, ref) {
  const policies = await readWriterPolicies(read, repoId, owner, knownId)
  for (const { record, body } of candidates) {
    if (body.type !== 'git-writers' || body.repo.id !== repoId || body.ref !== ref ||
        recordAuthor(record) !== owner) continue
    const known = [...policies].find(([, policy]) => policy.epoch === body.epoch)
    requireThat(!known || known[0] === record.id, 'Conflicting owner writer policies')
  }
  let id = knownId
  let epoch = policies.get(id)?.epoch ?? 0
  for (;;) {
    const children = candidates.filter(({ record, body }) => body.type === 'git-writers' &&
      body.repo.id === repoId && body.ref === ref && recordAuthor(record) === owner &&
      body.epoch === epoch + 1 && (body.previousPolicy ?? null) === (id ?? null))
    const distinct = new Map(children.map(entry => [entry.record.id, entry.body]))
    requireThat(distinct.size <= 1, 'Conflicting owner writer policies')
    if (!distinct.size) return { id, policies }
    const [[next, policy]] = distinct
    const base = await read(policy.base)
    const emptyBase = base.body.type === 'git-repo' && base.record.id === repoId &&
      policy.base === repoId && (base.body.defaultRef ?? ref) === ref
    const updateBase = base.body.type === 'git-update' && base.body.repo.id === repoId && base.body.ref === ref &&
      ((base.body.policy ?? null) === (id ?? null) || (id && policy.base === policies.get(id)?.base)) &&
      writerAllowed(policies.get(base.body.policy), base.author, owner, ref)
    requireThat(emptyBase || updateBase, 'Invalid writer policy base')
    policies.set(next, policy)
    id = next
    epoch++
  }
}

export async function readAuthorizedUpdate(read, repoId, owner, id) {
  const item = await read(id)
  const { body, author } = item
  requireThat(body.type === 'git-update' && body.repo.id === repoId, 'Invalid Git update')
  const policies = await readWriterPolicies(read, repoId, owner, body.policy)
  const policy = policies.get(body.policy)
  requireThat((!policy || policy.ref === body.ref) &&
    writerAllowed(policy, author, owner, body.ref), 'Git update signer is not a writer for this ref')
  return item
}

export function checkConflictingTips(tips) {
  if (new Set(tips.map(({ body }) => body.commit)).size <= 1) return
  const ids = tips.map(({ record }) => record.id).sort()
  throw Object.assign(Error('Conflicting writer updates: ' + ids.join(', ')), { conflictingTips: ids })
}

export function updateParents(update) {
  return update.previous ? [update.previous, ...(update.mergeParents ?? [])] : []
}

export async function walkWriterEpoch(read, repoId, owner, policyId, policy, heads) {
  const entries = new Map()
  const pending = [...heads]
  let reachedBase = false
  while (pending.length) {
    const id = pending.pop()
    if (id === policy.base) { reachedBase = true; continue }
    if (entries.has(id)) continue
    requireThat(entries.size < 32768, 'Writer update history exceeds limit')
    const entry = await read(id)
    const { body, author } = entry
    requireThat(body.type === 'git-update' && body.repo.id === repoId &&
      body.ref === policy.ref && body.policy === policyId &&
      writerAllowed(policy, author, owner, body.ref), 'Git update does not extend its writer policy base')
    entries.set(id, entry)
    const parents = updateParents(body)
    if (!parents.length && policy.base === repoId && body.previous == null) reachedBase = true
    pending.push(...parents)
  }
  requireThat(reachedBase, 'Git update does not extend its writer policy base')
  return entries
}

// A proposal pins two heads, but does not join the upstream writer epoch.
// Only a separately signed upstream update may accept it.
export async function verifyMergeProposal(read, repoId, owner, update, signer) {
  if (!update.proposal) return null
  const policies = await readWriterPolicies(read, repoId, owner, update.policy)
  requireThat(writerAllowed(policies.get(update.policy), signer, owner, update.ref), 'Signer cannot update this ref')
  const { body: proposal } = await read(update.proposal)
  requireThat(proposal.type === 'git-merge-proposal' && proposal.upstream.id === repoId &&
    proposal.upstream.update === update.previous && proposal.ref === update.ref &&
    proposal.fork.commit === update.commit, 'Merge proposal does not match the accepted heads')
  const upstream = await readAuthorizedUpdate(read, repoId, owner, proposal.upstream.update)
  requireThat(upstream.body.ref === update.ref && upstream.body.commit === proposal.upstream.commit,
    'Merge proposal pins the wrong upstream revision')
  const fork = await read(proposal.fork.id)
  const anchor = fork.body.forkOf
  requireThat(fork.body.type === 'git-repo' && anchor?.id === repoId,
    'Merge proposal source is not a fork of this repository')
  const base = await readAuthorizedUpdate(read, repoId, owner, anchor.update)
  requireThat(base.body.ref === update.ref && base.body.commit === anchor.commit,
    'Fork pins the wrong upstream revision')
  const tip = await readAuthorizedUpdate(read, proposal.fork.id, fork.author, proposal.fork.update)
  requireThat(tip.body.commit === proposal.fork.commit &&
    tip.body.ref === (fork.body.defaultRef ?? 'refs/heads/master'),
    'Merge proposal pins the wrong fork revision')
  // Follow the signed fork history too, rather than accepting a tip signed
  // by a writer whose policy does not actually connect to its base.
  const seen = new Set()
  const stack = [tip]
  const edges = []
  const checkedEpochUpdates = new Set()
  while (stack.length) {
    const child = stack.pop()
    if (seen.has(child.record.id)) continue
    requireThat(seen.size < 32768, 'Fork update history exceeds limit')
    seen.add(child.record.id)
    const body = child.body
    requireThat(body.ref === tip.body.ref, 'Fork update history changes refs')
    if (body.policy && !checkedEpochUpdates.has(child.record.id)) {
      const policies = await readWriterPolicies(read, proposal.fork.id, fork.author, body.policy)
      const policy = policies.get(body.policy)
      const epoch = await walkWriterEpoch(read, proposal.fork.id, fork.author, body.policy, policy, [child.record.id])
      // Every epoch head, including multiple branches, must connect to its
      // own base; the outer signed-parent traversal checks the rest.
      requireThat(epoch.has(child.record.id), 'Fork update does not extend its writer policy base')
      for (const id of epoch.keys()) checkedEpochUpdates.add(id)
    }
    if (!updateParents(body).length) edges.push([anchor.commit, body.commit])
    for (const id of updateParents(body)) {
      const parent = await readAuthorizedUpdate(read, proposal.fork.id, fork.author, id)
      edges.push([parent.body.commit, body.commit])
      stack.push(parent)
    }
  }
  return { anchor: anchor.commit, upstream: upstream.body.commit, forkEdges: edges }
}
