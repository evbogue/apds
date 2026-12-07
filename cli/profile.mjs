import { createMessage, hasFrontMatter, isProfileMessage, readMessage } from './wiredove-content.mjs'
import { base64Encode, blockId, createManifest, decodeHash, recordPath, requireThat, splitChunks, utf8Encode } from './core.mjs'
import { createUploadGrant } from './upload-grants.mjs'

export const maxAvatarBytes = 1024 * 1024
export const avatarTypes = ['image/jpeg', 'image/png', 'image/webp']

export function validateAvatar(avatar) {
  requireThat(avatar && avatarTypes.includes(avatar.mime) &&
    Number.isSafeInteger(avatar.size) && avatar.size > 0 && avatar.size <= maxAvatarBytes,
  'Use a JPEG, PNG, or WebP photo up to 1 MiB')
  decodeHash(avatar.id, 32, true)
}

export async function describeAvatar(bytes, mime) {
  const signature = (...expected) => expected.every((byte, index) => bytes[index] === byte)
  const format = mime === 'image/jpeg' ? signature(0xff, 0xd8, 0xff)
    : mime === 'image/png' ? signature(137, 80, 78, 71, 13, 10, 26, 10)
    : mime === 'image/webp' && signature(82, 73, 70, 70) &&
      [87, 69, 66, 80].every((byte, i) => bytes[i + 8] === byte)
  requireThat(format && bytes.length <= maxAvatarBytes, 'Photo format does not match its type or exceeds 1 MiB')
  const chunks = await Promise.all(splitChunks(bytes).map(blockId))
  return { id: await blockId(createManifest(bytes.length, chunks)), mime, size: bytes.length }
}

function validateProfile(body) {
  requireThat(body?.anbot === 1 && body.type === 'profile' && typeof body.name === 'string' &&
    body.name.isWellFormed() && body.name.trim() && utf8Encode(body.name).length <= 100,
  'Display name must be nonblank and at most 100 UTF-8 bytes')
  if (body.avatar !== null) validateAvatar(body.avatar)
  if (body.previous !== null) decodeHash(body.previous, 32)
}

export function authorProfileFields(profile) {
  return {
    ...(typeof profile?.name === 'string' && profile.name.trim() && { name: profile.name }),
    ...(typeof profile?.image === 'string' && { image: profile.image }),
    ...(typeof profile?.bio === 'string' && { bio: profile.bio })
  }
}

export async function createProfile(identity, name, avatar, previous, bio, image = '') {
  requireThat(bio === undefined || (typeof bio === 'string' && bio.isWellFormed() && utf8Encode(bio).length <= 1024),
    'Bio must be at most 1024 UTF-8 bytes')
  const body = { anbot: 1, type: 'profile', name, avatar, previous }
  validateProfile(body)
  return createMessage(identity, { name, image: avatar ? '/#' + avatar.id : image,
    anbot_avatar: avatar, previous, bio }, '')
}

export function profileMessage(message, parsed) {
  const avatar = parsed.anbot_avatar ?? null
  if (avatar) {
    validateAvatar(avatar)
    requireThat(parsed.image === '/#' + avatar.id, 'Avatar does not match profile image')
  }
  return { ...message, type: 'profile', name: typeof parsed.name === 'string' ? parsed.name : '',
    image: typeof parsed.image === 'string' ? parsed.image : undefined, avatar,
    bio: typeof parsed.bio === 'string' ? parsed.bio : undefined }
}

export async function verifyProfile(record) {
  requireThat(hasFrontMatter(record?.content), 'Expected a Wiredove profile message')
  const { parsed, ...message } = await readMessage(record)
  requireThat(isProfileMessage({ parsed }), 'Expected a profile update')
  return profileMessage(message, parsed)
}

export async function createAvatarGrant(identity, record, avatar, origin) {
  return createUploadGrant(identity, { anbot: 1, type: 'andfs-upload-v1', origin,
    postId: record.id, manifest: avatar.id, size: avatar.size, mime: avatar.mime })
}

export function avatarPath(profile) {
  return `/media/${recordPath(profile.id)}/${profile.avatar.id}`
}

export async function sendProfile(identity, draft, origin) {
  const { record, avatar, bytes } = draft
  if (avatar) {
    const grant = await createAvatarGrant(identity, record, avatar, origin)
    const upload = await fetch(new URL(`/uploads/${recordPath(record.id)}/${avatar.id}`, origin), {
      method: 'PUT', headers: {
        'Content-Type': 'application/octet-stream',
        'X-ANBot-Upload': base64Encode(utf8Encode(JSON.stringify(grant)), true)
      },
      body: bytes, redirect: 'error', signal: AbortSignal.timeout(30000)
    })
    requireThat(upload.ok, `Photo upload failed (HTTP ${upload.status})`)
  }
  const response = await fetch(new URL('/profiles', origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(record), redirect: 'error', signal: AbortSignal.timeout(15000)
  })
  requireThat(response.ok, `Profile submission failed (HTTP ${response.status})`)
  const result = await response.json()
  requireThat(result.id === record.id, 'Server returned the wrong profile ID')
  return result
}

export function selectProfiles(profiles) {
  const byId = new Map(profiles.map(profile => [profile.id, profile]))
  const superseded = new Set()
  for (const profile of profiles) {
    if (byId.get(profile.previous)?.author === profile.author) superseded.add(profile.previous)
  }
  const selected = new Map()
  const tips = profiles.filter(profile => !superseded.has(profile.id))
    .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const profile of tips) {
    if (!selected.has(profile.author)) selected.set(profile.author, profile)
  }
  return selected
}
