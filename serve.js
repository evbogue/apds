import { serveDir, serveFile } from 'https://deno.land/std@0.224.0/http/file_server.ts'
import { apds } from './apds.js'
import { createRelay, connectPeer } from './relay-server.js'

const env = name => Deno.permissions.querySync({ name: 'env', variable: name }).state === 'granted'
  ? Deno.env.get(name)
  : undefined

const relay = await createRelay({
  apds,
  namespace: env('APDS_NAMESPACE') || 'apdsv1',
  serveStatic: (request, file) => file
    ? serveFile(request, Deno.cwd() + file)
    : serveDir(request, { enableCors: true })
})

const peer = env('APDS_PEER')
if (peer) connectPeer(relay, peer)

Deno.serve({
  hostname: env('APDS_HOST') || '0.0.0.0',
  port: Number(env('APDS_PORT') || 9000)
}, request => relay.handle(request, () => {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return
  const { socket, response } = Deno.upgradeWebSocket(request)
  relay.attachSocket(socket)
  return response
}))
