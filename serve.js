import { serveFile } from 'https://deno.land/std@0.224.0/http/file_server.ts'
import { apds } from './apds.js'
import { createRelay, connectPeer, isStaticAsset } from './relay-server.js'
import { parseDeleteRequests } from './lib/delete-requests.js'

const env = name => Deno.permissions.querySync({ name: 'env', variable: name }).state === 'granted'
  ? Deno.env.get(name)
  : undefined

const deleteRequests = env('APDS_DELETE_REQUESTS')
const relay = await createRelay({
  apds,
  deleteRequests: deleteRequests ? parseDeleteRequests(await Deno.readTextFile(deleteRequests)) : [],
  namespace: env('APDS_NAMESPACE') || 'apdsv1',
  serveStatic: (request, file = new URL(request.url).pathname) => {
    if (file === '/') file = '/index.html'
    if (!['GET', 'HEAD'].includes(request.method) ||
        !isStaticAsset(file)) {
      return new Response('Not found', { status: 404 })
    }
    return serveFile(request, Deno.cwd() + file)
  }
})

const peer = env('APDS_PEER')
if (peer) connectPeer(relay, peer)

Deno.serve({
  hostname: env('APDS_HOST') || '0.0.0.0',
  port: Number(env('APDS_PORT') || 9000)
}, request => relay.handle(request, () => {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return
  if (new URL(request.url).pathname !== '/') return new Response('Not found', { status: 404 })
  const { socket, response } = Deno.upgradeWebSocket(request)
  relay.attachSocket(socket)
  return response
}))
