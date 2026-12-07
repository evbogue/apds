import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { base64Encode, blockId, chunkSize, createManifest, decodeHash, maxManifest, splitChunks, parseJson, recordPath, requireThat, validateManifest } from './core.mjs'
import { verifyUploadGrant } from './upload-grants.mjs'
import { createFsStore, persist, readOptional, syncDirectory } from './storage.mjs'
import { describeAvatar, maxAvatarBytes, validateAvatar, verifyProfile } from './profile.mjs'

const uploadExpiry = 24 * 60 * 60 * 1000
const maxNodeBytes = 64 * 1024 * 1024
const maxAuthorBytes = 8 * maxAvatarBytes

async function boundedBytes(chunks, limit) {
  const parts = []
  let size = 0
  for await (const chunk of chunks) {
    size += chunk.length
    requireThat(size <= limit, 'Avatar exceeds its declared size')
    parts.push(chunk)
  }
  return Buffer.concat(parts, size)
}

function avatarDirectory(root, profile) {
  return join(root, 'avatars', recordPath(profile.author))
}

function avatarFile(profile) {
  return recordPath(profile.id) + '.' + profile.avatar.id
}

async function verifiedBytes(bytes, avatar) {
  const actual = await describeAvatar(bytes, avatar.mime)
  requireThat(actual.id === avatar.id && actual.size === avatar.size, 'Avatar does not match the signed manifest')
  return bytes
}

export function avatarStore(root, origin) {
  let active = 0
  const store = createFsStore(root)
  async function keepPublic(profile, bytes) {
    await verifiedBytes(bytes, profile.avatar)
    const hashes = []
    for (const chunk of splitChunks(bytes)) {
      const hash = await blockId(chunk)
      await store.putBlock(hash, chunk)
      hashes.push(hash)
    }
    await store.putBlock(profile.avatar.id, createManifest(bytes.length, hashes))
  }

  async function publicBytes(profile) {
    const manifest = await store.getBlock(profile.avatar.id, maxManifest)
    if (manifest) {
      const { chunks, size } = validateManifest(manifest)
      requireThat(size === profile.avatar.size, 'Avatar size does not match its manifest')
      const blocks = await Promise.all(chunks.map(hash => store.getBlock(hash, chunkSize)))
      requireThat(blocks.every(Boolean), 'Avatar attachment is incomplete')
      return verifiedBytes(Buffer.concat(blocks), profile.avatar)
    }
    const legacy = readOptional(join(avatarDirectory(root, profile), avatarFile(profile)))
    return legacy
  }
  async function save(profile, bytes) {
    await verifiedBytes(bytes, profile.avatar)
    const directory = avatarDirectory(root, profile)
    const file = avatarFile(profile)
    const existing = readOptional(join(directory, file))
    if (existing) {
      await verifiedBytes(existing, profile.avatar)
      return
    }
    let total = 0
    let authorBytes = 0
    const parent = join(root, 'avatars')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    for (const author of readdirSync(parent, { withFileTypes: true })) {
      if (!author.isDirectory()) continue
      const folder = join(parent, author.name)
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[\w-]{43}\.[\w-]{43}$/.test(entry.name)) continue
        const path = join(folder, entry.name)
        const metadata = statSync(path)
        if (Date.now() - metadata.mtimeMs > uploadExpiry &&
            !readOptional(join(root, 'posts', entry.name.split('.')[0]))) {
          unlinkSync(path)
          continue
        }
        total += metadata.size
        if (folder === directory) authorBytes += metadata.size
      }
    }
    requireThat(total + bytes.length <= maxNodeBytes && authorBytes + bytes.length <= maxAuthorBytes,
      'Avatar storage quota reached')
    syncDirectory(root)
    syncDirectory(parent)
    persist(directory, file, bytes)
  }

  return {
    async upload(request, response, profilePath, manifest) {
      let profile
      try {
        const header = request.headers['x-anbot-upload']
        requireThat(typeof header === 'string' && header.length <= 4096, 'Invalid upload header')
        const grant = parseJson(decodeHash(header, Buffer.from(header, 'base64url').length, true))
        const author = grant?.signature?.slice(0, 44)
        const { body, timestamp } = await verifyUploadGrant(grant, author)
        const age = Date.now() - timestamp
        requireThat(body?.anbot === 1 && body.type === 'andfs-upload-v1' && body.origin === origin &&
          recordPath(body.postId) === profilePath && body.manifest === manifest &&
          age <= 300000 && age >= -60000, 'Invalid upload grant')
        const avatar = { id: manifest, mime: body.mime, size: body.size }
        validateAvatar(avatar)
        profile = { id: body.postId, author, avatar }
      } catch {
        response.writeHead(400).end('Invalid avatar authorization\n')
        return
      }
      if (active >= 4) {
        response.writeHead(503).end('Too many avatar uploads\n')
        return
      }
      active++
      try {
        const bytes = await boundedBytes(request.iterator({ destroyOnReturn: false }), profile.avatar.size)
        await save(profile, bytes)
        response.writeHead(204).end()
      } catch (error) {
        request.resume()
        response.writeHead(422).end(error.message + '\n')
      } finally {
        active--
      }
    },
    async requireStaged(profile) {
      if (!profile.avatar) return
      const staged = readOptional(join(avatarDirectory(root, profile), avatarFile(profile)))
      if (staged) return keepPublic(profile, staged)
      requireThat(await store.getPost(profile.id) && await publicBytes(profile),
        'Upload the profile photo before submitting')
    },
    async attachmentBlock(profile, hash) {
      const bytes = await publicBytes(profile)
      if (!bytes) return undefined
      await verifiedBytes(bytes, profile.avatar)
      const chunks = splitChunks(bytes)
      const hashes = await Promise.all(chunks.map(blockId))
      if (hash === profile.avatar.id) return createManifest(bytes.length, hashes)
      return chunks[hashes.indexOf(hash)]
    },
    async serve(request, response, profilePath, manifest) {
      try {
        const id = base64Encode(decodeHash(profilePath, 32, true))
        const stored = await createFsStore(root).getPost(id)
        let profile
        if (stored) {
          try { profile = await verifyProfile(parseJson(stored)) } catch { /* a non-profile record */ }
        }
        if (profile?.id !== id || profile.avatar?.id !== manifest || !profile.wiredove) {
          response.writeHead(404).end('Avatar not found\n')
          return
        }
        let bytes = await publicBytes(profile)
        if (!bytes && !request.headers['x-anbot-avatar-peer']) {
          const source = readOptional(join(root, 'avatar-sources', recordPath(id)))
          if (source) {
            const result = await fetch(new URL(`/media/${profilePath}/${manifest}`, source.toString()), {
              headers: { 'X-ANBot-Avatar-Peer': '1' }, redirect: 'error', signal: AbortSignal.timeout(5000)
            })
            if (result.ok) {
              bytes = await verifiedBytes(await boundedBytes(result.body, profile.avatar.size), profile.avatar)
              await keepPublic(profile, bytes)
            }
          }
        }
        if (!bytes) {
          response.writeHead(404).end('Avatar unavailable\n')
          return
        }
        await verifiedBytes(bytes, profile.avatar)
        response.writeHead(200, { 'Content-Type': profile.avatar.mime, 'Content-Length': bytes.length,
          'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=86400' })
        response.end(request.method === 'HEAD' ? undefined : bytes)
      } catch (error) {
        console.error(error.message)
        response.writeHead(503).end('Avatar unavailable\n')
      }
    }
  }
}

export function rememberAvatarSource(root, id, origin) {
  const directory = join(root, 'avatar-sources')
  const key = recordPath(id)
  if (readOptional(join(directory, key))) return
  mkdirSync(directory, { mode: 0o700, recursive: true })
  syncDirectory(root)
  persist(directory, key, origin)
}
