// Node byte storage for APDS applications. Keys and admission policy belong to callers.
import {
  closeSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, readdirSync, renameSync, rmSync, writeFileSync
} from 'node:fs'
import { join } from 'node:path'

export function syncDirectory(directory) {
  const fd = openSync(directory, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function persist(directory, name, bytes, replace = false) {
  const temporary = mkdtempSync(join(directory, '.write-'))
  const staged = join(temporary, 'data')
  const target = join(directory, name)
  let installed = true
  try {
    writeFileSync(staged, bytes, { mode: 0o600, flush: true })
    if (replace) {
      renameSync(staged, target)
    } else {
      try {
        linkSync(staged, target)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        installed = false
      }
    }
    syncDirectory(directory)
    return installed
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

export function readOptional(path) {
  try {
    return readFileSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

export function openDirectoryStore(directory) {
  const file = key => {
    if (typeof key !== 'string' || !key || key === '.' || key === '..' || /[\\/\0]/.test(key)) {
      throw new Error('Invalid storage key')
    }
    return join(directory, key)
  }
  return {
    initialize() { mkdirSync(directory, { mode: 0o700, recursive: true }) },
    keys() {
      try {
        return readdirSync(directory, { withFileTypes: true })
          .filter(entry => entry.isFile()).map(entry => entry.name)
      } catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
      }
    },
    get(key, maxBytes) {
      const path = file(key)
      if (maxBytes === undefined) {
        const bytes = readOptional(path)
        return bytes && new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      }
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Invalid block size limit')
      let fd
      try { fd = openSync(path, 'r') }
      catch (error) {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
      try {
        const bytes = Buffer.allocUnsafe(maxBytes + 1)
        let offset = 0
        while (offset < bytes.length) {
          const count = readSync(fd, bytes, offset, bytes.length - offset, null)
          if (!count) break
          offset += count
        }
        if (offset > maxBytes) throw new Error('Block exceeds size limit')
        return new Uint8Array(bytes.buffer, bytes.byteOffset, offset)
      } finally { closeSync(fd) }
    },
    remove(key) {
      rmSync(file(key), { force: true })
      syncDirectory(directory)
    },
    put(key, bytes, { replace = false } = {}) {
      file(key)
      return persist(directory, key, bytes, replace)
    },
  }
}
