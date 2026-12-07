// The shared author-chain head rule (§2/§5): among an author's held Wiredove
// messages, the head is a tip — a message no held message references — with
// the greatest timestamp, ties broken by the lexically smallest ID. The CLI
// (wiredove-content.mjs) and the browser publishers (artifact-session.js,
// vendor/apds/apds.js) all use this one function, so a backdated child or a
// stale stored pointer can never fork the chain. Zero imports: this module
// runs unchanged in Node and in the browser, and is served as a Wiredove
// asset (see browser-assets.json).
export function authorHead(messages, author) {
  const own = messages.filter(message => message.wiredove && message.author === author)
  const referenced = new Set(own.map(message => message.previous))
  return own.filter(message => !referenced.has(message.id))
    .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
}
