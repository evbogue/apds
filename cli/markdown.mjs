import { Marked } from './vendor/marked/marked.esm.js'

const escape = value => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])

export const isSafeLink = href => /^(https?:\/\/|mailto:)/i.test(href) && !/[\x00-\x20]/.test(href)

// linkUrl, when given, resolves every link href and returns a URL string or
// null (render the label as plain text). Without it, only safe absolute
// links are linked, as before.
export function renderMarkdown(markdown, imageUrl, linkUrl) {
  const parser = new Marked({
    breaks: true,
    renderer: {
      html(text) { return escape(text) },
      text(text) { return text.replace(/</g, '&lt;').replace(/>/g, '&gt;') },
      link(href, _title, label) {
        if (linkUrl) {
          const resolved = linkUrl(href)
          return resolved ? `<a href="${escape(resolved)}" rel="nofollow noreferrer">${label}</a>` : label
        }
        return isSafeLink(href) ? `<a href="${escape(href)}" rel="nofollow noreferrer">${label}</a>` : label
      },
      image(href, _title, text) {
        const src = imageUrl(href)
        return src ? `<img src="${escape(src)}" alt="${escape(text)}" loading="lazy">` : escape(text)
      }
    }
  })
  try {
    return parser.parse(markdown)
  } catch {
    return `<p>${escape(markdown)}</p>`
  }
}

// Resolve a relative Markdown link or image against the directory of the
// file being rendered, staying inside the repository at the given revision.
// Returns a repository-relative path and optional fragment.
export function resolveRepoPath(baseDir, href, decode = false) {
  if (!href || href.startsWith('#')) return null
  const hash = href.indexOf('#')
  const target = hash === -1 ? href : href.slice(0, hash)
  const fragment = hash === -1 ? '' : href.slice(hash + 1)
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return null
  const joined = target.startsWith('/') ? target : `${baseDir ? baseDir + '/' : ''}${target}`
  const segments = []
  for (const raw of joined.split('/')) {
    let segment = raw
    if (decode) {
      try {
        segment = decodeURIComponent(raw)
      } catch {
        return null
      }
      if (segment.includes('/') || segment.includes('\0')) return null
    }
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!segments.length) return null
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  const path = segments.join('/')
  if (!path) return null
  return { path, fragment }
}
