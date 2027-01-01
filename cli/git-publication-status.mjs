#!/usr/bin/env node
import { verifyGitRecord } from './git-records.mjs'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const repositoryPattern = /^anproto:\/\/([A-Za-z0-9_-]{43})\/?$/
const usage = 'Usage: git-publication-status.mjs [--json] [--refs-only]'

async function git(...args) {
  const { stdout } = await exec('git', args, {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 15000
  })
  return stdout.trim()
}

function errorMessage(error) {
  if (error.killed) return 'Git query timed out'
  return error.stderr?.trim() || error.message
}

async function checkRef(remote, ref, head) {
  if (!remote) return { status: 'error', error: 'Remote is not configured' }
  try {
    const stdout = await git('ls-remote', '--refs', remote, ref)
    if (!stdout) return { status: 'missing' }
    const [commit, reportedRef] = stdout.split('\t')
    if (reportedRef !== ref || !commitPattern.test(commit)) {
      return { status: 'error', error: 'Unexpected Git ref response' }
    }
    return { status: commit === head ? 'match' : 'mismatch', commit }
  } catch (error) {
    return { status: 'error', error: errorMessage(error) }
  }
}

async function checkPending(repositoryHash) {
  if (!repositoryHash) return { status: 'error', error: 'ANProto repository is not configured' }
  const path = join(homedir(), '.local', 'state', 'apds-git', repositoryHash, 'pending.json')
  try {
    const { commit } = JSON.parse(await readFile(path, 'utf8'))
    if (!commitPattern.test(commit)) throw new Error('Invalid commit in pending marker')
    return { status: 'pending', commit }
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'clear' }
    return { status: 'error', error: error.message }
  }
}

async function checkFeed(hash, ref, head) {
  if (args.includes('--refs-only')) return { status: 'skipped' }
  try {
    if (!hash) throw Error('Missing repository hash')
    const path = join(homedir(), '.local', 'state', 'apds-git', hash, 'selected.json')
    const { updateId } = JSON.parse(await readFile(path, 'utf8'))
    if (!/^[A-Za-z0-9+/]{43}=$/.test(updateId)) throw Error('No signed update selected')
    async function read(origin) {
      const url = new URL('/records/sync', origin)
      url.searchParams.set('id', updateId)
      const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' })
      if (!response.ok) throw Error(url.host + ' returned HTTP ' + response.status)
      const { records } = await response.json()
      const record = records?.find(record => record.id === updateId)
      if (!record) throw Error('Missing update on ' + url.host)
      return record
    }
    const [local, remote] = await Promise.all([
      read(process.env.ANBOT_APDS_ORIGIN || 'http://127.0.0.1:9000'), read('https://apds.wiredove.net')
    ])
    if (remote.signature !== local.signature || remote.content !== local.content) throw Error('Signed envelopes differ')
    const author = remote.signature.slice(0, 44)
    const { body } = await verifyGitRecord(remote, author)
    if (body.type !== 'git-update' || body.repo.id !== Buffer.from(hash, 'base64url').toString('base64') ||
        body.ref !== ref || body.commit !== head) throw Error('Selected update does not publish this repository, branch and HEAD')
    return { status: 'match', updateId, author, authorPrevious: body.authorPrevious, name: body.name, image: body.image }
  } catch (error) {
    return { status: 'error', error: errorMessage(error) }
  }
}

async function publicationStatus() {
  const [head, ref, remoteList] = await Promise.all([
    git('rev-parse', '--verify', 'HEAD'),
    git('symbolic-ref', 'HEAD'),
    git('remote')
  ])
  if (!ref.startsWith('refs/heads/')) throw new Error('HEAD must point to a local branch')
  const remotes = remoteList.split('\n')
  const publishUrls = remotes.includes('publish')
    ? await git('remote', 'get-url', '--push', '--all', 'publish')
    : ''
  const repositoryHash = publishUrls.split('\n').map(url => repositoryPattern.exec(url)?.[1]).find(Boolean)
  const publicUrl = repositoryHash && `https://anproto.com/git/${repositoryHash}.git`
  const github = ['github', 'origin'].find(remote => remotes.includes(remote))
  const ssb = remotes.includes('ssb') ? 'ssb' : undefined
  const [anprotoRef, githubRef, ssbRef, pending, feed] = await Promise.all([
    checkRef(publicUrl, ref, head),
    checkRef(github, ref, head),
    checkRef(ssb, ref, head),
    checkPending(repositoryHash),
    checkFeed(repositoryHash, ref, head)
  ])
  const refs = {
    anproto: { remote: publicUrl, ...anprotoRef },
    github: { remote: github, ...githubRef },
    ssb: { remote: ssb, ...ssbRef }
  }
  const complete = Object.values(refs).every(result => result.status === 'match') && pending.status === 'clear' && feed.status !== 'error'
  return { complete, branch: ref.slice('refs/heads/'.length), head, repositoryHash, refs, pending, feed }
}

function printResult(result) {
  if (result.error) {
    console.error(result.error)
    return
  }
  console.log(`${result.branch} ${result.head}`)
  for (const [name, ref] of Object.entries(result.refs)) {
    console.log(`${name}: ${ref.status}${ref.commit ? ' ' + ref.commit : ''}${ref.error ? ' (' + ref.error + ')' : ''}`)
  }
  console.log('Signed feed update: ' + result.feed.status + ' ' + (result.feed.updateId || result.feed.error || ''))
  const { status, commit, error } = result.pending
  if (status === 'pending') console.log('Run git push again with the original signing identity to retry.')
  console.log(`Local pending marker: ${status}${commit ? ' ' + commit : ''}${error ? ' (' + error + ')' : ''}`)
  console.log(result.complete ? 'Publication refs verified' : 'Publication verification incomplete')
}

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--help') {
  console.log(usage)
} else if (args.some(arg => !['--json', '--refs-only'].includes(arg))) {
  console.error(usage)
  process.exitCode = 2
} else {
  let result
  try {
    result = await publicationStatus()
  } catch (error) {
    result = { complete: false, error: errorMessage(error) }
  }
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2))
  else printResult(result)
  process.exitCode = result.complete ? 0 : 1
}
