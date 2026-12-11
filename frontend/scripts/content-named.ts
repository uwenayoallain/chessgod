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
