const digest = /^[A-Za-z0-9+/]{43}=$/

export function createAuthorTips({ includeGit = false } = {}) {
  const records = new Map()
  const tips = new Map()
  const waiting = new Map()

  function add(id, author, parsed) {
    if (records.has(id)) return
    const git = includeGit && parsed?.type === 'git-update'
    const social = parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      !(typeof parsed.type === 'string' && parsed.type.startsWith('git-'))
    records.set(id, social || git ? author : null)
    const successors = waiting.get(id)
    waiting.delete(id)
    if (!social && !git) return
    if (!tips.has(author)) tips.set(author, new Set())
    const own = tips.get(author)
    if (!successors?.has(author)) own.add(id)
    const parent = git ? parsed.authorPrevious : parsed.previous
    if (typeof parent !== 'string' || !digest.test(parent) || parent === id) return
    if (records.get(parent) === author) own.delete(parent)
    else if (!records.has(parent)) {
      if (!waiting.has(parent)) waiting.set(parent, new Set())
      waiting.get(parent).add(author)
    }
  }

  function list(author, limit, after) {
    const own = tips.get(author)
    const heads = []
    let started = !own?.has(after)
    for (const id of own ?? []) {
      if (!started) {
        if (id === after) started = true
        continue
      }
      if (heads.length >= limit) return { heads, more: true }
      heads.push({ author, id })
    }
    return { heads, more: false }
  }

  return { add, list }
}
