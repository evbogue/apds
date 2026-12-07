import { parseJson } from './core.mjs'
import { verifyPost } from './social.mjs'
import { hasFrontMatter } from './wiredove-content.mjs'
import { storePost } from './social-store.mjs'

const maxPostBytes = 65536 * 6 + 1024

function reply(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store'
  }).end(JSON.stringify(body))
}

export async function receivePost(root, request, response, verify = verifyPost, prepare) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    reply(response, 415, { error: 'Expected application/json' })
    return
  }

  let record, post
  try {
    let size = 0
    const chunks = []
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > maxPostBytes) {
        reply(response, 413, { error: 'Post envelope exceeds the allowed size' })
        request.resume()
        return
      }
      chunks.push(chunk)
    }
    record = parseJson(Buffer.concat(chunks, size))
    post = await verify(record)
    if (!post.wiredove || !hasFrontMatter(record.content)) throw Error('Expected a Wiredove post with YAML front matter')
  } catch {
    reply(response, 400, { error: 'Invalid signed post' })
    return
  }

  if (prepare) {
    try {
      await prepare(post)
    } catch (error) {
      reply(response, 422, { error: error.message })
      return
    }
  }
  try {
    const created = await storePost(root, record)
    reply(response, created ? 201 : 200, { id: post.id, status: 'published' })
    return created ? record : null
  } catch (error) {
    console.error(error.message)
    reply(response, 503, { error: 'Post storage unavailable' })
  }
}
