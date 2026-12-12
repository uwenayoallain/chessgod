// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { api } from '@/lib/api'
import { useAppStore } from '@/store/app-store'

import { useOpeningTree } from './use-opening-tree'
import { theoryQuery, useTheory, useTheoryDeviations } from './use-theory'

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -'

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function paramsOf(spy: { mock: { calls: unknown[][] } }, path: string) {
  return spy.mock.calls
    .filter(([url]) => url === path)
    .map(([, config]) => (config as { params: Record<string, unknown> }).params)
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useAppStore.setState({ username: null })
})

// The library holds every imported account. Asked without a player, these
// three answered with everyone's games: "Your games from here: 25,306" for a
// player with 4,411.
it("asks for the active player's games, and again when the player changes", async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({ data: { moves: [], user_moves: [] } })
  useAppStore.setState({ username: 'saint_uwe' })

  const view = renderHook(
    () => {
      useOpeningTree(START, 'both', 'rapid_blitz')
      useTheory(START)
      useTheoryDeviations('white')
    },
    { wrapper },
  )
  await waitFor(() => expect(get).toHaveBeenCalledTimes(3))
  expect(paramsOf(get, '/api/tree/position')).toEqual([
    { fen: START, color: 'both', time_class: 'rapid_blitz', username: 'saint_uwe' },
  ])
  expect(paramsOf(get, '/api/theory/compare')).toEqual([{ fen: START, username: 'saint_uwe' }])
  expect(paramsOf(get, '/api/theory/deviations')).toEqual([
    { color: 'white', min_games: 2, username: 'saint_uwe' },
  ])

  // Another player's answer is another cache entry, never the first one's.
  useAppStore.setState({ username: 'hikaru' })
  view.rerender()
  await waitFor(() => expect(get).toHaveBeenCalledTimes(6))
  expect(paramsOf(get, '/api/tree/position')[1]).toMatchObject({ username: 'hikaru' })
  expect(paramsOf(get, '/api/theory/compare')[1]).toMatchObject({ username: 'hikaru' })
  expect(paramsOf(get, '/api/theory/deviations')[1]).toMatchObject({ username: 'hikaru' })
})

it('shares one theory entry per position and player with the callers outside React', () => {
  useAppStore.setState({ username: 'saint_uwe' })
  // The sparring opponent and the board markers call it with the position only.
  expect(theoryQuery(START).queryKey).toEqual(['theory', START, 'saint_uwe'])
  expect(theoryQuery(START, 'hikaru').queryKey).toEqual(['theory', START, 'hikaru'])
})
