// Local following: the node operator's private list of author keys. The
// list lives in the data directory as follows.json, next to the store
// state, and is never published, synced, or served: a follow graph later
// would only be a way to fill this list, not replace it.
//
// Absent means unrestricted: a node with no list replicates and shows
// every post, exactly as before. Present means restricted to its contents,
// even when empty: an operator who unfollows everyone gets no posts, not
// a revert to everything. The list is read on every pull and every feed
// render, so edits take effect without a restart. Writes use the same
// staged-file, atomic-rename, directory-sync pattern as the selection.

import { join } from 'node:path'
import { base64Encode, decodeHash, parseJson, requireThat } from './core.mjs'
import { persist, readOptional } from './storage.mjs'

// An author key in the exact form records carry it: the canonical Base64
// encoding of the 32-byte Ed25519 public key, as recordAuthor returns it.
// Canonicalizing the input makes CLI keys match verified authors exactly.
export function validateAuthor(value) {
  let bytes
  try {
    bytes = decodeHash(value, 32)
  } catch {
    throw new Error('Invalid author key')
  }
  return base64Encode(bytes)
}

// The follow list, or null when no list exists and the node is
// unrestricted. A corrupt list fails loudly: silently showing everything
// would violate the operator's choice.
export function readFollows(root) {
  const bytes = readOptional(join(root, 'follows.json'))
  if (bytes === undefined) return null
  let list
  try {
    list = parseJson(bytes)
  } catch {
    throw new Error('Invalid follows.json')
  }
  requireThat(Array.isArray(list), 'Invalid follows.json')
  const authors = new Set()
  for (const entry of list) authors.add(validateAuthor(entry))
  return authors
}

function writeFollows(root, authors) {
  persist(root, 'follows.json', JSON.stringify([...authors].sort()), true)
}

export function followAuthor(root, author) {
  const authors = readFollows(root) ?? new Set()
  if (!authors.has(author)) {
    authors.add(author)
    writeFollows(root, authors)
  }
  return { author, following: true }
}

export function unfollowAuthor(root, author) {
  const authors = readFollows(root)
  // No list means unrestricted: unfollowing must not create an empty list
  // and suddenly restrict the node to nothing.
  if (authors !== null && authors.delete(author)) writeFollows(root, authors)
  return { author, following: false }
}

export function listFollows(root) {
  const authors = readFollows(root)
  return { restricted: authors !== null, authors: authors === null ? [] : [...authors].sort() }
}
