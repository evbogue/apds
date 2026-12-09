// Read-only peer requests. Received records and blocks are verified and
// committed by the requesting node through its own local APDS.
const idPattern = /^[A-Za-z0-9_-]{43}$/
const pageSize = 32

export function attachGitPeer(socket, apds, andfsBlocks) {
  let snapshot
  let busy = false
  const canonical = id => typeof id === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(id)
    ? Buffer.from(id, 'base64').toString('base64url') : null

  async function index() {
    await apds.ensureOpenLog()
    const records = []
    for (const { sig, text, hash } of await apds.query()) {
      if (!text || !/^---\r?\n/.test(text) || !/^type:\s*git-(?:repo|writers|update|push-receipt)\s*$/m.test(text)) continue
      let fields
      try { fields = await apds.parseYaml(text) } catch { continue }
      if (!['git-repo', 'git-writers', 'git-update', 'git-push-receipt'].includes(fields?.type)) continue
      const id = hash ?? await apds.hash(sig)
      const repo = fields.type === 'git-repo' ? canonical(id) : canonical(fields.repo?.id)
      if (repo) records.push({ repo, type: fields.type, record: { id, signature: sig, content: text } })
    }
    return records
  }

  socket.on('message', async (bytes, binary) => {
    if (binary || bytes.length > 512 || busy) return socket.close(1008)
    busy = true
    try {
      const { op, repo, hash, offset = 0 } = JSON.parse(bytes.toString())
      if (op === 'block' && idPattern.test(hash)) {
        const response = await andfsBlocks(new Request('http://localhost/andfs/blocks/' + hash), false)
        if (!response?.ok) socket.send(JSON.stringify({ error: 'Block unavailable' }))
        else socket.send(Buffer.from(await response.arrayBuffer()))
        return
      }
      if (!Number.isSafeInteger(offset) || offset < 0 ||
          !['inventory', 'records'].includes(op) || (op === 'records' && !idPattern.test(repo))) {
        throw Error('Invalid peer request')
      }
      if (offset === 0) {
        const records = (await index()).filter(entry => op === 'inventory' ? entry.type === 'git-repo' : entry.repo === repo)
        snapshot = { op, repo, records }
      }
      if (!snapshot || snapshot.op !== op || snapshot.repo !== repo) throw Error('Restart peer request')
      const { records } = snapshot
      const page = records.slice(offset, offset + pageSize).map(entry => entry.record)
      socket.send(JSON.stringify({ records: page, nextSince: offset + page.length < records.length ? String(offset + page.length) : null }))
      if (offset + page.length >= records.length) snapshot = undefined
    } catch {
      if (socket.readyState === 1) socket.send(JSON.stringify({ error: 'Peer request failed' }))
    } finally {
      busy = false
    }
  })
}
