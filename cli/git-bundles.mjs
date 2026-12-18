import { requireThat } from './core.mjs'

export const fullBundleFormat = 'andfs-v1'
export const incrementalBundleFormat = 'andfs-git-increment-v1'
export const maxBundleIncrements = 32

// readAuthorized must verify both the signature and writer authorization
// before returning an update. This walk selects Git payload dependencies;
// it must never replace the reader's independent signed-history validation.
export async function bundlePayloadPlan(selected, readAuthorized) {
  const target = selected.body
  const reversed = []
  const seen = new Set()
  let current = selected
  for (;;) {
    const { body, record } = current
    requireThat(body.type === 'git-update' && body.repo.id === target.repo.id &&
      body.ref === target.ref && body.objectFormat === target.objectFormat &&
      !seen.has(record.id), 'Invalid Git bundle dependency chain')
    seen.add(record.id)
    reversed.push(current)
    if (body.bundle.format === fullBundleFormat) return reversed.reverse()
    requireThat(body.bundle.format === incrementalBundleFormat &&
      reversed.length <= maxBundleIncrements,
    'Git bundle dependency chain exceeds checkpoint limit')
    requireThat(body.previous && !seen.has(body.previous), 'Invalid Git bundle predecessor')
    const prior = await readAuthorized(body.previous)
    requireThat(prior.record.id === body.previous && prior.body.commit === body.bundle.baseCommit,
      'Git bundle base does not match the signed predecessor')
    current = prior
  }
}

// APDS v1 bundles use SHA-1 Git object names. The header is bounded before it
// is decoded so a malformed file cannot make the reader buffer its pack.
export function bundlePrerequisites(header) {
  const end = header.indexOf('\n\n')
  requireThat(end !== -1, 'Invalid or oversized Git bundle header')
  const [version, ...lines] = header.slice(0, end).split('\n')
  requireThat(version === '# v2 git bundle' || version === '# v3 git bundle', 'Invalid Git bundle version')
  const prerequisites = []
  for (const line of lines) {
    if (!line.startsWith('-')) continue
    const match = /^-([0-9a-f]{40})(?: |$)/.exec(line)
    requireThat(match, 'Invalid Git bundle prerequisite')
    prerequisites.push(match[1])
  }
  return prerequisites
}

// Budget serialized Git bundle bytes, excluding transport framing. The writer
// will derive these lengths from verified manifests, never from peer hints.
export function checkpointDue(checkpointBytes, incrementBytes, candidateBytes) {
  const valid = value => Number.isSafeInteger(value) && value > 0
  requireThat(valid(checkpointBytes) && valid(candidateBytes) &&
    Array.isArray(incrementBytes) && incrementBytes.length <= maxBundleIncrements &&
    incrementBytes.every(valid), 'Invalid Git checkpoint budget')
  if (incrementBytes.length === maxBundleIncrements) return true
  let remaining = checkpointBytes
  for (const bytes of incrementBytes) {
    if (bytes >= remaining) return true
    remaining -= bytes
  }
  return candidateBytes >= remaining
}
