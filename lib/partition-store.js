// Public content is addressed by its canonical SHA-256 digest. All other keys
// are internal state. Legacy private keys migrate on first access.
export const isDigest = value => typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value)

export function partitionStore(publicStore, privateStore) {
  return {
    flushOnAdd: publicStore.flushOnAdd,
    async get(key) {
      if (isDigest(key)) return publicStore.get(key)
      const current = await privateStore.get(key)
      if (current !== undefined) return current
      const legacy = await publicStore.get(key)
      if (legacy !== undefined) {
        await privateStore.put(key, legacy)
        await publicStore.rm(key)
      }
      return legacy
    },
    async put(key, value) {
      return (isDigest(key) ? publicStore : privateStore).put(key, value)
    },
    async rm(key) {
      if (isDigest(key)) return publicStore.rm(key)
      await privateStore.rm(key)
      await publicStore.rm(key)
    },
    async clear() {
      await publicStore.clear()
      await privateStore.clear()
    }
  }
}
