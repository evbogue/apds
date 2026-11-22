import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDirectoryStore } from './durable-node.mjs'

export function openRelayStore(directory) {
  const store = openDirectoryStore(directory)
  const filename = key => Buffer.from(key).toString('hex')
  store.initialize()
  return {
    flushOnAdd: true,
    get(key) {
      const value = store.get(filename(key))
      return value && Buffer.from(value).toString('utf8')
    },
    put(key, value) {
      store.put(filename(key), Buffer.from(value), { replace: true })
    },
    rm(key) {
      rmSync(join(directory, filename(key)), { force: true })
    }
  }
}
