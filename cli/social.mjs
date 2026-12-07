import { decodeHash, requireThat } from './core.mjs'
import { authorProfileFields, profileMessage } from './profile.mjs'
import { createMessage, isProfileMessage, readMessage } from './wiredove-content.mjs'
import { validateMediaList } from './media.mjs'

export async function verifySocialRecord(record) {
  return verifyWiredoveRecord(record)
}

export async function createPost(identity, text, replyTo, media, context = {}) {
  requireThat(typeof text === 'string' && text.isWellFormed() && (text.trim() || media?.length),
    'Write text or add an attachment.')
  if (replyTo !== undefined) decodeHash(replyTo, 32)
  if (media !== undefined) validateMediaList(media)
  const audioVideo = media?.find(item => !item.mime.startsWith('image/'))
  const images = (media ?? []).filter(item => item.mime.startsWith('image/'))
    .map(item => `![${(item.alt ?? '').replace(/[\[\]\r\n]/g, '')}](/#${item.id})`)
  const metadata = {
    ...authorProfileFields(context), previous: context.previous,
    reply: replyTo, replyto: context.replyAuthor, anbot_media: media
  }
  if (audioVideo) Object.assign(metadata, {
    type: audioVideo.mime.split('/')[0], andfs: audioVideo.id, mime: audioVideo.mime,
    media_name: audioVideo.name, media_size: audioVideo.size, media_url: '/#' + audioVideo.id
  })
  return createMessage(identity, metadata, [text, ...images].filter(Boolean).join('\n\n'))
}

export async function verifyWiredoveRecord(record) {
  const { parsed, ...message } = await readMessage(record)
  requireThat(!String(parsed.type ?? '').startsWith('git-'), 'Expected a social message')
  if (isProfileMessage({ parsed })) return profileMessage(message, parsed)
  const nativeMedia = parsed.andfs ? [{
    id: parsed.andfs, mime: parsed.mime, size: parsed.media_size, name: parsed.media_name
  }] : undefined
  const media = parsed.anbot_media ?? nativeMedia
  if (media !== undefined) validateMediaList(media)
  requireThat(parsed.body.trim() || media?.length, 'Expected a social message')
  const text = parsed.anbot_media
    ? parsed.body.replace(/(?:^|\n\n)!\[[^\n]*?\]\(\/#[-_A-Za-z0-9]{43}\)(?=\n\n|$)/g, '')
    : parsed.body
  return { ...message, text, markdown: parsed.body, replyTo: parsed.reply ?? parsed.replyHash,
    name: typeof parsed.name === 'string' ? parsed.name : undefined,
    image: typeof parsed.image === 'string' ? parsed.image : undefined,
    bio: typeof parsed.bio === 'string' ? parsed.bio : undefined, edit: parsed.edit, media }
}

export async function verifyPost(record) {
  const post = await verifyWiredoveRecord(record)
  requireThat(post.type !== 'profile', 'Expected a post')
  return post
}
