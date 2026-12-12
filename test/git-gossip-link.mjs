// A controllable B–C test link. Signed records always pass. Binary block
// replies are withheld until the test chooses the one chunk to interrupt.
import { WebSocket, WebSocketServer } from 'ws'
import { existsSync, readFileSync } from 'node:fs'
const [port, peer, gate] = process.argv.slice(2)
const server = new WebSocketServer({ host: '127.0.0.1', port: Number(port) })
server.on('connection', downstream => {
  const upstream = new WebSocket(peer)
  const pending = []
  downstream.on('message', (data, binary) => {
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary })
    else pending.push([data, binary])
  })
  upstream.on('open', () => {
    for (const [data, binary] of pending) upstream.send(data, { binary })
  })
  upstream.on('message', (data, binary) => {
    if (binary && data.toString('ascii', 4, 6) === 'BK' &&
        (!existsSync(gate) || readFileSync(gate, 'utf8').trim() === data.toString('ascii', 6, 49))) return
    if (downstream.readyState === WebSocket.OPEN) downstream.send(data, { binary })
  })
  upstream.on('error', () => downstream.terminate())
  downstream.on('close', () => upstream.terminate())
})
