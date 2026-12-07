// Chain verification walk for Wiredove social posts (work order
// SYNC_IMPLEMENTATION_WORK_ORDER.md §2). Isomorphic: no imports, no
// platform-only globals, so the browser build can use it unchanged.
//
// A post is a verified social message: { id, author, previous } where
// previous is the record ID of the author's prior post, or null at a
// chain root. The walk follows previous until a root, a missing ID, a
// wrong-author link, a cycle, or ancestry already checked in this pass.
// A held or signature-verified post is not evidence that its ancestry
// is complete: the walk always traverses through held posts.
//
// Gaps are { author, id, reason } with reason one of:
//   'missing' — the ancestor is not held and the lookup cannot produce it
//   'wrong-author' — the ancestor is held by a different author; the link
//     fails, not the post's signature
//   'cycle' — following previous revisits an ID in this walk
// Forks are not errors: two posts naming the same previous are both
// valid, and both are walked. The walk never resolves forks.

export const GAP_MISSING = 'missing'
export const GAP_WRONG_AUTHOR = 'wrong-author'
export const GAP_CYCLE = 'cycle'

// All public tips among verified posts: a post no other held post of the
// same author references as previous. Forks and independent legacy roots
// are all tips, not just the publishing head. Profiles are posts and are
// included. Returned sorted by (author, id).
export function postTips(posts) {
  const referenced = new Map()
  for (const post of posts) {
    if (post?.previous == null) continue
    let ids = referenced.get(post.author)
    if (!ids) referenced.set(post.author, ids = new Set())
    ids.add(post.previous)
  }
  return posts
    .filter(post => !(referenced.get(post.author)?.has(post.id)))
    .map(({ author, id }) => ({ author, id }))
    .sort((a, b) => (a.author < b.author ? -1 : a.author > b.author ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function gapKey({ author, id, reason }) {
  return `${author}\0${id}\0${reason}`
}

function sortGaps(gaps) {
  return [...gaps].sort((a, b) =>
    (a.author < b.author ? -1 : a.author > b.author ? 1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
    (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0))
}

// Walk one chain. lookup(id) returns the verified post with that ID, or
// undefined when it cannot be produced. memo maps an author and post ID to the gaps
// found walking from that post; it is pass-local and shared across walks
// so shared ancestry is checked once. Walks that stop at a cycle or at
// the depth bound are not memoized: their reported gap depends on the
// starting point, or their ancestry is unchecked. Returns
// { gaps, limited } where limited means the depth bound stopped the walk.
export async function walkChain(start, lookup, memo = new Map(), maxDepth = 10000) {
  const memoKey = id => `${start.author}\0${id}`
  const startKey = memoKey(start.id)
  if (memo.has(startKey)) return { gaps: memo.get(startKey), limited: false }
  const gaps = []
  const chain = [start]
  const visited = new Set([start.id])
  let current = start
  let limited = false
  let steps = 0
  while (current.previous != null) {
    const prevId = current.previous
    if (visited.has(prevId)) {
      gaps.push({ author: current.author, id: prevId, reason: GAP_CYCLE })
      break
    }
    if (memo.has(memoKey(prevId))) {
      gaps.push(...memo.get(memoKey(prevId)))
      break
    }
    if (++steps > maxDepth) {
      limited = true
      break
    }
    visited.add(prevId)
    const parent = await lookup(prevId, current.author)
    if (parent === undefined) {
      gaps.push({ author: current.author, id: prevId, reason: GAP_MISSING })
      break
    }
    if (parent.author !== current.author) {
      gaps.push({ author: current.author, id: prevId, reason: GAP_WRONG_AUTHOR })
      break
    }
    chain.push(parent)
    current = parent
  }
  // A linear walk reaches the same terminal condition from every node on
  // it, so the gaps found from any node in this chain are the same list.
  // Cycles and depth-limited walks are the exceptions and stay unmemoized.
  if (!limited && gaps[0]?.reason !== GAP_CYCLE) {
    for (const node of chain) memo.set(memoKey(node.id), gaps)
  }
  return { gaps, limited }
}

// Walk every given post with one shared pass memo and return the
// deduplicated per-author gap list, sorted for stable output.
export async function findGaps(posts, lookup, { memo = new Map(), maxDepth = 10000 } = {}) {
  const seen = new Set()
  const gaps = []
  let limited = false
  for (const post of posts) {
    const result = await walkChain(post, lookup, memo, maxDepth)
    limited ||= result.limited
    for (const gap of result.gaps) {
      const key = gapKey(gap)
      if (seen.has(key)) continue
      seen.add(key)
      gaps.push(gap)
    }
  }
  return { gaps: sortGaps(gaps), limited }
}
