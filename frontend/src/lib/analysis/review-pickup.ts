/**
 * While a game review runs, ask the server for the positions it still owes.
 *
 * A game is imported, the crawler wakes within seconds and starts on it, and
 * the player opens its review: two searches of the same positions, side by
 * side, each blind to the other. The stored rows were read once, when the game
 * loaded, so everything the crawler finished after that was searched again in
 * the browser. This reads them again every few seconds; the caller hydrates
 * what comes back and the review pool skips a position that is answered before
 * an engine reaches it (`skipServedReviewJob`).
 *
 * The wait doubles after a look that brought nothing new, up to `maxMs`, and
 * starts over when one does: a game the crawler will never search (below the
 * rating floor, another time control) costs a request every twenty seconds
 * for as long as its review runs, not one every five.
 */
export const REVIEW_PICKUP_MS = 5_000
export const REVIEW_PICKUP_MAX_MS = 20_000

export async function runReviewPickup<Row>({
  pending,
  fetchRows,
  hydrate,
  stopped,
  sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  intervalMs = REVIEW_PICKUP_MS,
  maxMs = REVIEW_PICKUP_MAX_MS,
  batch = 100,
}: {
  /** The review's unanswered positions, read fresh before every look. */
  pending: () => string[]
  /** Stored rows for up to `batch` positions, keyed by FEN. */
  fetchRows: (fens: string[]) => Promise<Record<string, Row>>
  hydrate: (rows: Record<string, Row>) => void
  /** The game was replaced, or the page is done with this review. */
  stopped: () => boolean
  sleep?: (ms: number) => Promise<void>
  intervalMs?: number
  maxMs?: number
  batch?: number
}): Promise<number> {
  let wait = intervalMs
  let picked = 0
  for (;;) {
    await sleep(wait)
    if (stopped()) return picked
    const fens = pending()
    if (!fens.length) return picked

    const chunks: string[][] = []
    for (let start = 0; start < fens.length; start += batch) {
      chunks.push(fens.slice(start, start + batch))
    }
    let found = 0
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const rows = await fetchRows(chunk)
          if (stopped() || !rows || typeof rows !== 'object') return
          const count = Object.keys(rows).length
          if (!count) return
          hydrate(rows)
          found += count
        } catch {
          // Offline or refused: the pool searches the position itself.
        }
      }),
    )
    picked += found
    wait = found ? intervalMs : Math.min(maxMs, wait * 2)
  }
}
