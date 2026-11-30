import { apds } from '../apds.js'
import { an } from '../lib/an.js'
import { partitionStore } from '../lib/partition-store.js'
import nacl from '../lib/nacl-fast-es.js'
import { decode, encode } from '../lib/base64.js'

const check = (value, message) => { if (!value) throw Error(message) }

// Suppress the background persistence timer in this isolated test process.
const oldState = new Map([['keypair', 'fake-private']])
const newState = new Map()
const mapStore = data => ({ get: key => data.get(key), put: (key, value) => data.set(key, value), rm: key => data.delete(key) })
const partitioned = partitionStore(mapStore(oldState), mapStore(newState))
check(await partitioned.get('keypair') === 'fake-private', 'private migration failed')
check(!oldState.has('keypair') && newState.get('keypair') === 'fake-private', 'private state not isolated')
const interval = globalThis.setInterval
globalThis.setInterval = () => 0
const data = new Map()
const store = {
  get: key => data.get(key),
  put: (key, value) => data.set(key, value),
  rm: key => data.delete(key)
}
await apds.start('shared-cache-test', store)
globalThis.setInterval = interval

const first = await an.gen()
const second = await an.gen()
const body = 'shared verified body'
const digest = await apds.hash(body)
const sig1 = await an.sign(digest, first)
const sig2 = await an.sign(digest, second)
let checks = 0
const originalOpen = apds.open
apds.open = async value => { checks++; return originalOpen(value) }
const [inspection, repeated] = await Promise.all([apds.inspectRecord(sig1), apds.inspectRecord(sig1)])
check(inspection?.opened === repeated?.opened && checks === 1, 'signature verified more than once')
check(await apds.inspectRecord(sig1, await apds.hash('not its signature')) === null, 'wrong record ID accepted')
const malformed = first.substring(0, 44) + encode(nacl.sign(new TextEncoder().encode('x'.repeat(57)), decode(first.substring(44))))
check(await apds.inspectRecord(malformed) === null, 'invalid signed envelope accepted')
const altered = sig2.slice(0, -4) + 'AA=='
check(await apds.inspectRecord(altered) === null, 'invalid signature accepted')
apds.open = originalOpen

// A stored value under the right key must still match its digest.
data.set(digest, 'wrong body')
check(await apds.getPublic(digest) === undefined, 'corrupt public bytes returned')
check(await apds.getPublic('keypair') === undefined, 'private key accepted as public digest')
await apds.add(sig1)
await apds.ensureOpenLog()
check(!(await apds.query()).some(record => record.text === 'wrong body'), 'unchecked body entered cache')
check(!data.has(digest), 'corrupt body retained')

await apds.make(body)
check(await apds.getPublic(digest) === body, 'valid public bytes unavailable')
await apds.add(sig2)
await apds.ensureOpenLog()
check((await apds.query()).filter(record => record.text === body).length === 2, 'shared body did not attach')
await apds.purgeAuthor(first.substring(0, 44))
await apds.ensureOpenLog()
const remaining = await apds.query()
check(remaining.length === 1 && remaining[0].sig === sig2, 'surviving signature lost')
check(remaining[0].text === undefined && !data.has(digest), 'purged shared body remained cached')
console.log('shared cache integrity checks passed')
