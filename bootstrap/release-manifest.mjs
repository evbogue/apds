import { base64Encode, decodeHash, requireThat, verifyContentRecord } from '../cli/core.mjs'

const required = ['anproto', 'apds', 'andfs', 'anproto-app']

export function validateWorkspaceRelease(manifest) {
  requireThat(manifest?.type === 'anproto-workspace-release' && manifest.version === 1 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(manifest.release ?? '') &&
    Array.isArray(manifest.repositories) && manifest.repositories.length === required.length,
  'Invalid ANProto workspace release')
  const paths = new Set()
  const repositories = new Set()
  for (const entry of manifest.repositories) {
    requireThat(entry && required.includes(entry.path) && !paths.has(entry.path) &&
      typeof entry.ref === 'string' && entry.ref.startsWith('refs/heads/') &&
      typeof entry.commit === 'string' && /^[0-9a-f]{40}$/.test(entry.commit),
    'Invalid release repository entry')
    requireThat(base64Encode(decodeHash(entry.repo, 32, true), true) === entry.repo &&
      !repositories.has(entry.repo), 'Invalid or duplicate release repository ID')
    for (const value of [entry.publisher, entry.updateId]) {
      requireThat(base64Encode(decodeHash(value, 32)) === value, 'Invalid release publisher or update ID')
    }
    paths.add(entry.path)
    repositories.add(entry.repo)
  }
  return manifest
}

export async function readWorkspaceRelease(envelope, trustedKey) {
  requireThat(base64Encode(decodeHash(trustedKey, 32)) === trustedKey, 'Invalid trusted release key')
  await verifyContentRecord(envelope, trustedKey)
  return validateWorkspaceRelease(JSON.parse(envelope.content))
}
