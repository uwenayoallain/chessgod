import { expect, it, vi } from 'vite-plus/test'

import { runReviewPickup } from './review-pickup'

/** A review whose positions leave `owed` as the server or the pool answers them. */
function review(owed: string[]) {
  const waits: number[] = []
  const hydrated: string[] = []
  return {
    owed,
    waits,
    hydrated,
    sleep: (ms: number) => {
      waits.push(ms)
      return Promise.resolve()
    },
    hydrate: (rows: Record<string, { depth: number }>) => {
      for (const fen of Object.keys(rows)) {
        hydrated.push(fen)
        const at = owed.indexOf(fen)
        if (at >= 0) owed.splice(at, 1)
      }
    },
  }
}

it('takes what the crawler stored and stops when the review owes nothing', async () => {
  const game = review(['a', 'b', 'c', 'd'])
  // The crawler finishes two positions before each look.
  const fetchRows = vi.fn(async (fens: string[]) =>
    Object.fromEntries(fens.slice(0, 2).map((fen) => [fen, { depth: 20 }])),
  )
  const picked = await runReviewPickup({
    pending: () => [...game.owed],
    fetchRows,
    hydrate: game.hydrate,
    stopped: () => false,
    sleep: game.sleep,
  })
  expect(picked).toBe(4)
  expect(game.hydrated).toEqual(['a', 'b', 'c', 'd'])
  expect(fetchRows.mock.calls.map(([fens]) => fens)).toEqual([
    ['a', 'b', 'c', 'd'],
    ['c', 'd'],
  ])
  // News every time: the wait never grows. The third wait finds nothing owed.
  expect(game.waits).toEqual([5_000, 5_000, 5_000])
})

it('looks less often while the server has nothing new, and starts over when it does', async () => {
  const game = review(['a', 'b'])
  const answers: Array<Record<string, { depth: number }>> = [
    {},
    {},
    {},
    {},
    { a: { depth: 20 } },
    {},
    { b: { depth: 20 } },
  ]
  await runReviewPickup({
    pending: () => [...game.owed],
    fetchRows: async () => answers.shift() ?? {},
    hydrate: game.hydrate,
    stopped: () => false,
    sleep: game.sleep,
  })
  expect(game.waits).toEqual([5_000, 10_000, 20_000, 20_000, 20_000, 5_000, 10_000, 5_000])
  expect(game.hydrated).toEqual(['a', 'b'])
})

it('asks in batches the endpoint accepts', async () => {
  const fens = Array.from({ length: 5 }, (_, index) => `fen-${index}`)
  const game = review([...fens])
  const fetchRows = vi.fn(async (asked: string[]) =>
    Object.fromEntries(asked.map((fen) => [fen, { depth: 20 }])),
  )
  await runReviewPickup({
    pending: () => [...game.owed],
    fetchRows,
    hydrate: game.hydrate,
    stopped: () => false,
    sleep: game.sleep,
    batch: 2,
  })
  expect(fetchRows.mock.calls.map(([asked]) => asked.length)).toEqual([2, 2, 1])
})

it('stops for another game without asking again, and drops an answer that arrives late', async () => {
  const game = review(['a', 'b'])
  let stale = false
  const fetchRows = vi.fn(async () => {
    // Another game is loaded while the request is in the air.
    stale = true
    return { a: { depth: 20 } }
  })
  const picked = await runReviewPickup({
    pending: () => [...game.owed],
    fetchRows,
    hydrate: game.hydrate,
    stopped: () => stale,
    sleep: game.sleep,
  })
  expect(picked).toBe(0)
  expect(game.hydrated).toEqual([])
  expect(fetchRows).toHaveBeenCalledOnce()
})

it('treats a failed look as no news, never as the end of the review', async () => {
  const game = review(['a'])
  let calls = 0
  await runReviewPickup({
    pending: () => [...game.owed],
    fetchRows: async () => {
      calls += 1
      if (calls < 3) throw new Error('offline')
      return { a: { depth: 20 } }
    },
    hydrate: game.hydrate,
    stopped: () => false,
    sleep: game.sleep,
  })
  expect(game.hydrated).toEqual(['a'])
  expect(game.waits).toEqual([5_000, 10_000, 20_000, 5_000])
})
