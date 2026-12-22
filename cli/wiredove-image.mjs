import { base64Decode } from './core.mjs'
import { matchesMedia } from './media.mjs'
import { gossip, hashString } from './wiredove-sync.mjs'

const maxImageBytes = 8 * 1024 * 1024

export async function readLegacyWiredoveImage(origin, hash) {
  for (const value of await gossip(origin, hash)) {
    const image = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(value)
    if (image && image[2].length <= maxImageBytes * 4 / 3 + 4 && await hashString(value) === hash &&
        matchesMedia(base64Decode(image[2]), 'image/' + image[1])) return value
  }
}
