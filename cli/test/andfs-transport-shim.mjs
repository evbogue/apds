import { createServer } from 'node:http'
import { once } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'

const [origin, port] = process.argv.slice(2)
const server = createServer(async (request, response) => {
  try {
    const upstream = await fetch(new URL(request.url, origin))
    response.writeHead(upstream.status).end(Buffer.from(await upstream.arrayBuffer()))
  } catch {
    response.writeHead(502).end()
  }
})
const peers = new WebSocketServer({ server, path: '/andfs/peer' })
peers.on('connection', peer => {
  const url = new URL('/andfs/peer', origin)
  url.protocol = 'ws:'
  const upstream = new WebSocket(url)
  const opened = once(upstream, 'open')
  opened.catch(() => peer.terminate())
  upstream.on('message', (data, binary) => {
    if (peer.readyState === WebSocket.OPEN) peer.send(data, { binary })
  })
  peer.on('message', async data => {
    if (JSON.parse(data).op === 'block') {
      console.log('Dropped WebSocket on AndFS block request')
      peer.terminate()
      return
    }
    await opened
    upstream.send(data.toString())
  })
  peer.on('close', () => upstream.terminate())
  peer.on('error', () => upstream.terminate())
  upstream.on('error', () => peer.terminate())
})
server.listen(Number(port), '127.0.0.1')
