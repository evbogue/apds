import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { requireThat } from '../cli/core.mjs'
import { withGitPeers } from '../cli/peer-git.mjs'
import { gitEnv, gitOptions, repositoryAtUpdate } from '../cli/repository.mjs'
import { initializeStore } from '../cli/storage.mjs'
import { pullFromPeer } from '../cli/sync-loop.mjs'
import { readWorkspaceRelease } from './release-manifest.mjs'

async function startRelay(child) {
  const lines = createInterface({ input: child.stdout })
  const timeout = setTimeout(() => child.kill(), 10000)
  try {
    for await (const line of lines) {
      const match = /^APDS Node listening on 127\.0\.0\.1:(\d+)$/.exec(line)
      if (match) {
        child.stdout.resume()
        return 'http://127.0.0.1:' + match[1]
      }
    }
    throw Error('Local APDS relay did not start')
  } finally {
    clearTimeout(timeout)
    lines.close()
  }
}

function git(...args) {
  return execFileSync('git', [...gitOptions, ...args], {
    encoding: 'utf8', env: { ...gitEnv, GIT_ALLOW_PROTOCOL: 'file' },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: 'string' }, 'release-key': { type: 'string' },
    dest: { type: 'string' }, peer: { type: 'string', multiple: true }
  } })
  requireThat(values.manifest && values['release-key'] && values.dest && values.peer?.length,
    'Usage: node bootstrap/workspace.mjs --manifest FILE --release-key KEY --dest DIRECTORY --peer WS_URL [--peer WS_URL ...]')
  const manifest = await readWorkspaceRelease(JSON.parse(readFileSync(values.manifest, 'utf8')), values['release-key'])
  const destination = resolve(values.dest)
  requireThat(!existsSync(destination), 'Destination already exists: ' + destination)

  const work = mkdtempSync(join(dirname(destination), '.anproto-bootstrap-'))
  const workspace = join(work, 'workspace')
  mkdirSync(workspace)
  const env = { ...process.env, APDS_DATA_DIR: join(work, 'relay'), APDS_HOST: '127.0.0.1', APDS_PORT: '0' }
  delete env.APDS_PEER
  const relay = spawn(process.execPath, [fileURLToPath(new URL('../serve-node.mjs', import.meta.url))],
    { env, stdio: ['ignore', 'pipe', 'inherit'] })
  const stopped = once(relay, 'close')
  const previousOrigin = process.env.ANBOT_APDS_ORIGIN
  try {
    process.env.ANBOT_APDS_ORIGIN = await startRelay(relay)
    for (const entry of manifest.repositories) {
      const state = join(work, entry.path)
      initializeStore(state, work)
      await withGitPeers(values.peer, async peers => pullFromPeer(state, undefined, {
        transport: await peers.transport(entry.repo), expectedRepo: entry.repo, releaseRevision: entry
      }))
      const selected = await repositoryAtUpdate(state, entry.repo, entry.updateId,
        mkdtempSync(join(state, '.pinned-')))
      const checkout = join(workspace, entry.path)
      git('clone', '--quiet', '--no-local', '--branch', entry.ref.slice('refs/heads/'.length), '--', selected.bare, checkout)
      requireThat(git('-C', checkout, 'rev-parse', 'HEAD') === entry.commit, 'Wrong checked-out commit: ' + entry.path)
      git('-C', checkout, 'fsck', '--full')
      git('-C', checkout, 'remote', 'remove', 'origin')
    }
    mkdirSync(destination)
    renameSync(workspace, destination)
    console.log('Verified ' + manifest.release + ' in ' + destination)
  } finally {
    if (previousOrigin === undefined) delete process.env.ANBOT_APDS_ORIGIN
    else process.env.ANBOT_APDS_ORIGIN = previousOrigin
    relay.kill()
    await stopped
    rmSync(work, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (error) {
  console.error(error.stderr?.trim() || error.message)
  process.exitCode = 1
}
