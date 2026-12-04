// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { MoveTreePanel } from './move-tree-panel'

const tree = vi.hoisted(() => ({
  error: null as Error | null,
  isRefreshing: true,
  isPlaceholderData: false,
  hasData: true,
}))

afterEach(() => {
  cleanup()
  Object.assign(tree, { error: null, isRefreshing: true, isPlaceholderData: false, hasData: true })
})

vi.mock('@/hooks/use-opening-tree', () => ({
  useOpeningTree: () => ({
    data: !tree.hasData
      ? null
      : {
          black_wins: 0,
          draws: 0,
          fen: 'start',
          moves: [
            {
              black_wins: 0,
              draws: 0,
              game_count: 3,
              resulting_fen: 'after-e4',
              san: 'e4',
              uci: 'e2e4',
              white_wins: 3,
            },
          ],
          total_games: 3,
          white_wins: 3,
        },
    error: tree.error,
    isLoading: false,
    isRefreshing: tree.isRefreshing,
    isPlaceholderData: tree.isPlaceholderData,
  }),
}))

vi.mock('@/store/app-store', () => ({
  useAppStore: vi.fn((selector: (state: unknown) => unknown) =>
    selector({
      colorFilter: 'both',
      currentFen: 'start',
      pushPosition: vi.fn(),
      timeClassFilter: null,
    }),
  ),
}))

describe('MoveTreePanel', () => {
  it('keeps tree rows mounted while a position refresh is in flight', () => {
    render(<MoveTreePanel />)

    expect(screen.getByText('Updating')).toBeTruthy()
    expect(screen.getByText('e4')).toBeTruthy()
    expect(screen.queryByText('End of Theory')).toBeNull()
  })

  it('keeps the list when a background refresh of it fails', () => {
    Object.assign(tree, { error: new Error('Network Error'), isRefreshing: false })
    render(<MoveTreePanel />)

    expect(screen.getByText('e4')).toBeTruthy()
    expect(screen.getByText('Could not refresh')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the error when there is no list of its own to keep', () => {
    Object.assign(tree, { error: new Error('Network Error'), isRefreshing: false, hasData: false })
    render(<MoveTreePanel />)
    expect(screen.getByRole('alert').textContent).toContain('Could not load')

    cleanup()
    // The previous position's moves held over are not this position's list.
    Object.assign(tree, { hasData: true, isPlaceholderData: true })
    render(<MoveTreePanel />)
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.queryByText('e4')).toBeNull()
  })
})
