// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

import type { UCIInfo } from '@/lib/stockfish/uci'
import { STARTING_FEN, useAppStore } from '@/store/app-store'
import { useEngineStore } from '@/store/engine-store'

import { RetryMistakes, useRetryStore } from './retry-mistakes'

const postTrainingEvent = vi.fn()

vi.mock('@/hooks/use-training', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/use-training')>()),
  postTrainingEvent: (...args: unknown[]) => postTrainingEvent(...args),
}))

vi.mock('@/lib/sound', () => ({ play: vi.fn() }))

const AFTER_NF3 = 'rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 1'

function lines(cp: number, best: string): UCIInfo[] {
  return [
    {
      depth: 16,
      seldepth: null,
      multipv: 1,
      score: { type: 'cp', value: cp },
      nodes: null,
      nps: null,
      time: null,
      pv: [best],
    },
  ]
}

function startRetry() {
  useAppStore.setState({ username: 'tester' })
  act(() => {
    useRetryStore.getState().start({
      gameKey: 'g1',
      returnNodeId: 'root',
      items: [
        {
          ply: 1,
          fenBefore: STARTING_FEN,
          parentNodeId: 'root',
          lastUci: null,
          san: 'e4',
          uci: 'e2e4',
          bestUci: 'd2d4',
          label: 'Mistake',
          cpLoss: 150,
        },
      ],
    })
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <RetryMistakes />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  postTrainingEvent.mockReset().mockResolvedValue(null)
  useAppStore.getState().clearLoadedLine()
})

afterEach(() => {
  cleanup()
  useRetryStore.getState().end()
})

it('never marks a move wrong because the engine gave up checking it', async () => {
  // Every search gives up, before the attempt and after it.
  const playMove = vi.fn().mockResolvedValue(null)
  useEngineStore.setState({ playMove })
  startRetry()

  act(() => {
    useAppStore.getState().pushPosition(AFTER_NF3, 'Nf3', 'g1f3')
  })

  await screen.findByText('Could not check that move. Try it again.')
  // The position before the move was searched again once before giving up.
  expect(playMove.mock.calls.filter(([fen]) => fen === STARTING_FEN).length).toBe(3)
  expect(postTrainingEvent).not.toHaveBeenCalled()
  expect(screen.queryByText(/doesn't hold/)).toBeNull()
})

it('searches once more when the engine fails, and then judges the move', async () => {
  let startCalls = 0
  const playMove = vi.fn(async (fen: string) => {
    if (fen === STARTING_FEN) {
      startCalls += 1
      // The search started with the position fails; the second one answers.
      if (startCalls === 1) throw new Error('worker died')
      return lines(30, 'd2d4')
    }
    // Nf3 is as good as d4: the opponent's side reads it as -0.25.
    return lines(-25, 'd7d5')
  })
  useEngineStore.setState({ playMove })
  startRetry()

  act(() => {
    useAppStore.getState().pushPosition(AFTER_NF3, 'Nf3', 'g1f3')
  })

  await waitFor(() =>
    expect(postTrainingEvent).toHaveBeenCalledWith('tester', 'retry_found', 'retry:g1:1'),
  )
  expect(postTrainingEvent).not.toHaveBeenCalledWith('tester', 'retry_missed', expect.anything())
})
