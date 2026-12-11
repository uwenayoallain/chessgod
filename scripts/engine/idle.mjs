// How long to wait before asking again when the queue had nothing to offer.
//
// With the library 99.4% analysed the queue is empty most of the time, and
// asking every 60s cost a pool walk on the backend each time (3-10s of
// Postgres, measured) for an answer that had not changed. The wait doubles
// while the library's counts stay the same, up to a ceiling, and starts over
// the moment they move: an import or an upload is new work, or new coverage.

export function createIdleWait({ baseMs, maxMs }) {
  let waitMs = baseMs
  let lastSignature = null
  return {
    /** The wait after a batch that offered nothing, for the counts it carried. */
    next(signature) {
      waitMs = signature === lastSignature ? Math.min(waitMs * 2, maxMs) : baseMs
      lastSignature = signature
      return waitMs
    },
    /** A batch with work in it: the next empty one starts from the base again. */
    reset() {
      waitMs = baseMs
      lastSignature = null
    },
  }
}

/**
 * Sit out an idle wait, ending it early when the library's work signal moves.
 *
 * The doubling above is what made an empty queue cheap, and also what made a
 * new game wait: imported while the crawler slept, it sat unsearched for up to
 * the ceiling (thirty minutes) while the player opened it and reviewed it in
 * the browser instead. `readSignal` asks the backend for a token that moves
 * when an import changes what there is to analyse (one Redis read, no queue
 * walk), so it can be asked every few seconds for the whole wait.
 *
 * `baseline` is the token the empty queue answer carried, so an import that
 * landed between that answer and this wait still reads as news. Without one
 * (an older backend) the first reading is taken as the baseline. A reading
 * that fails is skipped: the queue loop owns outages, and a backend that is
 * down has no new work to offer either.
 *
 * Resolves true when the signal moved, false when the wait ran its length or
 * the crawler was told to stop.
 */
export async function waitUnlessNews({
  waitMs, pollMs, baseline, readSignal, sleep, stopped = () => false, now = Date.now,
}) {
  const deadline = now() + waitMs
  let known = baseline ?? null
  while (!stopped()) {
    const left = deadline - now()
    if (left <= 0) return false
    await sleep(Math.min(pollMs, left))
    if (stopped() || now() >= deadline) return false
    let current
    try {
      current = await readSignal()
    } catch {
      continue
    }
    if (current == null) continue
    if (known == null) known = current
    else if (current !== known) return true
  }
  return false
}
