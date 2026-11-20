// HTTP transport for APDS replication clients. Callers own verification and admission.
export function openHttpPeer(origin, { timeoutMs = 30000, fetchImpl = fetch } = {}) {
  const base = new URL(origin).origin
  return async function read(path, { maxBytes, signal } = {}) {
    const response = await fetchImpl(base + path, {
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Object.assign(new Error(`Sync request failed with status ${response.status}`), { status: response.status })
    }
    const reader = response.body.getReader()
    const chunks = []
    let length = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        length += value.length
        if (maxBytes !== undefined && length > maxBytes) throw new Error('Peer response exceeds size limit')
        chunks.push(value)
      }
      const bytes = new Uint8Array(length)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
      return bytes
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
}
