import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
import test from 'node:test'

const script = fileURLToPath(new URL('../git-publication-status.mjs', import.meta.url))
const hash = 'A'.repeat(43)
const publicUrl = `https://anproto.com/git/${hash}.git`

test('publication status reports exact live refs and a repository-wide pending marker', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'apds-publication-status-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { ...process.env, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const status = exit => {
    const result = spawnSync(process.execPath, [script, '--json', '--refs-only'], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, exit, result.stdout + result.stderr)
    return JSON.parse(result.stdout)
  }
  git('init', '-b', 'publish/me')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  git('commit', '--allow-empty', '-m', 'first')
  const first = git('rev-parse', 'HEAD')
  git('commit', '--allow-empty', '-m', 'second')
  const head = git('rev-parse', 'HEAD')
  const ref = 'refs/heads/publish/me'
  for (const name of ['public', 'github', 'ssb']) {
    const path = join(cwd, name + '.git')
    git('init', '--bare', path)
    git('remote', 'add', name, path)
  }
  git('config', `url.${join(cwd, 'public.git')}.insteadOf`, publicUrl)
  git('remote', 'add', 'publish', `anproto://${hash}`)
  git('remote', 'add', 'origin', join(cwd, 'absent'))
  git('push', 'public', `HEAD:${ref}`)
  git('push', 'github', `${first}:${ref}`)
  const incomplete = status(1)
  assert.equal(incomplete.complete, false)
  assert.equal(incomplete.head, head)
  assert.equal(incomplete.branch, 'publish/me')
  assert.deepEqual(incomplete.refs.anproto, { remote: publicUrl, status: 'match', commit: head })
  assert.deepEqual(incomplete.refs.github, { remote: 'github', status: 'mismatch', commit: first })
  assert.deepEqual(incomplete.refs.ssb, { remote: 'ssb', status: 'missing' })

  git('push', 'github', `HEAD:${ref}`)
  git('push', 'ssb', `HEAD:${ref}`)
  assert.equal(status(0).complete, true)
  const missing = spawnSync(process.execPath, [script, '--json'], { cwd, env, encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.equal(JSON.parse(missing.stdout).feed.status, 'error')
  git('remote', 'remove', 'origin')
  git('remote', 'rename', 'github', 'origin')
  assert.equal(status(0).refs.github.remote, 'origin')

  const markerDir = join(cwd, '.local', 'state', 'apds-git', hash)
  mkdirSync(markerDir, { recursive: true })
  const marker = join(markerDir, 'pending.json')
  writeFileSync(marker, JSON.stringify({ commit: first }))
  assert.deepEqual(status(1).pending, { status: 'pending', commit: first })
  writeFileSync(marker, '{}')
  assert.equal(status(1).pending.status, 'error')
  git('remote', 'set-url', 'ssb', join(cwd, 'absent'))
  assert.equal(status(1).refs.ssb.status, 'error')
})
