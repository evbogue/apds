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
      (base.body.policy === id || (id && policy.base === policies.get(id)?.base)) &&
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
