import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bundlePayloadPlan, bundlePrerequisites, checkpointDue, fullBundleFormat, incrementalBundleFormat, maxBundleIncrements } from './git-bundles.mjs'
import {
  createFsStore, parseJson, persist, readGitRecord, readOptional, readRecordAuthor, recordPath,
  recoverBundle, requireThat, storeBundle, writeGitRecord
} from './storage.mjs'
import { checkConflictingTips, chooseWriterPolicy, readAuthorizedUpdate, readSignedGitRecord, readWriterPolicies, updateParents, verifyMergeProposal, walkWriterEpoch, writerAllowed } from './git-writers.mjs'
import { base64Encode, decodeHash, maxManifest, recordAuthor, validateManifest } from './core.mjs'
import { isGitRecordType, peekRecordType, verifyGitRecord, verifyPushAnnouncement, verifyPushReceipt } from './git-records.mjs'

import { publishingProfile } from './social-store.mjs'

export const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)
Object.assign(gitEnv, {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_TERMINAL_PROMPT: '0'
})
export const gitOptions = ['-c', 'core.hooksPath=/dev/null']

function git(cwd, ...args) {
  try {
    return execFileSync('git', [...gitOptions, '-C', cwd, ...args], {
      env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    }).trimEnd()
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message, { cause: error })
  }
}

function gitBuffer(cwd, ...args) {
  try {
    return execFileSync('git', [...gitOptions, '-C', cwd, ...args], {
      env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024
    })
  } catch (error) {
    throw new Error(error.stderr?.toString().trim() || error.message)
  }
}

function gitOrNull(cwd, ...args) {
  try {
    return git(cwd, ...args)
  } catch {
    return null
  }
}

function verifyFastForward(repository, previous, commit) {
  try {
    git(repository, 'merge-base', '--is-ancestor', previous, commit)
  } catch (error) {
    // Only exit 1 establishes non-ancestry. Missing objects or process
    // errors must remain retryable.
    if (error.cause?.status !== 1) throw error
    throw Object.assign(Error('Git update must fast-forward the selected commit'),
      { nonFastForward: true })
  }
}

async function verifyAcceptedProposal(read, repoId, owner, update, signer, gitRepo) {
  const verified = await verifyMergeProposal(read, repoId, owner, update, signer)
  if (!verified) return
  verifyFastForward(gitRepo, verified.anchor, verified.upstream)
  verifyFastForward(gitRepo, verified.upstream, update.commit)
  for (const [parent, child] of verified.forkEdges) verifyFastForward(gitRepo, parent, child)
}

// Git names every boundary commit as a prerequisite, so merging an older branch
// adds some beyond the base. They are safe when the signed base contains them.
function prerequisitesWithin(repository, prerequisites, base) {
  return prerequisites.includes(base) && prerequisites.every(commit => commit === base ||
    gitOrNull(repository, 'merge-base', '--is-ancestor', commit, base) !== null)
}

function initBare(directory, repository) {
  git(directory, 'init', '--bare', '--template=', '--object-format=sha1', repository)
}

function readState(root, name) {
  const bytes = readOptional(join(root, name))
  return bytes && parseJson(bytes)
}

async function validateRepository(root, repoId, store) {
  const author = await readRecordAuthor(root, repoId, store)
  const repo = await readGitRecord(root, author, repoId, store)
  requireThat(repo?.anbot === 1 && repo.type === 'git-repo' &&
    typeof repo.name === 'string', 'Invalid repository record')
  return author
}

function readBundlePrerequisites(bundle) {
  const header = Buffer.alloc(64 * 1024)
  const fd = openSync(bundle, 'r')
  try {
    const length = readSync(fd, header, 0, header.length, 0)
    return bundlePrerequisites(header.toString('utf8', 0, length))
  } finally {
    closeSync(fd)
  }
}

async function materialize(root, selection, directory, store = createFsStore(root)) {
  const author = await validateRepository(root, selection.repoId, store)
  const bare = join(directory, 'serve.git')
  if (selection.updateId == null) {
    const repo = await readGitRecord(root, author, selection.repoId, store)
    const ref = selection.ref ?? repo.defaultRef ?? 'refs/heads/master'
    requireThat(ref === (repo.defaultRef ?? ref) && ref.startsWith('refs/heads/'),
      'Invalid empty repository ref')
    initBare(directory, bare)
    git(bare, 'check-ref-format', ref)
    git(bare, 'symbolic-ref', 'HEAD', ref)
    return bare
  }
  const read = id => readSignedGitRecord(store, id)
  const selectedUpdate = await readAuthorizedUpdate(read, selection.repoId, author, selection.updateId)
  const { body: update } = selectedUpdate
  requireThat(update?.anbot === 1 && update.type === 'git-update' &&
    update.repo?.format === 'anproto' && update.repo.id === selection.repoId &&
    update.objectFormat === 'sha1' &&
    typeof update.commit === 'string' && /^[0-9a-f]{40}$/.test(update.commit) &&
    typeof update.ref === 'string' && update.ref.startsWith('refs/heads/') &&
    selection.ref === update.ref, 'Invalid update record')

  const plan = await bundlePayloadPlan(selectedUpdate,
    id => readAuthorizedUpdate(read, selection.repoId, author, id))
  initBare(directory, bare)
  git(bare, 'check-ref-format', update.ref)
  for (const [index, { body }] of plan.entries()) {
    const bundle = join(directory, 'recover-' + index + '.bundle')
    try {
      await recoverBundle(root, body.bundle.id, bundle, store)
    } catch (error) {
      // Only the verified selection can promote a payload plan to live work.
      error.gitManifests = plan.map(entry => entry.body.bundle.id)
      throw error
    }
    try {
      const prerequisites = readBundlePrerequisites(bundle)
      const incremental = body.bundle.format === incrementalBundleFormat
      requireThat(incremental
        ? prerequisitesWithin(bare, prerequisites, body.bundle.baseCommit)
        : prerequisites.length === 0, 'Bundle prerequisites do not match the signed update')
      git(bare, 'bundle', 'verify', bundle)
      requireThat(git(bare, 'bundle', 'list-heads', bundle) ===
        `${body.commit} ${body.ref}`, 'Bundle heads do not match the signed update')
      git(bare, 'bundle', 'unbundle', bundle)
      requireThat(git(bare, 'cat-file', '-t', body.commit) === 'commit', 'Expected a commit')
      if (incremental) verifyFastForward(bare, body.bundle.baseCommit, body.commit)
    } finally {
      rmSync(bundle, { force: true })
    }
  }
  git(bare, 'fsck', '--full', '--no-dangling', update.commit)
  const verifiedUpdates = new Map([[selection.updateId, selectedUpdate]])
  const pendingUpdates = [selectedUpdate]
  while (pendingUpdates.length) {
    const child = pendingUpdates.pop()
    const childBody = child.body
    requireThat(childBody.ref === update.ref, 'Update history changes refs')
    await verifyAcceptedProposal(read, selection.repoId, author, childBody, child.author, bare)
    for (const parentId of updateParents(childBody)) {
      let parent = verifiedUpdates.get(parentId)
      if (!parent) {
        requireThat(verifiedUpdates.size < 32768, 'Git update history exceeds limit')
        parent = await readAuthorizedUpdate(read, selection.repoId, author, parentId)
        verifiedUpdates.set(parentId, parent)
        pendingUpdates.push(parent)
      }
      requireThat(parent.body.ref === update.ref, 'Update parent uses another ref')
      verifyFastForward(bare, parent.body.commit, childBody.commit)
    }
  }
  if (update.policy) {
    const policy = (await readWriterPolicies(read, selection.repoId, author, update.policy)).get(update.policy)
    const history = await walkWriterEpoch(read, selection.repoId, author, update.policy, policy, [selection.updateId])
    const base = policy.base === selection.repoId
      ? await readSignedGitRecord(store, selection.repoId)
      : await readAuthorizedUpdate(read, selection.repoId, author, policy.base)
    requireThat(base.body.type === 'git-repo'
      ? (base.body.defaultRef ?? 'refs/heads/master') === update.ref
      : base.body.ref === update.ref, 'Writer policy base uses another ref')
    for (const { body } of history.values()) {
      for (const id of updateParents(body)) {
        if (id === policy.base && base.body.type === 'git-repo') continue
        const parent = id === policy.base ? base : history.get(id)
        verifyFastForward(bare, parent.body.commit, body.commit)
      }
    }
  }
  git(bare, 'update-ref', update.ref, update.commit)
  git(bare, 'symbolic-ref', 'HEAD', update.ref)
  return bare
}

export function checkoutRoot(source) {
  return git(source, 'rev-parse', '--show-toplevel')
}

export async function publish(root, identity, source, branch, name, expectedUpdate, push, mergeParents = [], proposal, { full = false, profileRoot = root, commit } = {}) {
  const ref = `refs/heads/${branch}`
  git(source, 'check-ref-format', ref)
  requireThat(git(source, 'rev-parse', '--show-object-format') === 'sha1',
    'Only SHA-1 Git repositories are supported')
  commit ??= git(source, 'show-ref', '--verify', '--hash', ref)
  const previous = readState(root, 'selected.json')
  requireThat(!expectedUpdate || previous?.updateId === expectedUpdate, 'Selected update changed. Fetch and retry.')
  requireThat(!previous || previous.ref === ref, `This node publishes ${previous?.ref}`)

  requireThat(!mergeParents.length || previous?.updateId, 'Merge updates require a previous revision')
  requireThat(!proposal || (previous?.updateId && !mergeParents.length),
    'Accept a proposal on an existing upstream head without --merge-update')
  const work = mkdtempSync(join(root, '.publish-'))
  try {
    // Bundle from a private ref so the source branch can move once resolved.
    const snapshot = join(work, 'snapshot.git')
    initBare(work, snapshot)
    git(snapshot, 'fetch', '--no-tags', '--no-write-fetch-head', source, commit)
    requireThat(git(snapshot, 'cat-file', '-t', commit) === 'commit', 'Expected a commit')
    let candidateBase
    let priorSizes
    if (previous?.updateId) {
      const owner = await validateRepository(root, previous.repoId)
      const store = createFsStore(root)
      const read = id => readSignedGitRecord(store, id)
      const signedUpdate = await readAuthorizedUpdate(read, previous.repoId, owner, previous.updateId)
      const { body: selected } = signedUpdate
      const policyId = previous.policyId ?? selected.policy
      const policies = await readWriterPolicies(read, previous.repoId, owner, policyId)
      const policy = policies.get(policyId)
      requireThat(writerAllowed(policy, identity.author, owner, ref), 'This identity is not a writer for this ref')
      if (policy && push) {
        requireThat(writerAllowed(policy, recordAuthor(push.announcement), owner, ref),
          'Push requester is not a writer for this ref')
      }
      requireThat(!policy || selected.policy === policyId || previous.updateId === policy.base,
        'Sync the active writer policy base before publishing')
      verifyFastForward(snapshot, selected.commit, commit)
      await verifyAcceptedProposal(read, previous.repoId, owner,
        { proposal, previous: previous.updateId, ref, commit, policy: policyId }, identity.author, snapshot)
      if (!full && !proposal && !mergeParents.length && selected.commit !== commit) {
        const plan = await bundlePayloadPlan(signedUpdate,
          id => readAuthorizedUpdate(read, previous.repoId, owner, id))
        if (plan.length <= maxBundleIncrements) {
          try {
            priorSizes = await Promise.all(plan.map(async ({ body }) =>
              validateManifest(await store.getBlock(body.bundle.id, maxManifest)).size))
          } catch {
            // A missing or invalid manifest cannot establish a byte budget.
          }
          if (priorSizes?.every(size => Number.isSafeInteger(size) && size > 0)) {
            candidateBase = selected.commit
          }
        }
      }
    } else if (previous) {
      const owner = await validateRepository(root, previous.repoId)
      const repository = await readGitRecord(root, owner, previous.repoId)
      requireThat((repository.defaultRef ?? 'refs/heads/master') === ref,
        'Initial update must use the repository default branch')
      const policyId = previous.policyId
      if (policyId) {
        const store = createFsStore(root)
        const policies = await readWriterPolicies(id => readSignedGitRecord(store, id),
          previous.repoId, owner, policyId)
        const policy = policies.get(policyId)
        requireThat(policy?.base === previous.repoId && policy.ref === ref &&
          writerAllowed(policy, identity.author, owner, ref), 'This identity is not a writer for this ref')
      } else requireThat(identity.author === owner, 'Only the repository owner may publish its first update')
    }
    git(snapshot, 'update-ref', ref, commit)
    const bundle = join(work, 'source.bundle')
    if (candidateBase) {
      git(snapshot, 'bundle', 'create', bundle, ref, '^' + candidateBase)
      const [checkpointBytes, ...incrementBytes] = priorSizes
      let prerequisites
      try {
        prerequisites = readBundlePrerequisites(bundle)
      } catch {
        // A candidate outside the supported header format needs a full bundle.
      }
      if (!prerequisites || !prerequisitesWithin(snapshot, prerequisites, candidateBase) ||
        checkpointDue(checkpointBytes, incrementBytes, statSync(bundle).size)) {
        rmSync(bundle)
        candidateBase = undefined
      }
    }
    if (!candidateBase) git(snapshot, 'bundle', 'create', bundle, ref)
    const bundleId = await storeBundle(root, bundle)
    const descriptor = candidateBase
      ? { format: incrementalBundleFormat, id: bundleId, baseCommit: candidateBase }
      : { format: fullBundleFormat, id: bundleId }

    // Updates and receipts carry the writer's profile, even when someone else pushed.
    const profile = await publishingProfile(profileRoot, identity.author)
    const repoId = previous?.repoId ??
      await writeGitRecord(root, identity, { anbot: 1, type: 'git-repo', name, defaultRef: ref }, '', profile)
    const pushId = push && await writeGitRecord(root, identity, {
      anbot: 1, type: 'git-push-receipt', repo: { format: 'anproto', id: repoId }, ...push
    }, '', profile)
    const updateId = await writeGitRecord(root, identity, {
      anbot: 1, type: 'git-update', repo: { format: 'anproto', id: repoId },
      ref, objectFormat: 'sha1', commit, bundle: descriptor,
      previous: previous?.updateId ?? null, policy: previous?.policyId ?? undefined,
      mergeParents: mergeParents.length ? mergeParents : undefined, proposal, pushId
    }, '', profile)
    const selection = { repoId, ref, updateId, policyId: previous?.policyId }
    await materialize(root, selection, work)
    const current = readState(root, 'selected.json')
    requireThat(current?.updateId === previous?.updateId && current?.policyId === previous?.policyId,
      'Selection changed. Fetch and retry.')
    const installed = persist(root, 'selected.json', JSON.stringify(selection), Boolean(previous))
    requireThat(installed, 'Another process made the first publication. Retry with its branch.')
    return { repoId, updateId, commit }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function setGitWriters(root, identity, writers) {
  const store = createFsStore(root)
  const selection = await store.getSelection()
  requireThat(selection, 'Publish or sync a repository before setting writers')
  const { repoId, ref, updateId, policyId } = selection
  const owner = await validateRepository(root, repoId)
  const read = id => readSignedGitRecord(store, id)
  const policies = await readWriterPolicies(read, repoId, owner, policyId)
  const currentPolicy = policies.get(policyId)
  if (writers === undefined) {
    return { repoId, ref, owner, policyId: policyId ?? null, epoch: currentPolicy?.epoch ?? 0,
      writers: currentPolicy?.writers ?? [] }
  }
  requireThat(identity.author === owner, 'Only the repository owner can set writers')
  const epoch = (currentPolicy?.epoch ?? 0) + 1
  const id = await writeGitRecord(root, identity, {
    anbot: 1, type: 'git-writers', repo: { format: 'anproto', id: repoId },
    ref, epoch, previousPolicy: policyId ?? null, base: updateId ?? repoId, writers
  })
  const current = readState(root, 'selected.json')
  requireThat(current?.updateId === updateId && current.policyId === policyId, 'Selection changed. Sync and retry.')
  persist(root, 'selected.json', JSON.stringify({ ...selection, policyId: id }), true)
  return { repoId, ref, policyId: id, epoch, writers }
}

export async function createEmptyRepository(root, identity, name, ref = 'refs/heads/master') {
  requireThat(typeof name === 'string' && name.trim().length > 0 && name.length <= 120,
    'Repository name must be between 1 and 120 characters')
  requireThat(ref.startsWith('refs/heads/'), 'Default branch must be a branch name')
  const current = readState(root, 'selected.json')
  requireThat(!current, 'This data directory already selects a repository')
  const repoId = await writeGitRecord(root, identity, {
    anbot: 1, type: 'git-repo', name: name.trim(), defaultRef: ref
  })
  const selection = { repoId, ref, updateId: null, policyId: null }
  await createFsStore(root).putSelection(selection)
  return { ...selection, repoHash: recordPath(repoId), owner: identity.author }
}

export async function authorizeSharedPush(root, author, ref) {
  const store = createFsStore(root)
  const selection = await store.getSelection()
  requireThat(selection?.ref === ref, 'Push targets another ref')
  if (!selection.policyId) return
  const owner = await validateRepository(root, selection.repoId)
  const policies = await readWriterPolicies(id => readSignedGitRecord(store, id),
    selection.repoId, owner, selection.policyId)
  requireThat(writerAllowed(policies.get(selection.policyId), author, owner, ref),
    'Push requester is not a writer for this ref')
}

export async function stageReceive(root, identity, directory) {
  const selection = readState(root, 'selected.json')
  const bare = await materialize(root, selection, directory)
  const { ref, updateId, repoId } = selection
  const before = gitOrNull(bare, 'rev-parse', ref)
  const hooks = join(bare, 'hooks')
  mkdirSync(hooks, { recursive: true })
  writeFileSync(join(hooks, 'pre-receive'), `#!/bin/sh
while read -r old new ref; do
  if [ "$ref" != "$ANBOT_RECEIVE_REF" ]; then
    echo "Only $ANBOT_RECEIVE_REF may be pushed" >&2
    exit 1
  fi
done
`, { mode: 0o700 })
  return {
    bare, hooks, ref,
    async publish({ identity: author, announcement }) {
      const commit = git(bare, 'rev-parse', ref)
      if (commit === before) return
      const intent = await verifyPushAnnouncement(announcement, author, repoId)
      requireThat(intent.ref === ref && intent.commit === commit, 'Announcement does not match pushed ref and commit')
      const range = before ? `${before}..${commit}` : commit
      const count = Number(git(bare, 'rev-list', '--count', range))
      const commits = git(bare, 'rev-list', '--max-count=20', range).split('\n').map(hash => ({
        hash, subject: git(bare, 'show', '-s', '--format=%<(240,trunc)%s', hash)
      }))
      return publish(root, identity, bare, ref.slice('refs/heads/'.length), undefined, updateId,
        { announcement, count, commits })
    }
  }
}

export async function readPushAnnouncements(root) {
  const selection = readState(root, 'selected.json')
  if (!selection) return []
  const { repoId, updateId } = selection
  if (!updateId) return []
  const publisher = await validateRepository(root, repoId)
  const store = createFsStore(root)
  const read = id => readSignedGitRecord(store, id)
  const seen = new Set()
  const posts = []
  const pending = [updateId]
  while (pending.length) {
    const id = pending.pop()
    if (seen.has(id)) continue
    seen.add(id)
    const { body: update, author } = await readAuthorizedUpdate(read, repoId, publisher, id)
    requireThat(update?.type === 'git-update' && update.repo?.id === repoId, 'Invalid Git update history')
    let push
    if (update.pushId && await store.getRecord(update.pushId)) {
      push = await readGitRecord(root, author, update.pushId)
      requireThat(push.type === 'git-push-receipt' && push.repo?.id === repoId, 'Invalid Git push receipt')
    }
    if (push) {
      const { announcement, count, commits } = push
      const post = await verifyPushReceipt(push, repoId)
      requireThat(post.ref === update.ref && post.commit === update.commit, 'Mismatched Git announcement')
      posts.push({ ...post, updateId: id, count, commits, record: announcement, receiptId: update.pushId })
    }
    pending.push(...updateParents(update).reverse())
  }
  return posts
}

export async function selectedRepository(root, verified) {
  const selection = readState(root, 'selected.json')
  requireThat(selection, 'Publish a repository before serving it')
  return selectedRepositoryById(root, recordPath(selection.repoId), verified)
}

export async function selectedRepositoryById(root, repoHash, verified, { allowFallback = true, store = createFsStore(root) } = {}) {
  requireThat(/^[A-Za-z0-9_-]{43}$/.test(repoHash), 'Invalid repository hash')
  let repoRecord
  const all = []
  const records = store.gitRecords ? store.gitRecords(repoHash) : store.publicRecords()
  for await (const record of records) {
    try {
      if (!isGitRecordType(await peekRecordType(record.content))) continue
      const { body } = await verifyGitRecord(record, recordAuthor(record))
      if (body.type === 'git-repo' && recordPath(record.id) === repoHash) repoRecord = { record, body }
      all.push({ record, body })
    } catch { /* Ignore unrelated or malformed records. */ }
  }
  requireThat(repoRecord, 'Repository not found')
  const { id: repoId } = repoRecord.record
  const owner = recordAuthor(repoRecord.record)
  const repo = repoRecord.body
  const repoSelections = join(root, 'repo-selections')
  const durable = readState(root, 'selected.json')
  const knownSelection = durable?.repoId === repoId
    ? durable : readState(repoSelections, repoHash + '.json')
  const candidates = all.filter(({ body }) => body.repo?.id === repoId)
  // Older seeds omitted defaultRef. Only an unambiguous owner-signed
  // branch can supply that missing hint. Never infer it from a third party.
  const ownerRefs = new Set(candidates
    .filter(({ record, body }) => body.type === 'git-update' && !body.policy &&
      recordAuthor(record) === owner && body.ref.startsWith('refs/heads/'))
    .map(({ body }) => body.ref))
  const ref = repo.defaultRef ?? (ownerRefs.size === 1 ? [...ownerRefs][0] : 'refs/heads/master')
  const knownPolicy = knownSelection?.repoId === repoId ? knownSelection.policyId : null
  const read = id => readSignedGitRecord(store, id)
  let { id: policyId, policies } = await chooseWriterPolicy(
    read, repoId, owner, knownPolicy, candidates, ref)
  let policy = policies.get(policyId)
  const updates = candidates.filter(({ record, body }) => body.type === 'git-update' && body.ref === ref &&
    (!policyId || body.policy === policyId) &&
    (!body.policy || policies.has(body.policy)) && writerAllowed(policies.get(body.policy), recordAuthor(record), owner, ref))
  let choices = updates
  if (policyId) {
    const eligible = updates.filter(({ body }) => body.policy === policyId)
    if (eligible.length) {
      const history = await walkWriterEpoch(read, repoId, owner, policyId, policy,
        eligible.map(({ record }) => record.id))
      const parentIds = new Set([...history.values()].flatMap(entry => updateParents(entry.body)))
      choices = eligible.filter(({ record }) => !parentIds.has(record.id))
    } else if (policy.base !== repoId) {
      const base = await read(policy.base)
      choices = [{ record: base.record, body: base.body }]
    } else choices = []
  } else {
    const parentIds = new Set(updates.flatMap(({ body }) => updateParents(body)))
    choices = updates.filter(({ record }) => !parentIds.has(record.id))
  }
  checkConflictingTips(choices)
  choices.sort((a, b) => a.record.id.localeCompare(b.record.id))
  const update = choices.at(-1)
  let selection = { repoId, ref, updateId: update?.record.id ?? null, policyId: policyId ?? null }
  const { updateId } = selection
  let key = JSON.stringify([repoId, selection.ref, updateId])
  let bare = verified.get(key)
  if (!bare || !existsSync(bare)) {
    const cache = join(root, 'cache')
    mkdirSync(cache, { mode: 0o700, recursive: true })
    let work = mkdtempSync(join(cache, 'publication-'))
    try {
      try {
        bare = await materialize(root, selection, work, store)
      } catch (error) {
        if (!allowFallback) {
          error.gitPolicyId = selection.policyId
          error.gitPending = update && { commit: update.body.commit, updateId: update.record.id }
        }
        if (!allowFallback || !knownSelection?.updateId || knownSelection.updateId === selection.updateId) throw error
        rmSync(work, { recursive: true, force: true })
        work = mkdtempSync(join(cache, 'publication-'))
        selection = { ...knownSelection }
        policyId = knownSelection.policyId ?? null
        policies = policyId ? await readWriterPolicies(read, repoId, owner, policyId) : new Map()
        policy = policies.get(policyId)
        key = JSON.stringify([repoId, selection.ref, selection.updateId])
        bare = await materialize(root, selection, work, store)
      }
      rmSync(join(work, 'recover.bundle'), { force: true })
      verified.set(key, bare)
      mkdirSync(repoSelections, { mode: 0o700, recursive: true })
      persist(repoSelections, repoHash + '.json', JSON.stringify(selection), true)
    } catch (error) {
      rmSync(work, { recursive: true, force: true })
      throw error
    }
  }
  return { repoId, ref: selection.ref, updateId: selection.updateId,
    commit: selection.updateId ? git(bare, 'rev-parse', selection.ref) : null, policyId: policyId ?? null,
    policyEpoch: policy?.epoch ?? 0, writers: policy?.writers ?? [], bare, owner, name: repo.name }
}

// Prepare an unsigned, exact candidate for an upstream writer to review and
// sign in the browser. A full fork bundle can be reused only when it names the
// very same target ref. An incremental fork head gets a new full bundle.
export async function prepareMergeAcceptance(root, repoHash, proposalId, verified) {
  const store = createFsStore(root)
  const read = id => readSignedGitRecord(store, id)
  const selected = await selectedRepositoryById(root, repoHash, verified, { allowFallback: false })
  const { body: proposal } = await read(proposalId)
  requireThat(proposal.type === 'git-merge-proposal' && proposal.upstream.id === selected.repoId &&
    proposal.upstream.update === selected.updateId && proposal.ref === selected.ref,
    'Merge proposal no longer matches the upstream head')
  const fork = await read(proposal.fork.id)
  const { body: tip } = await readAuthorizedUpdate(read, proposal.fork.id, fork.author, proposal.fork.update)
  requireThat(tip.ref === selected.ref, 'Fork bundle names another ref; prepare a new upstream bundle')
  const fields = {
    anbot: 1, type: 'git-update', repo: { format: 'anproto', id: selected.repoId },
    ref: selected.ref, objectFormat: 'sha1', commit: proposal.fork.commit,
    bundle: tip.bundle, previous: selected.updateId, proposal: proposalId,
    ...(selected.policyId ? { policy: selected.policyId } : {})
  }
  const directory = mkdtempSync(join(root, '.proposal-'))
  try {
    const { bare } = await repositoryAtUpdate(root, recordPath(proposal.fork.id), proposal.fork.update, directory)
    await verifyAcceptedProposal(read, selected.repoId, selected.owner, fields, selected.owner, bare)
    requireThat(git(bare, 'rev-parse', selected.ref) === fields.commit, 'Fork commit does not match the proposal')
    if (tip.bundle.format !== fullBundleFormat) {
      // An acceptance needs a full bundle. Pack output can vary, so remember the
      // one offered for review: the signed acceptance must name the same bundle.
      const prepared = 'proposal-bundle-' + recordPath(proposalId) + '.json'
      let id = readState(root, prepared)?.id
      if (!id) {
        const file = join(directory, 'acceptance.bundle')
        git(bare, 'bundle', 'create', file, selected.ref)
        id = await storeBundle(root, file)
        if (!persist(root, prepared, JSON.stringify({ id }))) ({ id } = readState(root, prepared))
      }
      fields.bundle = { format: fullBundleFormat, id }
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
  return { owner: selected.owner, fields }
}

// Check the signed candidate against a fresh preflight, never accept a
// stale browser preview or any caller-supplied replacement bundle.
export async function submitMergeAcceptance(root, repoHash, record, verified) {
  const store = createFsStore(root)
  const author = recordAuthor(record)
  const { body } = await verifyGitRecord(record, author)
  requireThat(body.type === 'git-update' && body.proposal &&
    recordPath(body.repo.id) === repoHash, 'Expected a signed proposal acceptance')
  const selected = await selectedRepositoryById(root, repoHash, verified, { allowFallback: false })
  requireThat(writerAllowed(selected, author, selected.owner, body.ref), 'Signer cannot update this ref')
  if (selected.updateId === record.id) return { id: record.id, status: 'published' }
  const { fields } = await prepareMergeAcceptance(root, repoHash, body.proposal, verified)
  requireThat(body.ref === fields.ref && body.commit === fields.commit &&
    body.previous === fields.previous && body.policy === fields.policy &&
    body.bundle.id === fields.bundle.id && body.bundle.format === fields.bundle.format &&
    !body.pushId && !body.mergeParents, 'Signed acceptance differs from the prepared proposal')
  // A local concurrent change should fail closed before publishing. Peers
  // independently validate the same signed ancestry and detect conflicts.
  const current = await selectedRepositoryById(root, repoHash, verified, { allowFallback: false })
  requireThat(current.updateId === fields.previous && (current.policyId ?? undefined) === fields.policy,
    'Upstream changed. Refresh the proposal before accepting.')
  const durable = await store.getSelection()
  await store.putRecord(record.id, new TextEncoder().encode(JSON.stringify(record)))
  // The public signed record is authoritative. Also refresh the CLI
  // selection if it is serving this very repo, rather than leaving its
  // branch behind the browser acceptance. Do not touch another repo.
  if (durable?.repoId === current.repoId &&
      durable.updateId === fields.previous) {
    try {
      await store.putSelection({ repoId: current.repoId, ref: fields.ref,
        updateId: record.id, policyId: current.policyId }, durable)
    } catch { /* Another local writer moved the selection; readers reconcile signed records. */ }
  }
  return { id: record.id, status: 'published' }
}

// Resolve a signed revision only along the selected, materialized branch history.
export async function publishedUpdate(root, selected, hash, store = createFsStore(root)) {
  const wanted = base64Encode(decodeHash(hash, 32, true))
  const pending = [selected.updateId]
  const seen = new Set()
  while (pending.length) {
    const id = pending.pop()
    if (!id || seen.has(id)) continue
    requireThat(seen.size < 32768, 'Update history exceeds limit')
    seen.add(id)
    const { body } = await readSignedGitRecord(store, id)
    if (id === wanted) return { id, commit: body.commit, ref: body.ref }
    pending.push(...updateParents(body))
  }
  return null
}

export async function repositoryAtUpdate(root, repoHash, updateId, directory) {
  requireThat(/^[A-Za-z0-9_-]{43}$/.test(repoHash), 'Invalid repository hash')
  const store = createFsStore(root)
  const repoId = base64Encode(decodeHash(repoHash, 32, true))
  const owner = await validateRepository(root, repoId)
  const update = await readAuthorizedUpdate(id => readSignedGitRecord(store, id), repoId, owner, updateId)
  requireThat(update.body.type === 'git-update', 'Update hash does not identify a repository revision')
  const selection = { repoId, ref: update.body.ref, updateId, policyId: update.body.policy ?? null }
  const bare = await materialize(root, selection, directory)
  return { repoId, ref: selection.ref, updateId, commit: update.body.commit, bare }
}

// Verify a selection through the full materialize path in a disposable
// directory, without keeping the bare repository. Sync uses this to check
// a pulled update before advancing the selection.
export async function verifySelection(root, selection) {
  const directory = mkdtempSync(join(root, '.verify-'))
  try {
    const bare = await materialize(root, selection, directory)
    const previous = readState(root, 'selected.json')
    if (previous?.updateId && previous.updateId !== selection.updateId) {
      requireThat(previous.repoId === selection.repoId && previous.ref === selection.ref,
        'Git update does not match the selected repository and ref')
      const author = await readRecordAuthor(root, previous.repoId)
      const store = createFsStore(root)
      const { body: selected } = await readAuthorizedUpdate(
        id => readSignedGitRecord(store, id), previous.repoId, author, previous.updateId)
      verifyFastForward(bare, selected.commit, git(bare, 'rev-parse', selection.ref))
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export async function repositoryName(root, repoId) {
  const author = await readRecordAuthor(root, repoId)
  const repo = await readGitRecord(root, author, repoId)
  requireThat(repo?.anbot === 1 && repo.type === 'git-repo' &&
    typeof repo.name === 'string', 'Invalid repository record')
  return repo.name
}

export function listCommits(bare, ref, limit, skip = 0) {
  requireThat(Number.isSafeInteger(limit) && limit > 0 && limit <= 100, 'Invalid commit limit')
  requireThat(Number.isSafeInteger(skip) && skip >= 0 && skip <= 1000000, 'Invalid commit offset')
  const output = git(bare, 'log', `-n${limit}`, `--skip=${skip}`, '--format=%H%x00%an%x00%aI%x00%s%x1e', ref)
  return parseCommitLog(output)
}

function parseCommitLog(output) {
  return output.split('\x1e').map(record => record.replace(/^\n/, '')).filter(Boolean).map(record => {
    const [hash, author, date, subject] = record.split('\x00')
    return { hash, author, date, subject }
  })
}

export function readCommit(bare, hash) {
  requireThat(/^[0-9a-f]{40}$/.test(hash), 'Invalid commit')
  if (gitOrNull(bare, 'cat-file', '-t', hash) !== 'commit') return null
  const output = git(bare, 'log', '-1', '--format=%H%x00%an%x00%ae%x00%aI%x00%P%x00%B', hash)
  const [found, author, email, date, parents, ...rest] = output.split('\x00')
  return {
    hash: found, author, email, date,
    parents: parents ? parents.split(' ').filter(Boolean) : [],
    message: rest.join('\x00')
  }
}

// Parse the combined --raw --numstat -z output of `git show` or `git diff`.
// Raw entries come first, numstat entries second; both are matched by path
// (the new path for renames and copies).
function parseRawNumstat(output) {
  const tokens = output.split('\0').filter(Boolean)
  const raw = []
  const counts = new Map()
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token.startsWith(':')) {
      const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d{0,3})$/.exec(token)
      if (!match) continue
      const [, oldMode, newMode, , , status] = match
      let path = tokens[++index]
      if (path === undefined) break
      let oldPath = null
      if (status === 'R' || status === 'C') {
        oldPath = path
        path = tokens[++index]
        if (path === undefined) break
      }
      raw.push({ oldMode, newMode, status, oldPath, path })
    } else {
      const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(token)
      if (!match) continue
      let path = match[3]
      if (!path) {
        index += 2
        path = tokens[index]
        if (!path) continue
      }
      const count = value => value === '-' ? null : Number(value)
      counts.set(path, { added: count(match[1]), removed: count(match[2]) })
    }
  }
  return raw.map(entry => {
    const count = counts.get(entry.path) ?? { added: null, removed: null }
    return {
      path: entry.path, oldPath: entry.oldPath, status: entry.status,
      oldMode: entry.oldMode, newMode: entry.newMode,
      modeChanged: entry.oldMode !== entry.newMode,
      binary: count.added === null, added: count.added, removed: count.removed
    }
  })
}

// Merge commits report their first-parent diff: what the merge brought in.
export function commitFiles(bare, hash) {
  const output = git(bare, 'show', '-m', '--first-parent', '--raw', '--numstat', '-z', '--format=', hash)
  return parseRawNumstat(output)
}

const maxDiffShown = 262144

export function commitDiff(bare, hash, path) {
  const bytes = gitBuffer(bare, 'show', '-m', '--first-parent', '--format=', '--no-ext-diff', hash, '--', ':(literal)' + path)
  if (bytes.length > maxDiffShown) {
    return {
      truncated: true, shownBytes: maxDiffShown,
      text: new TextDecoder().decode(bytes.subarray(0, maxDiffShown))
    }
  }
  return { text: new TextDecoder().decode(bytes) }
}

export function blobExists(bare, ref, path) {
  return gitOrNull(bare, 'cat-file', '-t', `${ref}:${path}`) === 'blob'
}

const maxTreeEntries = 1000

export function listTree(bare, ref, path) {
  if (path) {
    if (gitOrNull(bare, 'cat-file', '-t', `${ref}:${path}`) !== 'tree') return null
  }
  const spec = path ? `${ref}:${path}` : ref
  let bytes
  try {
    bytes = gitBuffer(bare, 'ls-tree', '-l', '-z', spec)
  } catch {
    return null
  }
  const output = new TextDecoder().decode(bytes)
  if (output === '') return { entries: [], truncated: false }
  const entries = output.split('\0').filter(Boolean).map(record => {
    const tab = record.indexOf('\t')
    const [mode, type, oid, size] = record.slice(0, tab).split(' ').filter(Boolean)
    return { mode, type, oid, size: size === '-' ? null : Number(size), name: record.slice(tab + 1) }
  })
  return { entries: entries.slice(0, maxTreeEntries), truncated: entries.length > maxTreeEntries }
}

const maxBlobRead = 4 * 1024 * 1024
const maxBlobShown = 262144

export function readBlob(bare, ref, path) {
  const spec = `${ref}:${path}`
  if (gitOrNull(bare, 'cat-file', '-t', spec) !== 'blob') return null
  const size = Number(git(bare, 'cat-file', '-s', spec))
  if (size > maxBlobRead) return { size, tooLarge: true }
  const bytes = gitBuffer(bare, 'cat-file', '-p', spec)
  requireThat(bytes.length === size, 'Unexpected blob size')
  if (bytes.includes(0)) return { size, binary: true }
  if (size > maxBlobShown) {
    return {
      size, truncated: true, shownBytes: maxBlobShown,
      text: new TextDecoder().decode(bytes.subarray(0, maxBlobShown))
    }
  }
  try {
    return { size, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  } catch {
    return { size, binary: true }
  }
}

export function readBlobBytes(bare, ref, path) {
  const spec = `${ref}:${path}`
  if (gitOrNull(bare, 'cat-file', '-t', spec) !== 'blob') return null
  const size = Number(git(bare, 'cat-file', '-s', spec))
  if (size > maxBlobRead) return { size, tooLarge: true }
  const bytes = gitBuffer(bare, 'cat-file', '-p', spec)
  requireThat(bytes.length === size, 'Unexpected blob size')
  return { size, bytes }
}

function treeEntry(bare, rev, path) {
  const slash = path.lastIndexOf('/')
  const parent = slash === -1 ? '' : path.slice(0, slash)
  const name = slash === -1 ? path : path.slice(slash + 1)
  const listing = listTree(bare, rev, parent)
  if (!listing) return null
  return listing.entries.find(candidate => candidate.name === name) ?? null
}

export function blobMode(bare, ref, path) {
  const entry = treeEntry(bare, ref, path)
  return entry ? entry.mode : null
}

export function commitExists(bare, hash) {
  if (!/^[0-9a-f]{40}$/.test(hash)) return false
  return gitOrNull(bare, 'cat-file', '-t', hash) === 'commit'
}

// The entry type from the tree listing, so submodule entries resolve to
// 'commit' even when their commit object is not in this repository.
export function treeEntryType(bare, rev, path) {
  const entry = treeEntry(bare, rev, path)
  return entry ? entry.type : null
}

const maxRefs = 200

export function listRefs(bare) {
  const output = git(bare, 'for-each-ref',
    '--format=%(refname)%00%(objecttype)%00%(objectname)%00%(*objectname)%00%(subject)%00%(taggerdate:iso)',
    'refs/heads', 'refs/tags')
  const branches = []
  const tags = []
  for (const line of output.split('\n').filter(Boolean)) {
    const [refname, objecttype, objectname, peeled, subject, taggerdate] = line.split('\0')
    if (!refname) continue
    if (refname.startsWith('refs/heads/')) {
      branches.push({ name: refname.slice('refs/heads/'.length), ref: refname, commit: objectname })
    } else if (refname.startsWith('refs/tags/')) {
      const annotated = objecttype === 'tag'
      tags.push({
        name: refname.slice('refs/tags/'.length), ref: refname,
        commit: annotated && peeled ? peeled : objectname,
        kind: annotated ? 'annotated' : 'lightweight',
        tagObject: annotated ? objectname : null,
        subject: annotated ? subject : null,
        date: annotated && taggerdate ? taggerdate : null
      })
    }
  }
  return { branches: branches.slice(0, maxRefs), tags: tags.slice(0, maxRefs) }
}

export function resolveRefCommit(bare, ref) {
  return gitOrNull(bare, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)
}

// Resolve a revision token to a commit: a full 40-character commit ID, or a
// branch or tag name under refs/heads/ or refs/tags/. A 40-hex token is
// always a commit ID, never a ref name. Returns null when the token is
// well-formed but does not exist; throws on a malformed token.
export function resolveRevision(bare, revision) {
  requireThat(typeof revision === 'string' && revision.length >= 1 && revision.length <= 128,
    'Invalid revision')
  if (/^[0-9a-f]{40}$/.test(revision)) {
    if (gitOrNull(bare, 'cat-file', '-t', revision) !== 'commit') return null
    return { kind: 'commit', hash: revision }
  }
  requireThat(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(revision) && !revision.includes('..') &&
    !revision.endsWith('/') && !revision.endsWith('.lock') && !revision.includes('//'),
    'Invalid revision')
  for (const [kind, prefix] of [['branch', 'refs/heads/'], ['tag', 'refs/tags/']]) {
    const hash = gitOrNull(bare, 'rev-parse', '--verify', '--quiet', `${prefix}${revision}^{commit}`)
    if (hash) return { kind, name: revision, hash }
  }
  return null
}

export function mergeBase(bare, a, b) {
  return gitOrNull(bare, 'merge-base', a, b)
}

const maxCompareCommits = 100
const maxCompareFiles = 200

export function compareCommits(bare, base, head, limit = maxCompareCommits) {
  requireThat(Number.isSafeInteger(limit) && limit > 0 && limit <= maxCompareCommits,
    'Invalid commit limit')
  const output = git(bare, 'log', `-n${limit}`, '--format=%H%x00%an%x00%aI%x00%s%x1e', `${base}..${head}`)
  const commits = parseCommitLog(output)
  const total = Number(git(bare, 'rev-list', '--count', `${base}..${head}`))
  return { commits, total }
}

export function compareFiles(bare, base, head) {
  const output = git(bare, 'diff', '--raw', '--numstat', '-z', '--find-renames', base, head)
  const files = parseRawNumstat(output)
  return { files: files.slice(0, maxCompareFiles), total: files.length, truncated: files.length > maxCompareFiles }
}

export function compareDiff(bare, base, head, path) {
  const bytes = gitBuffer(bare, 'diff', '--no-ext-diff', base, head, '--', ':(literal)' + path)
  if (bytes.length > maxDiffShown) {
    return {
      truncated: true, shownBytes: maxDiffShown,
      text: new TextDecoder().decode(bytes.subarray(0, maxDiffShown))
    }
  }
  return { text: new TextDecoder().decode(bytes) }
}

export function clonePath(repoId) {
  return `/git/${recordPath(repoId)}.git`
}

// Fork: new repo record anchored to an exact upstream head, selected in
// this data directory, then first update published from source. Use a
// fresh --data (identity via --identity-data) per fork.
export async function createFork(root, identity, source, branch, name, upstream) {
  const ref = `refs/heads/${branch}`
  requireThat(!readState(root, 'selected.json'), 'This data directory already selects a repository; use fresh --data for a fork')
  const store = createFsStore(root)
  const upstreamUpdate = await readSignedGitRecord(store, upstream.update)
  requireThat(upstreamUpdate.body.type === 'git-update' &&
    upstreamUpdate.body.repo.id === upstream.id && upstreamUpdate.body.ref === ref &&
    upstreamUpdate.body.commit === upstream.commit, 'Upstream head does not match the stored signed update')
  const repoId = await writeGitRecord(root, identity, {
    anbot: 1, type: 'git-repo', name, defaultRef: ref,
    forkOf: { format: 'anproto', id: upstream.id, update: upstream.update, commit: upstream.commit }
  })
  persist(root, 'selected.json', JSON.stringify({ repoId, ref, updateId: null, policyId: null }))
  const result = await publish(root, identity, source, branch, name, undefined, undefined)
  return { ...result, forkOf: upstream }
}

// Proposal: pin upstream + fork heads; moves no ref. Both updates must
// already be in the local store so pins are verified, not asserted.
export async function createProposal(root, identity, upstream, fork) {
  const store = createFsStore(root)
  const read = id => readSignedGitRecord(store, id)
  const up = await read(upstream.update)
  const fk = await read(fork.update)
  for (const [head, entry] of [[upstream, up], [fork, fk]]) {
    requireThat(entry.body.type === 'git-update' && entry.body.repo.id === head.id &&
      entry.body.commit === head.commit, 'Pinned head does not match the stored signed update')
  }
  requireThat(up.body.ref === fk.body.ref, 'Fork and upstream refs differ')
  const forkRepo = await read(fork.id)
  requireThat(forkRepo.body.type === 'git-repo' &&
    forkRepo.body.forkOf?.id === upstream.id, 'Fork is not anchored to this upstream')
  const proposalId = await writeGitRecord(root, identity, {
    anbot: 1, type: 'git-merge-proposal', ref: up.body.ref,
    upstream: { format: 'anproto', id: upstream.id, update: upstream.update, commit: upstream.commit },
    fork: { format: 'anproto', id: fork.id, update: fork.update, commit: fork.commit }
  })
  return { proposalId, ref: up.body.ref, upstream, fork }
}
