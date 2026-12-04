import { useLayoutEffect } from 'react'
import { create } from 'zustand'

import { useAppStore } from '@/store/app-store'

/**
 * Whether the board stands above the Review tab on a phone.
 *
 * Stacked on a narrow screen the board came first, so Review opened on a
 * 630px board and the day's training started about 830px down. Most Review
 * pages (Today, progress, reference, every launch card) never read the board,
 * so on a phone it stays folded away until something drives it: a trainer
 * loading its first position, a row that loads a position, arrows or a hint
 * put on it. The CSS applies this only in the stacked layout, so the desktop
 * and the Explore tab never see it.
 */
type ReviewBoardState = {
  open: boolean
  show: () => void
  hide: () => void
  toggle: () => void
}

export const useReviewBoard = create<ReviewBoardState>((set) => ({
  open: false,
  show: () => set((state) => (state.open ? state : { open: true })),
  hide: () => set((state) => (state.open ? { open: false } : state)),
  toggle: () => set((state) => ({ open: !state.open })),
}))

type BoardSignals = {
  treeEpoch: number
  treeWasCleared: boolean
  currentNodeId: string
  drillSolving: boolean
  trainerArrows: readonly unknown[]
  trainerHighlights: readonly unknown[]
  hintSquare: string | null
}

/**
 * True when the board's own state changed in a way only something that
 * needs the board does: a new line or position (a trainer starting, a row
 * loading its position), a move played on it, a question being asked, or
 * marks or a hint placed for the reader. Clearing the tree or its marks
 * leaves the board's visibility as it is.
 */
export function boardDriven(prev: BoardSignals, next: BoardSignals): boolean {
  if (next.treeEpoch !== prev.treeEpoch) return !next.treeWasCleared
  if (next.currentNodeId !== prev.currentNodeId) return true
  if (next.drillSolving && !prev.drillSolving) return true
  if (next.trainerArrows.length > 0 && next.trainerArrows !== prev.trainerArrows) return true
  if (next.trainerHighlights.length > 0 && next.trainerHighlights !== prev.trainerHighlights)
    return true
  if (next.hintSquare != null && next.hintSquare !== prev.hintSquare) return true
  return false
}

/** While `active` (the Review tab is showing), bring the board back when anything drives it. */
export function useReviewBoardDemand(active: boolean) {
  // Subscribe before a newly mounted trainer loads its first position.
  useLayoutEffect(() => {
    if (!active) return
    const unsubscribe = useAppStore.subscribe((next, prev) => {
      if (boardDriven(prev, next)) useReviewBoard.getState().show()
    })
    return () => {
      unsubscribe()
      useReviewBoard.getState().hide()
    }
  }, [active])
}
