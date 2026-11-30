import { apds } from '../apds.js'
import { an } from '../lib/an.js'

const check = (value, message) => { if (!value) throw Error(message) }

// Suppress the background persistence timer in this isolated test process.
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

// A stored value under the right key must still match its digest.
data.set(digest, 'wrong body')
await apds.add(sig1)
await apds.ensureOpenLog()
check(!(await apds.query()).some(record => record.text === 'wrong body'), 'unchecked body entered cache')
check(!data.has(digest), 'corrupt body retained')

await apds.make(body)
await apds.add(sig2)
await apds.ensureOpenLog()
check((await apds.query()).filter(record => record.text === body).length === 2, 'shared body did not attach')
await apds.purgeAuthor(first.substring(0, 44))
await apds.ensureOpenLog()
const remaining = await apds.query()
check(remaining.length === 1 && remaining[0].sig === sig2, 'surviving signature lost')
check(remaining[0].text === undefined && !data.has(digest), 'purged shared body remained cached')
console.log('shared cache integrity checks passed')
