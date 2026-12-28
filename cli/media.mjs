import { base64Encode, blockId, chunkSize, createContentRecord, createManifest, decodeHash,
  recordPath, requireThat, utf8Encode } from './core.mjs'
import { createUploadGrant } from './upload-grants.mjs'

export const maxMediaBytes = 32 * 1024 * 1024
export const maxPostMediaBytes = 64 * 1024 * 1024
const types = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', oga: 'audio/ogg', ogg: 'audio/ogg',
  wav: 'audio/wav', weba: 'audio/webm', mp4: 'video/mp4', mov: 'video/quicktime', ogv: 'video/ogg', webm: 'video/webm'
}
export const mediaTypes = [...Object.values(types), 'audio/x-wav']

export function validateMedia(item) {
  requireThat(item && mediaTypes.includes(item.mime) && Number.isSafeInteger(item.size) &&
    item.size > 0 && item.size <= chunkSize * 16384, 'Invalid media size or type')
  decodeHash(item.id, 32, true)
  for (const [field, limit] of [['name', 255], ['alt', 1024]]) {
    const value = item[field]
    requireThat(value === undefined || (typeof value === 'string' && value.isWellFormed() &&
      utf8Encode(value).length <= limit), 'Invalid media ' + field)
  }
}

export function validateMediaList(items) {
  requireThat(Array.isArray(items) && items.length <= 4, 'Choose up to four attachments')
  const ids = new Set()
  for (const item of items) {
    validateMedia(item)
    requireThat(!ids.has(item.id), 'Duplicate attachment')
    ids.add(item.id)
  }
}

export function requireMediaBudget(items) {
  validateMediaList(items)
  requireThat(items.every(item => item.size <= maxMediaBytes) &&
    items.reduce((total, item) => total + item.size, 0) <= maxPostMediaBytes,
  'Media exceeds 32 MiB per file or 64 MiB per post')
}

export function mediaMime(name, supplied) {
  if (mediaTypes.includes(supplied)) return supplied
  const type = types[name.split('.').at(-1).toLowerCase()]
  requireThat(mediaTypes.includes(type), 'Unsupported attachment type')
  return type
}

export function matchesMedia(bytes, mime) {
  const starts = (...values) => values.every((value, index) => bytes[index] === value)
  const word = (offset, value) => [...value].every((char, index) => bytes[offset + index] === char.charCodeAt(0))
  switch (mime) {
    case 'image/png': return starts(137, 80, 78, 71, 13, 10, 26, 10)
    case 'image/jpeg': return starts(255, 216, 255)
    case 'image/gif': return word(0, 'GIF87a') || word(0, 'GIF89a')
    case 'image/webp': return word(0, 'RIFF') && word(8, 'WEBP')
    case 'audio/wav':
    case 'audio/x-wav': return word(0, 'RIFF') && word(8, 'WAVE')
    case 'audio/mpeg': return word(0, 'ID3') || (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0)
    case 'audio/mp4':
    case 'video/mp4': return word(4, 'ftyp')
    // Older QuickTime files can start with another top-level atom.
    case 'video/quicktime': return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].some(atom => word(4, atom))
    case 'audio/ogg':
    case 'video/ogg': return word(0, 'OggS')
    case 'audio/webm':
    case 'video/webm': return starts(0x1a, 0x45, 0xdf, 0xa3)
    default: return false
  }
}

export async function describeMedia(file, name, mime) {
  requireThat(file.size > 0 && file.size <= maxMediaBytes, 'Choose files up to 32 MiB each')
  const chunks = []
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer())
    if (!offset) requireThat(matchesMedia(bytes, mime), 'File format does not match its media type')
    chunks.push(await blockId(bytes))
  }
  const item = { id: await blockId(createManifest(file.size, chunks)), mime, size: file.size, name }
  validateMedia(item)
  return item
}

export function mediaPath(id, item) {
  return `/media/${recordPath(id)}/${item.id}`
}

export async function uploadMedia(identity, record, item, file, origin) {
  const grant = await createUploadGrant(identity, { anbot: 1, type: 'andfs-upload-v1',
    purpose: 'post-media', origin, postId: record.id, manifest: item.id, size: item.size, mime: item.mime })
  const response = await fetch(new URL(`/uploads/${recordPath(record.id)}/${item.id}`, origin), {
    method: 'PUT', headers: {
      'Content-Type': 'application/octet-stream',
      'X-ANBot-Upload': base64Encode(utf8Encode(JSON.stringify(grant)), true)
    }, body: file, ...(typeof file.size === 'number' ? {} : { duplex: 'half' }),
    redirect: 'error', signal: AbortSignal.timeout(120000)
  })
  requireThat(response.ok, `Attachment upload failed (HTTP ${response.status})`)
}

export async function uploadWiredoveMedia(identity, item, file, origin) {
  const content = JSON.stringify({
    action: 'andfs-upload-v1', andfs: item.id, mime: item.mime, media_size: item.size
  })
  const { signature } = await createContentRecord(identity, content)
  const response = await fetch(new URL('/api/media', origin), {
    method: 'POST', headers: { 'X-ANProto-Content': content, 'X-ANProto-Signature': signature },
    body: file, duplex: 'half', redirect: 'error', signal: AbortSignal.timeout(120000)
  })
  requireThat(response.ok, `Attachment upload failed (HTTP ${response.status})`)
  const saved = await response.json()
  requireThat(saved.andfs === item.id && saved.mime === item.mime && saved.media_size === item.size,
    'Upload server did not confirm the expected AndFS attachment')
}
