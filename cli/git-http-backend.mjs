import { spawn } from 'node:child_process'
import { basename, dirname } from 'node:path'
import { gitEnv, gitOptions } from './repository.mjs'
import { requireThat } from './core.mjs'

export function serveGit(request, response, bare, endpoint, query, write = false) {
  const child = spawn('git', [...gitOptions, '-c', `http.receivepack=${write}`, 'http-backend'], {
    env: {
      ...gitEnv,
      GIT_PROJECT_ROOT: dirname(bare),
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: `/${basename(bare)}${endpoint}`,
      REQUEST_METHOD: request.method,
      QUERY_STRING: query,
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      CONTENT_LENGTH: request.headers['content-length'] ?? '',
      HTTP_GIT_PROTOCOL: request.headers['git-protocol'] ?? '',
      REMOTE_ADDR: request.socket.remoteAddress ?? ''
    },
    stdio: ['pipe', 'pipe', 'inherit']
  })

  function fail() {
    if (response.headersSent) response.destroy()
    else response.writeHead(502).end('Git backend failed\n')
    child.kill()
  }

  let headers = Buffer.alloc(0)
  child.stdout.on('data', function readHeaders(chunk) {
    headers = Buffer.concat([headers, chunk])
    const end = headers.indexOf('\r\n\r\n')
    if (end === -1) {
      if (headers.length > 16384) fail()
      return
    }
    try {
      let status = 200
      for (const line of headers.subarray(0, end).toString('latin1').split('\r\n')) {
        const colon = line.indexOf(':')
        requireThat(colon > 0, 'Invalid Git backend header')
        const name = line.slice(0, colon)
        const value = line.slice(colon + 1).trim()
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0])
        else response.setHeader(name, value)
      }
      response.writeHead(status)
      child.stdout.off('data', readHeaders)
      const body = headers.subarray(end + 4)
      if (!response.write(body)) {
        child.stdout.pause()
        response.once('drain', () => child.stdout.resume())
      }
      child.stdout.pipe(response)
    } catch {
      fail()
    }
  })
  child.on('error', fail)
  child.on('close', () => {
    if (!response.headersSent) fail()
  })
  child.stdin.on('error', error => {
    if (error.code !== 'EPIPE') fail()
  })
  response.on('close', () => {
    if (!response.writableFinished) child.kill()
  })
  request.on('error', () => child.kill())
  request.pipe(child.stdin)
  return child
}
