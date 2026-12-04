// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

import { STARTING_FEN, useAppStore } from '@/store/app-store'
import { useEngineStore } from '@/store/engine-store'
import { useSparStore } from '@/store/spar-store'

import { takeBackSparringMove, useSparringController } from './use-sparring'

vi.mock('@/hooks/use-theory', () => ({
  theoryQuery: (fen: string) => ({
    queryKey: ['theory', fen],
    queryFn: () => Promise.reject(new Error('no book in tests')),
  }),
}))

const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -'

function startGame() {
  useAppStore.getState().loadPosition(STARTING_FEN)
  useSparStore.getState().setTimeControl(null)
  useSparStore.getState().start({
    userColor: 'white',
    elo: 1500,
    rated: false,
    epoch: useAppStore.getState().treeEpoch,
    fen: STARTING_FEN,
  })
}

beforeEach(() => {
  // A search that is still running when the test looks.
  useEngineStore.setState({
    enabled: true,
    playMove: vi.fn(() => new Promise<null>(() => {})),
    stop: vi.fn(),
  })
})

afterEach(() => {
  cleanup()
  useSparStore.getState().close()
  useAppStore.getState().clearLoadedLine()
})

it('clears an earlier stall when the engine starts searching that position again', () => {
  startGame()
  renderHook(() => useSparringController())
  // The engine stalled on 1.e4 earlier; the move was taken back.
  useSparStore.getState().setStalled(AFTER_E4)

  // The same move played again: Stockfish is searching, not stuck.
  act(() => {
    useAppStore.getState().pushPosition(AFTER_E4, 'e4', 'e2e4')
  })
  expect(useAppStore.getState().currentFen).toBe(AFTER_E4)
  expect(useSparStore.getState().stalledFen).toBeNull()
})

it('clears the stall on take back', () => {
  startGame()
  act(() => {
    useAppStore.getState().pushPosition(AFTER_E4, 'e4', 'e2e4')
  })
  useSparStore.getState().setStalled(AFTER_E4)
  takeBackSparringMove()
  expect(useSparStore.getState().stalledFen).toBeNull()
})
