import { apds } from '../apds.js'
import { an } from '../lib/an.js'
import { openRecordInventory } from '../lib/record-inventory.mjs'

const check = (ok, message) => { if (!ok) throw Error(message) }
const keys = await an.gen()
const missingBody = 'body after signature'
const missingDigest = await an.hash(missingBody)
const pendingSig = await an.sign(missingDigest, keys)
const pendingId = await an.hash(pendingSig)
// Simulate recovery where a valid signature points to corrupted stored bytes.
const data = new Map([[pendingId, pendingSig], [missingDigest, 'corrupt'], ['hashlog', JSON.stringify([pendingId])]])
const store = {
  get: async key => data.get(key),
  put: async (key, value) => { data.set(key, value) },
  rm: async key => { data.delete(key) }
}
const savedInterval = globalThis.setInterval
globalThis.setInterval = () => 0
await apds.start('pending-test', store)
globalThis.setInterval = savedInterval
await apds.ensureOpenLog()
let records = await apds.query()
check(records.length === 1 && records[0].sig === pendingSig && records[0].text === undefined, 'recovered signature not pending')
check(!data.has(missingDigest), 'corrupt body was not rejected')
const inventory = openRecordInventory(apds, store, async () => {})
const discovery = async suffix => (await inventory(new Request('http://localhost/records/sync' + suffix), false)).json()
const before = await discovery('')
check(before.ids.length === 0, 'incomplete record advertised')
check((await discovery('?cursor=' + before.cursor)).ids.length === 0, 'unchanged inventory was replayed')
await apds.make(missingBody)
records = await apds.query()
check(records[0].text === missingBody, 'late body not attached immediately')
const completed = await discovery('?cursor=' + before.cursor)
check(completed.ids.length === 1 && completed.ids[0] === pendingId && !completed.reset, 'late body missing from discovery')
const exact = await discovery('?id=' + encodeURIComponent(pendingId))
check(exact.records[0].signature === pendingSig && exact.records[0].content === missingBody, 'batch changed the signed record')
check((await discovery("")).ids.length === 1, 'completed record missing from inventory')

const firstBody = 'body before signature'
const firstDigest = await apds.make(firstBody)
const firstSig = await an.sign(firstDigest, keys)
await Promise.all([apds.add(firstSig), apds.add(firstSig), apds.add(firstSig)])
records = await apds.query()
check(records.filter(record => record.sig === firstSig && record.text === firstBody).length === 1, 'duplicate or body-first record incorrect')
check((await discovery("")).ids.length === 2, 'complete inventory did not deduplicate')

const emptyDigest = await apds.hash('')
const emptySig = await an.sign(emptyDigest, keys)
await apds.add(emptySig)
await apds.make('')
check((await apds.query()).some(record => record.sig === emptySig && record.text === ''), 'empty body did not attach')
check((await discovery("")).ids.length === 3, 'empty complete body missing from inventory')
const disconnectedAuthor = await an.gen()
const disconnected = []
for (let index = 0; index < 17; index++) {
  const digest = await apds.make('Disconnected tip ' + index)
  const signature = await an.sign(digest, disconnectedAuthor)
  await apds.add(signature)
  disconnected.push(await an.hash(signature))
}
async function authorTips(after) {
  const params = new URLSearchParams({ author: disconnectedAuthor.slice(0, 44) })
  if (after) params.set('after', after)
  const response = await inventory(new Request('http://localhost/gossip/heads/v2?' + params), false)
  const page = await response.json()
  return page.authors[0]
}
const firstTips = await authorTips()
check(firstTips.more && firstTips.heads.length === 16, 'author tips must be bounded')
const rest = await authorTips(firstTips.heads.at(-1).id)
check(!rest.more && rest.heads.length === 1, 'tip continuation must finish the inventory')
check([...firstTips.heads, ...rest.heads].every((tip, index) => tip.id === disconnected[index]), 'tip pagination skipped records')
console.log('shared pending record checks passed')

const beforePurge = await discovery('')
await apds.purgeAuthor(disconnectedAuthor.slice(0, 44))
const afterPurge = await discovery('?cursor=' + beforePurge.cursor)
check(afterPurge.reset && afterPurge.cursor !== beforePurge.cursor, 'purge must reset the sync cursor')
check(afterPurge.ids.length === 3, 'sync inventory must exclude purged IDs')
check((await discovery('?recent=1')).ids.every(id => afterPurge.ids.includes(id)), 'recent IDs included a purged record')
check((await discovery('?id=' + encodeURIComponent(disconnected[0]))).records.length === 0, 'purged record remained fetchable')

const freshDigest = await apds.make('Published after purge')
const freshSig = await an.sign(freshDigest, keys)
await apds.add(freshSig)
const fresh = await discovery('?cursor=' + afterPurge.cursor)
check(!fresh.reset && fresh.ids.length === 1 && fresh.ids[0] === await an.hash(freshSig), 'post-purge publication was skipped')
const warm = await discovery('?cursor=' + fresh.cursor)
check(!warm.reset && !warm.more && warm.ids.length === 0 && warm.cursor === fresh.cursor, 'post-purge cursor did not settle')
const reopened = openRecordInventory(apds, store, async () => {})
const reopenedPage = await (await reopened(new Request('http://localhost/records/sync'), false)).json()
check(reopenedPage.ids.length === 4, 'reopening retained purged IDs')

const oversizedDigest = await apds.make('é'.repeat(1024 * 1024 + 1))
const oversizedSig = await an.sign(oversizedDigest, keys)
await apds.add(oversizedSig)
const oversizedId = await an.hash(oversizedSig)
check((await discovery('?id=' + encodeURIComponent(oversizedId))).records.length === 0, 'oversized envelope was served by bounded sync')
check(await apds.get(oversizedId) === oversizedSig, 'oversized record was lost from raw storage')
check((await discovery('?cursor=' + fresh.cursor)).ids.length === 0, 'discovery advertised an envelope too large to retrieve')

const chainKeys = await an.gen()
const chainAuthor = chainKeys.slice(0, 44)
async function signChainRecord(fields) {
  const body = await apds.createYaml(fields, '')
  const digest = await apds.make(body)
  const signature = await an.sign(digest, chainKeys)
  await apds.add(signature)
  return an.hash(signature)
}
const socialTip = await signChainRecord({ name: 'Chain author' })
const separateTip = await signChainRecord({ name: 'Other author-chain branch' })
const updateFields = {
  type: 'git-update', anbot: 1, repo: { format: 'anproto', id: separateTip },
  objectFormat: 'sha1', ref: 'refs/heads/master', commit: 'a'.repeat(40),
  bundle: { id: Buffer.from(separateTip, 'base64').toString('base64url'), format: 'andfs-v1' },
  previous: separateTip, authorPrevious: socialTip,
}
const gitTip = await signChainRecord(updateFields)
await signChainRecord({ ...updateFields, authorPrevious: 'invalid' })
async function chainTips(includeGit) {
  const params = new URLSearchParams({ author: chainAuthor, ...(includeGit ? { includeGit: '1' } : {}) })
  const response = await inventory(new Request('http://localhost/gossip/heads/v2?' + params), false)
  const { authors } = await response.json()
  return new Set(authors[0].heads.map(head => head.id))
}
const socialTips = await chainTips(false)
check(socialTips.size === 2 && socialTips.has(socialTip) && socialTips.has(separateTip), 'social tips changed for legacy readers')
const combinedTips = await chainTips(true)
check(combinedTips.size === 2 && combinedTips.has(gitTip) && combinedTips.has(separateTip), 'combined tips must use the Git author predecessor')
const successor = await signChainRecord({ name: 'Chain author', previous: gitTip })
const nextTips = await chainTips(true)
check(nextTips.size === 2 && nextTips.has(successor) && nextTips.has(separateTip), 'social successor did not consume Git tip')
