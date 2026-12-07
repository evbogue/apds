import { join } from 'node:path'
import { openContentSignature, recordPath, requireThat } from './core.mjs'
import { verifyWiredoveRecord } from './social.mjs'
import { storePost } from './social-store.mjs'
import { listVerifiedPosts, readOptional } from './storage.mjs'
import { hashString, signedContentHash } from './wiredove-sync.mjs'
import { hasFrontMatter } from './wiredove-content.mjs'

import { readLegacyWiredoveImage } from './wiredove-image.mjs'

const maxContentBytes = 65536
const maxStaged = 128
const pageSize = 100
const maxPageBytes = 16 * 1024 * 1024
const headers = {
  'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff'
}

export function wiredoveGossip(root, media, avatars, repository, hooks = {}) {
  const staged = new Map()
  const waiting = new Map()

  function remember(map, key, value) {
    map.delete(key)
    map.set(key, value)
    if (map.size > maxStaged) map.delete(map.keys().next().value)
  }

  async function receive(signature, content) {
    requireThat(hasFrontMatter(content), 'Expected Wiredove YAML front matter')
    const record = { id: await hashString(signature), signature, content }
    await verifyWiredoveRecord(record)
    if (await storePost(root, record)) hooks.onStored?.(record)
  }
  const visible = async () => (await listVerifiedPosts(root))
    .filter(({ post }) => post.wiredove)

  async function legacyImage(entries, hash) {
    for (const { post } of entries) {
      if (post.image !== hash) continue
      const source = readOptional(join(root, 'wiredove-sources', recordPath(post.id)))
      if (!source) continue
      // Use only the locally recorded origin of a verified signed reference.
      return readLegacyWiredoveImage(source.toString(), hash).catch(() => undefined)
    }
  }

  return {
    async blob(response, hash) {
      try {
        for (const { post } of await visible()) {
          const key = recordPath(post.id)
          let bytes
          if (post.avatar) bytes = await avatars.attachmentBlock(post, hash)
          for (const item of post.media ?? []) {
            if (bytes) break
            bytes = await media.attachmentBlock(hash, key, item.id)
          }
          if (!bytes) continue
          response.writeHead(200, { ...headers, 'Content-Type': 'application/octet-stream' }).end(bytes)
          return
        }
        response.writeHead(404, headers).end()
      } catch {
        response.writeHead(503, headers).end()
      }
    },

    async poll(response, since) {
      try {
        const entries = [repository, ...await visible()].filter(entry => entry.timestamp > since)
          .sort((a, b) => a.timestamp - b.timestamp)
        let end = Math.min(pageSize, entries.length)
        while (end < entries.length && entries[end].timestamp === entries[end - 1].timestamp) end++
        requireThat(end <= 256, 'Too many Wiredove records share one timestamp')
        const page = entries.slice(0, end)
        const body = JSON.stringify({
          messages: page.flatMap(({ record }) => [record.signature, record.content]),
          nextSince: page.at(-1)?.timestamp ?? since
        })
        requireThat(Buffer.byteLength(body) <= maxPageBytes, 'Wiredove poll page exceeds size limit')
        response.writeHead(200, headers).end(body)
      } catch (error) {
        console.error(error.message)
        response.writeHead(503, headers).end('{}')
      }
    },

    async gossip(request, response) {
      let status = 200
      let messages = []
      try {
        requireThat(/^text\/plain(?:\s*;|$)/i.test(request.headers['content-type'] ?? ''), 'Expected text/plain')
        let size = 0
        const parts = []
        for await (const part of request.iterator({ destroyOnReturn: false })) {
          size += part.length
          requireThat(size <= maxContentBytes, 'Gossip input exceeds size limit')
          parts.push(part)
        }
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts))
        if (/^[A-Za-z0-9+/]{43}=$/.test(text)) {
          const entries = await visible()
          const publicMessages = [repository, ...entries]
          const record = publicMessages.find(entry => entry.record.id === text)?.record
          const content = publicMessages.find(entry => entry.post.contentHash === text)?.record.content
          const own = entries.filter(entry => entry.post.author === text)
          const referenced = new Set(own.map(entry => entry.post.previous))
          const tips = own.filter(entry => !referenced.has(entry.record.id))
            .sort((a, b) => b.timestamp - a.timestamp || (a.record.id < b.record.id ? -1 : 1))
          const image = !record && content === undefined && !tips.length ? await legacyImage(entries, text) : undefined
          messages = [record?.signature, content, image, ...tips.map(entry => entry.record.signature)]
            .filter(value => value !== undefined)
        } else {
          const contentHash = signedContentHash(text)
          if (contentHash) {
            await openContentSignature(text)
            const content = staged.get(contentHash) ??
              (await visible()).find(entry => entry.post.contentHash === contentHash)?.record.content
            if (content !== undefined) {
              await receive(text, content)
            } else {
              remember(waiting, await hashString(text), { contentHash, signature: text })
              messages = [contentHash]
            }
          } else {
            const id = await hashString(text)
            remember(staged, id, text)
            for (const [key, entry] of waiting) {
              if (entry.contentHash !== id) continue
              waiting.delete(key)
              await receive(entry.signature, text)
            }
          }
        }
      } catch (error) {
        request.resume()
        status = 400
      }
      response.writeHead(status, headers).end(JSON.stringify({ messages }))
    }
  }
}
