// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { useAppStore } from '@/store/app-store'
import { useEngineStore } from '@/store/engine-store'

import { EvalGraph } from './eval-graph'

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
const AFTER_E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'
const HISTORY = [START, AFTER_E4, AFTER_E5]

const annotations = [
  { ply: 1, san: 'e4', uci: 'e2e4', fen: AFTER_E4, bestMove: 'e2e4', cpLoss: 0, label: 'Best' },
  { ply: 2, san: 'e5', uci: 'e7e5', fen: AFTER_E5, bestMove: 'e7e5', cpLoss: 0, label: 'Best' },
] as never

function line(cp: number) {
  return {
    bestMove: 'e2e4',
    lines: [
      {
        depth: 22,
        seldepth: null,
        multipv: 1,
        score: { type: 'cp' as const, value: cp },
        nodes: null,
        nps: null,
        time: null,
        pv: ['e2e4'],
      },
    ],
  }
}

afterEach(() => cleanup())

it('is one slider for the whole game, stepped with the arrow keys', () => {
  const jumpToFen = vi.fn()
  useAppStore.setState({ currentFen: AFTER_E4, jumpToFen })
  useEngineStore.setState({
    analysisByFen: { [START]: line(20), [AFTER_E4]: line(-34), [AFTER_E5]: line(30) } as never,
    analysisVersion: 1,
  })
  render(<EvalGraph annotations={annotations} fenHistory={HISTORY} />)

  // No button per ply: a long game would be a couple of hundred tab stops.
  expect(screen.queryAllByRole('button')).toHaveLength(0)
  const slider = screen.getByRole('slider')
  expect(slider.getAttribute('aria-valuenow')).toBe('1')
  expect(slider.getAttribute('aria-valuemax')).toBe('2')
  // AFTER_E4 has Black to move, so its -34 is +0.34 for White.
  expect(slider.getAttribute('aria-valuetext')).toBe('1. e4, +0.3')

  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  expect(jumpToFen).toHaveBeenLastCalledWith(AFTER_E5)
  fireEvent.keyDown(slider, { key: 'Home' })
  expect(jumpToFen).toHaveBeenLastCalledWith(START)
  fireEvent.keyDown(slider, { key: 'Tab' })
  expect(jumpToFen).toHaveBeenCalledTimes(2)
})
