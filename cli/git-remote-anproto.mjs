#!/usr/bin/env node
// Git remote helper for anproto://REPOSITORY_HASH. Git runs it for clone,
// fetch, pull and push. Updates are signed here with the pusher's own key and
// exchanged directly with APDS peers, so no writer service is involved.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

process.env.ANBOT_APDS_ORIGIN ??= 'http://127.0.0.1:9000'
const { base64Encode, decodeHash } = await import('./core.mjs')
const { readSignedGitRecord } = await import('./git-writers.mjs')
const { fetchUpdates, pullFromWebSocket, replicateToPeers } = await import('./replicate.mjs')
const { gitEnv, gitOptions, publish, repositoryAtUpdate } = await import('./repository.mjs')
const { createFsStore, initializeStore, loadIdentity, parseJson, persist, readOptional, requireThat } = await import('./storage.mjs')

const say = line => process.stdout.write(line + '\n')
const note = line => process.stderr.write('anproto: ' + line + '\n')

// Read the user's own Git configuration, including git -c overrides.
function config(name) {
  try {
    return execFileSync('git', ['config', '--get-all', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter(Boolean)
  } catch { return [] }
}

const repo = /^(?:anproto:\/\/)?([A-Za-z0-9_-]{43})\/?$/.exec(process.argv[3] ?? '')?.[1]
requireThat(repo, 'Use anproto://REPOSITORY_HASH')
const repoId = base64Encode(decodeHash(repo, 32, true))
const gitDir = resolve(execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim())
const peers = process.env.ANBOT_GIT_PEERS?.split(',').map(value => value.trim()).filter(Boolean) ?? config('anproto.peer')
if (!peers.length) peers.push(process.env.ANBOT_APDS_ORIGIN.replace(/^http/, 'ws'))

const states = join(homedir(), '.local', 'state', 'apds-git')
const root = join(states, repo)
mkdirSync(states, { recursive: true, mode: 0o700 })
initializeStore(root, states)
const store = createFsStore(root)
const pendingFile = join(root, 'pending.json')

function git(...args) {
  return execFileSync('git', [...gitOptions, '--git-dir', gitDir, ...args],
    { env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function contains(commit, ancestor) {
  try { git('merge-base', '--is-ancestor', ancestor, commit); return true } catch { return false }
}

// Checkouts on this machine share the repository state, one command at a time.
async function lock() {
  const path = join(root, 'helper.lock')
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 })
      process.on('exit', () => rmSync(path, { force: true }))
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(1))
      return
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    const owner = Number(readOptional(path)?.toString())
    if (owner) {
      try { process.kill(owner, 0) } catch (error) {
        if (error.code === 'ESRCH' && Number(readOptional(path)?.toString()) === owner) {
          rmSync(path, { force: true })
          continue
        }
      }
    }
    requireThat(attempt < 600, 'Another Git command is using ' + root)
    if (attempt === 10) note('waiting for another Git command on this repository')
    await sleep(200)
  }
}

// Returns the branch and its signed heads. Two writers who signed at the same
// time leave two heads. Fetch offers both, and pushing their merge joins them.
async function sync() {
  let conflict
  try {
    await pullFromWebSocket(root, peers, repo)
  } catch (error) {
    if (!error.conflictingTips) throw error
    conflict = error.conflictingTips
    await fetchUpdates(root, peers, repo, conflict)
  }
  const selection = await store.getSelection()
  requireThat(selection?.repoId === repoId, 'Could not select a branch. Conflicting updates: ' + conflict?.join(', '))
  const ids = conflict ?? [selection.updateId].filter(Boolean)
  const tips = await Promise.all(ids.map(async id =>
    ({ id, commit: (await readSignedGitRecord(store, id)).body.commit })))
  tips.sort((a, b) => (b.id === selection.updateId) - (a.id === selection.updateId))
  return { ref: selection.ref, selection, tips, conflict: Boolean(conflict) }
}

// Send the selected update. Retries repeat the saved signed record.
async function deliver({ repoId, updateId, commit }) {
  const { author, body } = await readSignedGitRecord(store, updateId)
  requireThat(body.type === 'git-update' && body.repo.id === repoId && body.commit === commit,
    'Pending Git update does not match the repository and commit')
  const journal = { repoId, updateId, commit, author, attemptedAt: Date.now() }
  // Keep the exact signed ID even if another fetch changes selected.json.
  persist(root, 'pending.json', JSON.stringify(journal), true)
  const results = await replicateToPeers(root, peers, [repoId, updateId], repoId, updateId)
  for (const { peer, confirmed, error } of results) {
    note(confirmed ? `${peer} has ${commit.slice(0, 7)}` : `${peer} is pending: ${error}`)
  }
  if (results.every(result => result.confirmed)) rmSync(pendingFile, { force: true })
  else {
    // Store peer positions only. Remote URLs can contain credentials.
    journal.confirmed = results.map(result => result.confirmed)
    persist(root, 'pending.json', JSON.stringify(journal), true)
    note('Publication incomplete. Run git push again to resend this signed update.')
  }
}

async function retryPending() {
  const bytes = readOptional(pendingFile)
  if (!bytes) return
  const pending = parseJson(bytes)
  const { commit, previous } = pending
  let { updateId } = pending
  if (updateId) {
    requireThat(pending.repoId === repoId, 'Pending publication belongs to a different repository')
  } else {
    // Migrate a pre-signing marker from an interrupted or older helper.
    const selection = await store.getSelection()
    if (selection?.updateId === previous || (!selection?.updateId && !previous)) {
      rmSync(pendingFile, { force: true })
      return
    }
    updateId = selection?.updateId
    requireThat(updateId, 'Cannot recover pending publication without a selected update')
  }
  note('resending the saved update for ' + commit.slice(0, 7))
  await deliver({ repoId, updateId, commit })
}

async function signer() {
  const directory = process.env.ANPROTO_ANNOUNCE_IDENTITY ?? config('anproto.identity').at(-1)
  requireThat(directory, 'Set anproto.identity or ANPROTO_ANNOUNCE_IDENTITY to your signing identity directory')
  const path = resolve(directory.replace(/^~(?=\/)/, homedir()))
  requireThat(!(statSync(join(path, 'identity.pem')).mode & 0o077), 'identity.pem needs owner-only permissions')
  return { path, identity: await loadIdentity(path) }
}

let state
let dryRun = false

async function push(spec) {
  const split = spec.indexOf(':')
  const source = spec.slice(0, split).replace(/^\+/, '')
  const destination = spec.slice(split + 1)
  try {
    requireThat(destination === state.ref, 'this repository publishes only ' + state.ref)
    requireThat(source, 'the published branch cannot be deleted')
    const commit = git('rev-parse', '--verify', source + '^{commit}')
    requireThat(state.tips.every(tip => contains(commit, tip.commit)), 'fetch first, signed updates only move forward')
    if (!dryRun && (state.conflict || state.tips[0]?.commit !== commit)) {
      requireThat(!readOptional(pendingFile), 'Previous publication still pending. Retry git push before signing a new update.')
      const { identity, path } = await signer()
      const { updateId } = state.selection
      persist(root, 'pending.json', JSON.stringify({ commit, previous: updateId }), true)
      const result = await publish(root, identity, gitDir, state.ref.slice('refs/heads/'.length), {
        expectedUpdate: updateId, profileRoot: path, commit,
        mergeParents: state.conflict ? state.tips.map(tip => tip.id).filter(id => id !== updateId) : []
      })
      note('signed update ' + result.updateId + ' as ' + identity.author)
      await deliver(result)
    }
    say('ok ' + destination)
  } catch (error) {
    say(`error ${destination} ${error.message.replace(/\s+/g, ' ')}`)
  }
}

async function fetchCommits(commits) {
  const scratch = mkdtempSync(join(root, '.fetch-'))
  try {
    for (const commit of new Set(commits)) {
      const tip = state.tips.find(tip => tip.commit === commit)
      requireThat(tip, 'Peers no longer offer ' + commit)
      const directory = mkdtempSync(join(scratch, 'update-'))
      const { bare } = await repositoryAtUpdate(root, repo, tip.id, directory)
      git('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
        '--no-auto-maintenance', bare, commit)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

let batch = []
async function run(line) {
  if (line === 'capabilities') {
    say('option\nfetch\npush\n')
  } else if (line.startsWith('option ')) {
    const [, name, value] = line.split(' ')
    if (name === 'dry-run') dryRun = value === 'true'
    say(['dry-run', 'verbosity', 'progress'].includes(name) ? 'ok' : 'unsupported')
  } else if (line === 'list' || line === 'list for-push') {
    await lock()
    if (line !== 'list' && !dryRun) await retryPending()
    state = await sync()
    const { ref, tips } = state
    if (tips.length) say(`${tips[0].commit} ${ref}\n@${ref} HEAD`)
    for (const { id, commit } of tips.slice(1)) {
      const name = `${ref}-conflict-${Buffer.from(id, 'base64').toString('hex').slice(0, 8)}`
      if (line === 'list') {
        say(`${commit} ${name}`)
        note('another writer published at the same time. Merge ' + name.slice('refs/heads/'.length) + ', then push')
      }
    }
    say('')
  } else if (line.startsWith('fetch ') || line.startsWith('push ')) {
    batch.push(line)
  } else if (line === '') {
    if (!batch.length) return false
    const lines = batch
    batch = []
    if (lines[0].startsWith('fetch ')) await fetchCommits(lines.map(item => item.split(' ')[1]))
    else for (const item of lines) await push(item.slice('push '.length))
    say('')
  } else throw Error('Unsupported Git helper command: ' + line)
  return true
}

try {
  for await (const line of createInterface({ input: process.stdin })) if (!await run(line)) break
  process.exit(0)
} catch (error) {
  process.stderr.write('fatal: ' + error.message + '\n')
  process.exit(1)
}
