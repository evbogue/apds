// Direct WebSocket live-push channel (the Trystero replacement): a serving
// node broadcasts each newly stored verified record to subscribed peers
// over /gossip/live, and a syncing node subscribes to its peer with Node's
// built-in WebSocket client. Node-only: the server side uses the `ws`
// package (an optional dependency, dynamically imported like Trystero, so a
// checkout without node_modules still serves over HTTP), and the client side
// uses the global WebSocket.
//
// Message format is one pair from the gossip poll's `messages` array:
// {"signature": "<208-char ANProto envelope>", "content": "<signed content>"}.
// The record ID is the SHA-256 of the signature, so the receiver rebuilds
// the exact envelope and runs the same verify + store path the poll client
// uses (sync-loop.storeLiveRecord). Delivery is best-effort: the sync loop
// stays as the fallback, and a (re)connect triggers a pull that re-pages
// from the persisted poll cursor, so anything missed while disconnected
// arrives through the ordinary catch-up path.

import { hashString } from './wiredove-sync.mjs'
import { storeLiveRecord } from './sync-loop.mjs'
import { readFollows } from './follows.mjs'
import { isGitRecordType, peekRecordType } from './git-records.mjs'

export const livePath = '/gossip/live'
const maxMessageChars = 200000
const maxBackoffMs = 30000

export function createLiveHub() {
  const sockets = new Set()
  return {
    get size() {
      return sockets.size
    },
    add(socket) {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => {
        try {
          socket.terminate()
        } catch {}
        sockets.delete(socket)
      })
    },
    broadcast(signature, content) {
      if (sockets.size === 0) return
      const text = JSON.stringify({ signature, content })
      for (const socket of [...sockets]) {
        try {
          // 1 is WebSocket.OPEN; the hub never imports `ws` itself.
          if (socket.readyState === 1) socket.send(text)
        } catch {
          try {
            socket.terminate()
          } catch {}
          sockets.delete(socket)
        }
      }
    }
  }
}

// Attach the upgrade endpoint to a serving node's HTTP server. Returns
// false when the `ws` package is not installed: the node keeps serving
// over HTTP and peers fall back to the sync loop.
export async function attachLiveServer(server, hub, { logError = console.error } = {}) {
  let WebSocketServer
  try {
    ({ WebSocketServer } = await import('ws'))
  } catch (error) {
    logError(`live gossip unavailable: ${error.message} (run npm install for the ws package)`)
    return false
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })
  wss.on('connection', socket => hub.add(socket))
  server.on('upgrade', (request, socket, head) => {
    let pathname
    try {
      pathname = new URL(request.url, 'http://127.0.0.1').pathname
    } catch {
      pathname = ''
    }
    if (pathname !== livePath) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws, request))
  })
  // Diagnostics go to stderr: serve's stdout carries the clone URL, and
  // tests read that file verbatim as the URL.
  logError('live gossip listening on /gossip/live')
  return true
}

export function liveWsUrl(origin) {
  const url = new URL(origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = livePath
  url.search = ''
  url.hash = ''
  return url.toString()
}

// Subscribe to a peer's live feed. Incoming records go through the same
// verify + store path as the poll; a newly stored git record triggers a
// pull so its bundle is fetched and the selection advances promptly.
// On (re)connect a pull runs for catch-up from the persisted cursor.
// Reconnects use exponential backoff starting at 1s, doubling to a 30s
// cap (the Wiredove websocket.js pattern), reset on open.
export function startLiveSync({ root, url, requestPull, onStored, log = console.log, logError = console.error }) {
  const peer = liveWsUrl(url)
  let socket = null
  let stopped = false
  let backoffMs = 1000
  let timer = null

  async function handleMessage(text) {
    if (typeof text !== 'string' || text.length > maxMessageChars) return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      logError('live: ignoring malformed message')
      return
    }
    const { signature, content } = message ?? {}
    if (typeof signature !== 'string' || signature.length !== 208 ||
      typeof content !== 'string' || content.length === 0) {
      logError('live: ignoring malformed message')
      return
    }
    try {
      const record = { id: await hashString(signature), signature, content }
      // The follow list is re-read per record so edits take effect
      // without a restart, like the pull client's per-pull read.
      const stored = await storeLiveRecord(root, record, url, readFollows(root))
      if (!stored) return
      log(`live: stored ${record.id}`)
      onStored?.(record)
      if (isGitRecordType(await peekRecordType(record.content))) await requestPull()
    } catch (error) {
      logError(`live: rejected record: ${error.message}`)
    }
  }

  function scheduleReconnect() {
    if (stopped || timer) return
    timer = setTimeout(() => {
      timer = null
      connect()
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs)
    }, backoffMs)
  }

  function connect() {
    if (stopped) return
    socket = new WebSocket(peer)
    socket.addEventListener('open', () => {
      if (stopped) {
        socket.close()
        return
      }
      backoffMs = 1000
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      log(`live: connected to ${url}`)
      void requestPull()
    })
    socket.addEventListener('message', event => void handleMessage(event.data))
    socket.addEventListener('error', () => {
      // The close event follows and schedules the reconnect.
    })
    socket.addEventListener('close', () => {
      if (socket) log(`live: disconnected from ${url}`)
      socket = null
      scheduleReconnect()
    })
  }

  connect()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
    if (socket) {
      const closing = socket
      socket = null
      closing.close()
    }
  }
}
