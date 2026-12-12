import { statSync } from 'node:fs'
import { resolve, sep } from 'node:path'

// Paths whose name changes whenever their bytes do, so a copy can be kept for
// good: the build's hashed chunks, and the engine's network, which Stockfish
// names by the first twelve hex digits of its SHA-256.
const NETWORK = /^\/stockfish\/nn-[a-f0-9]{12}\.nnue$/

/** `url` is the request's path, query string included. */
export function isContentNamed(url: string | undefined): boolean {
  if (!url) return false
  const path = url.split('?', 1)[0]
  return path.startsWith('/assets/') || NETWORK.test(path)
}

/**
 * Whether `url` is a content-named path for a file that `root` really holds.
 *
 * The name alone is not enough to keep an answer for good: a name with no file
 * behind it is answered with the app's HTML, and a revalidation of that answer
 * is a 304 with no content type to tell it apart from the real file. Kept for a
 * year, the HTML would stand in for a chunk or a network that arrives later.
 */
export function isKeptFile(root: string, url: string | undefined): boolean {
  if (!url || !isContentNamed(url)) return false
  let path: string
  try {
    path = decodeURIComponent(url.split('?', 1)[0])
  } catch {
    return false
  }
  const base = resolve(root)
  const file = resolve(base, `.${path}`)
  if (!file.startsWith(base + sep)) return false
  // "/assets/../index.html" starts like a hashed chunk and is the page.
  if (
    !isContentNamed(
      `/${file
        .slice(base.length + 1)
        .split(sep)
        .join('/')}`,
    )
  )
    return false
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}
