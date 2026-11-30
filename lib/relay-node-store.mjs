import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDirectoryStore } from './durable-node.mjs'

export function openRelayStore(directory) {
  const store = openDirectoryStore(directory)
  // Keys become filenames (hex-encoded), so a key longer than 127 bytes
  // would exceed the 255-byte filename limit. Treat overlong lookups as
  // absent instead of crashing the request (ENAMETOOLONG); an overlong
  // write is a caller bug and fails loudly.
  const tooLong = key => typeof key !== 'string' || Buffer.byteLength(key) > 127
  const filename = key => Buffer.from(key).toString('hex')
  store.initialize()
  return {
    flushOnAdd: true,
    get(key) {
      if (tooLong(key)) { return undefined }
      const value = store.get(filename(key))
      return value && Buffer.from(value).toString('utf8')
    },
    put(key, value) {
      if (tooLong(key)) { throw new RangeError('key too long for filename store') }
      store.put(filename(key), Buffer.from(value), { replace: true })
    },
    rm(key) {
      if (tooLong(key)) { return }
      rmSync(join(directory, filename(key)), { force: true })
    }
  }
}
