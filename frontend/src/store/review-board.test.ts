// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { STARTING_FEN, useAppStore } from '@/store/app-store'
import { boardDriven, useReviewBoard, useReviewBoardDemand } from '@/store/review-board'

const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -'

const base = {
  treeEpoch: 1,
  currentNodeId: 'root',
  drillSolving: false,
  trainerArrows: [] as unknown[],
  hintSquare: null as string | null,
}

describe('boardDriven', () => {
  it('counts a new position, a move, a question, arrows and a hint', () => {
    expect(boardDriven(base, { ...base, treeEpoch: 2 })).toBe(true)
    expect(boardDriven(base, { ...base, currentNodeId: 'n1' })).toBe(true)
    expect(boardDriven(base, { ...base, drillSolving: true })).toBe(true)
    expect(boardDriven(base, { ...base, trainerArrows: [{}] })).toBe(true)
    expect(boardDriven(base, { ...base, hintSquare: 'e4' })).toBe(true)
  })

  it('does not count clearing arrows, a hint or a finished question', () => {
    expect(boardDriven({ ...base, trainerArrows: [{}] }, { ...base, trainerArrows: [] })).toBe(
      false,
    )
    expect(boardDriven({ ...base, hintSquare: 'e4' }, base)).toBe(false)
    expect(boardDriven({ ...base, drillSolving: true }, base)).toBe(false)
    expect(boardDriven(base, { ...base })).toBe(false)
  })
})

describe('useReviewBoardDemand', () => {
  afterEach(() => {
    cleanup()
    useReviewBoard.getState().hide()
  })

  it('shows the board when a position is loaded while Review is showing', () => {
    renderHook(() => useReviewBoardDemand(true))
    expect(useReviewBoard.getState().open).toBe(false)
    act(() => useAppStore.getState().loadPosition(AFTER_E4, 'e2e4'))
    expect(useReviewBoard.getState().open).toBe(true)
  })

  it('stays out of the way on Explore', () => {
    renderHook(() => useReviewBoardDemand(false))
    act(() => useAppStore.getState().loadPosition(STARTING_FEN))
    expect(useReviewBoard.getState().open).toBe(false)
  })

  it('leaves a hidden board hidden when nothing touches it', () => {
    renderHook(() => useReviewBoardDemand(true))
    act(() => useAppStore.getState().setUsername('someone'))
    expect(useReviewBoard.getState().open).toBe(false)
  })
})
