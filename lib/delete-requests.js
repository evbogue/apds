// A relay operator lists records the relay has deleted and asks readers to
// delete too. Readers decide for themselves; the relay never deletes from them.
import { isDigest } from './partition-store.js'

export function parseDeleteRequests(text) {
  const requests = JSON.parse(text)?.requests
  if (!Array.isArray(requests) || requests.length > 32) throw Error('Delete requests need a list of at most 32 requests')
  return requests.map(request => {
    const { ids, reason } = request ?? {}
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(isDigest)) {
      throw Error('A delete request needs 1 to 100 full record IDs')
    }
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      throw Error('A delete request needs a reason of at most 500 characters')
    }
    return { ids: [...new Set(ids)], reason: reason.trim() }
  })
}
