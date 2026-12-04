// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Chess } from 'chess.js'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { buildFullGameLine } from '@/lib/analysis/active-line'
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

it('steps through a repeated position by move, not by the first time it occurred', () => {
  // 1.e4 e5 2.Nf3 Nc6 3.Ng1 Nb8 4.Nf3 Nc6 5.Ng1 Nb8 6.Nf3 Nc6: the position
  // after 3...Nb8 is the one after 1...e5, and 2...Nc6 recurs twice.
  const chess = new Chess()
  const moves = ['e4', 'e5', 'Nf3', 'Nc6', 'Ng1', 'Nb8', 'Nf3', 'Nc6', 'Ng1', 'Nb8', 'Nf3', 'Nc6']
  const original = useAppStore.getState()
  useAppStore.setState({ jumpToFen: original.jumpToFen })
  useAppStore.getState().loadReplay(
    moves.map((san, index) => {
      const played = chess.move(san)
      return { ply: index + 1, san, uci: played.lan, fen: chess.fen() }
    }),
  )
  const { mainLine, nodes } = useAppStore.getState()
  act(() => useAppStore.getState().jumpToNode(mainLine[4]))
  const { fenHistory } = buildFullGameLine(nodes, mainLine[4])
  expect(fenHistory).toHaveLength(13)
  useEngineStore.setState({ analysisByFen: {}, analysisVersion: 2 })
  render(<EvalGraph annotations={[]} fenHistory={fenHistory} />)

  const slider = screen.getByRole('slider')
  expect(slider.getAttribute('aria-valuenow')).toBe('5')
  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  expect(useAppStore.getState().currentNodeId).toBe(mainLine[5])
  expect(slider.getAttribute('aria-valuenow')).toBe('6')
  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  expect(useAppStore.getState().currentNodeId).toBe(mainLine[6])
  fireEvent.keyDown(slider, { key: 'End' })
  expect(useAppStore.getState().currentNodeId).toBe(mainLine[11])
  expect(slider.getAttribute('aria-valuenow')).toBe('12')
  fireEvent.keyDown(slider, { key: 'Home' })
  expect(useAppStore.getState().currentNodeId).toBe('root')
  useAppStore.getState().clearLoadedLine()
})

it('keeps the board from also stepping on the same key press', () => {
  const onDocument = vi.fn()
  document.addEventListener('keydown', onDocument)
  try {
    useAppStore.setState({ currentFen: AFTER_E4, jumpToFen: vi.fn() })
    render(<EvalGraph annotations={annotations} fenHistory={HISTORY} />)
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' })
    expect(onDocument).not.toHaveBeenCalled()
  } finally {
    document.removeEventListener('keydown', onDocument)
  }
})

it("keeps the last ply's mark and the hover readout inside the graph", () => {
  useAppStore.setState({ currentFen: AFTER_E4, jumpToFen: vi.fn() })
  useEngineStore.setState({
    analysisByFen: { [START]: line(20), [AFTER_E4]: line(-34), [AFTER_E5]: line(30) } as never,
    analysisVersion: 3,
  })
  const marked = [
    (annotations as unknown as object[])[0],
    { ...(annotations as unknown as object[])[1], label: 'Blunder', cpLoss: 400 },
  ] as never
  const { container } = render(<EvalGraph annotations={marked} fenHistory={HISTORY} />)
  // jsdom drops a `clamp()` it cannot parse, so the mark's own clamp is not
  // readable here; it is the same expression as its `top`.
  expect(container.querySelector('.eval-graph__marker')).not.toBeNull()

  const slider = screen.getByRole('slider')
  slider.getBoundingClientRect = () => ({ left: 0, width: 300 }) as DOMRect
  fireEvent.pointerMove(slider, { clientX: 300, pointerType: 'mouse' })
  const readout = container.querySelector<HTMLElement>('.eval-graph__readout')!
  // At the right edge it hangs left of its anchor, flush with the edge.
  expect(readout.style.transform).toBe('translateX(-100%)')
  expect(readout.style.left).toContain('(100% - 8px)')
  fireEvent.pointerMove(slider, { clientX: 0, pointerType: 'mouse' })
  expect(readout.style.transform).toBe('translateX(-0%)')
})
