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
const inventoryPage = async () => (await inventory(new Request('http://localhost/records'), false)).json()
check((await inventoryPage()).records.length === 0, 'pending signature appeared in complete inventory')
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
check((await inventoryPage()).records.length === 1, 'completed record missing from inventory')

const firstBody = 'body before signature'
const firstDigest = await apds.make(firstBody)
const firstSig = await an.sign(firstDigest, keys)
await Promise.all([apds.add(firstSig), apds.add(firstSig), apds.add(firstSig)])
records = await apds.query()
check(records.filter(record => record.sig === firstSig && record.text === firstBody).length === 1, 'duplicate or body-first record incorrect')
check((await inventoryPage()).records.length === 2, 'complete inventory did not deduplicate')

const emptyDigest = await apds.hash('')
const emptySig = await an.sign(emptyDigest, keys)
await apds.add(emptySig)
await apds.make('')
check((await apds.query()).some(record => record.sig === emptySig && record.text === ''), 'empty body did not attach')
check((await inventoryPage()).records.length === 3, 'empty complete body missing from inventory')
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
