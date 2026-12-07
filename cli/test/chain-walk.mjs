// Chain verification walk tests (SYNC_IMPLEMENTATION_WORK_ORDER.md §2/§8).
// Real signed posts where possible; plain post shapes where a case cannot
// be built by signing (a signed cycle is a hash impossibility, and
// timestamps cannot be backdated through the CLI).
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const top = fileURLToPath(new URL('../', import.meta.url))
const { authorFromPrivateKey, generatePrivateKey } = await import(join(top, 'core.mjs'))
const { createPost, verifySocialRecord } = await import(join(top, 'social.mjs'))
const { authorHead } = await import(join(top, 'wiredove-content.mjs'))
const { findGaps, postTips, walkChain } = await import(join(top, 'chain.mjs'))

async function identity() {
  const privateKey = await generatePrivateKey()
  return { author: await authorFromPrivateKey(privateKey), privateKey }
}

async function signedPost(who, text, previous) {
  const record = await createPost(who, text, undefined, undefined, { previous })
  return verifySocialRecord(record)
}

const alice = await identity()
const bob = await identity()

// A valid chain verifies with no gaps, and every post is walked through
// held ancestors, not just the tip.
const p1 = await signedPost(alice, 'chain one', undefined)
const p2 = await signedPost(alice, 'chain two', p1.id)
const p3 = await signedPost(alice, 'chain three', p2.id)
const byId = new Map([[p1.id, p1], [p2.id, p2], [p3.id, p3]])
const held = async id => byId.get(id)
assert.deepEqual((await findGaps([p3], held)).gaps, [])
assert.deepEqual((await findGaps([p1, p2, p3], held)).gaps, [])
assert.deepEqual((await walkChain(p3, held)).gaps, [])

// A missing ancestor is a gap, and the walk keeps going through held
// posts to find it: the gap sits behind an already-held ancestor.
const missing = await findGaps([p3], async id => id === p1.id ? undefined : byId.get(id))
assert.deepEqual(missing.gaps, [{ author: alice.author, id: p1.id, reason: 'missing' }])

// A previous post held by a different author fails the link, not the
// post's signature: the post itself still verifies.
const foreign = await signedPost(bob, 'claims alice chain', p1.id)
assert.equal(foreign.author, bob.author)
assert.deepEqual(
  (await findGaps([p1, foreign], held)).gaps,
  [{ author: bob.author, id: p1.id, reason: 'wrong-author' }])

// A signed cycle cannot be built (each ID hashes the other's content),
// so the walk is exercised with plain post shapes: it terminates and
// reports the cycle instead of looping.
const cyclic = await findGaps(
  [{ id: 'a', author: alice.author, previous: 'b' }],
  async id => id === 'a'
    ? { id: 'a', author: alice.author, previous: 'b' }
    : { id: 'b', author: alice.author, previous: 'a' })
assert.deepEqual(cyclic.gaps, [{ author: alice.author, id: 'a', reason: 'cycle' }])

// Forks are both valid and both stored. Both tips are listed; the head
// is the latest tip, ties broken by the lexically smallest record ID.
const f1 = await signedPost(alice, 'fork one', p1.id)
const f2 = await signedPost(alice, 'fork two', p1.id)
const forkPosts = [p1, f1, f2]
const forkTips = postTips(forkPosts)
assert.equal(forkTips.length, 2)
assert.ok(forkTips.some(tip => tip.id === f1.id))
assert.ok(forkTips.some(tip => tip.id === f2.id))
assert.equal(authorHead(forkPosts, alice.author).id,
  f1.timestamp === f2.timestamp
    ? (f1.id < f2.id ? f1.id : f2.id)
    : (f1.timestamp > f2.timestamp ? f1.id : f2.id))
assert.deepEqual((await findGaps(forkPosts, async id => byId.get(id) ?? forkPosts.find(p => p.id === id))).gaps, [])

// A child with an older timestamp still supersedes its parent: the head
// is chosen among tips, and the parent is not a tip once referenced.
const oldChild = { id: 'old-child', author: alice.author, previous: 'old-parent', timestamp: 50, wiredove: true }
const parent = { id: 'old-parent', author: alice.author, previous: null, timestamp: 100, wiredove: true }
assert.equal(authorHead([parent, oldChild], alice.author).id, 'old-child')
assert.deepEqual(postTips([parent, oldChild]), [{ author: alice.author, id: 'old-child' }])

// Unchained posts verify as roots and are tips in their own right.
const root = await signedPost(alice, 'legacy root', undefined)
assert.equal(root.previous, null)
assert.deepEqual((await findGaps([root], held)).gaps, [])
assert.deepEqual(postTips([root]), [{ author: alice.author, id: root.id }])

// A gap on a non-selected branch is still found: the head's chain is
// valid, but another tip's ancestry is broken.
const missingId = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
const q2 = await signedPost(alice, 'orphaned tip', missingId)
const branchGaps = await findGaps([p3, q2], held)
assert.deepEqual(branchGaps.gaps, [
  { author: alice.author, id: missingId, reason: 'missing' }])

// The depth bound stops a walk and reports it as limited, not as a
// gap: the ancestry past the bound is unchecked, not missing.
const deep = await findGaps([p3], held, { maxDepth: 1 })
assert.equal(deep.limited, true)
assert.deepEqual(deep.gaps, [])

// The gap list is deduplicated across branches that share ancestry.
const shared = await findGaps([p3, f1, f2], async id => id === p1.id ? undefined : byId.get(id))
assert.deepEqual(shared.gaps, [{ author: alice.author, id: p1.id, reason: 'missing' }])

console.log('PASS: chain walk verifies valid chains, flags missing/wrong-author/cycle gaps, and selects fork heads.')
