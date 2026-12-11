import { readFileSync } from 'node:fs'
import { createContentRecord, requireThat } from '../cli/core.mjs'
import { loadIdentity } from '../cli/storage.mjs'
import { validateWorkspaceRelease } from './release-manifest.mjs'

try {
  const [identityDir, manifestPath, ...extra] = process.argv.slice(2)
  requireThat(identityDir && manifestPath && !extra.length,
    'Usage: node bootstrap/sign-release.mjs IDENTITY_DIRECTORY RELEASE_JSON')
  const manifest = validateWorkspaceRelease(JSON.parse(readFileSync(manifestPath, 'utf8')))
  const envelope = await createContentRecord(await loadIdentity(identityDir), JSON.stringify(manifest))
  console.log(JSON.stringify(envelope))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
