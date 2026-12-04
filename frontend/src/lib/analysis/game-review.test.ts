import { describe, expect, it } from 'vite-plus/test'

import { Chess } from 'chess.js'

import {
  annotationAtFen,
  describeLabel,
  formatCost,
  moveAccuracy,
  REVIEW_LABELS,
  reviewCoverage,
  reviewSide,
  sideAccuracy,
  sideAccuracyReport,
  sideOfPly,
  winningChances,
} from './game-review'
import type { ReplayMoveAnnotation } from './replay-annotations'

function move(
  ply: number,
  label: ReplayMoveAnnotation['label'],
  cpLoss: number | null,
): ReplayMoveAnnotation {
  return { ply, san: `m${ply}`, uci: 'a1a2', fen: `fen-${ply}`, bestMove: 'a1a2', cpLoss, label }
}

describe('sideOfPly', () => {
  it('gives odd plies to White', () => {
    expect(sideOfPly(1)).toBe('white')
    expect(sideOfPly(2)).toBe('black')
    expect(sideOfPly(7)).toBe('white')
  })
})

describe('reviewSide', () => {
  const line = [
    move(1, 'Book', 0),
    move(2, 'Book', 0),
    move(3, 'Best', 0),
    move(4, 'Blunder', 400),
    move(5, 'Inaccuracy', 60),
    move(6, 'Mistake', 150),
  ]

  it('counts only the side asked for', () => {
    const white = reviewSide(line, 'white')
    expect(white.moves).toBe(3)
    expect(white.counts.Best).toBe(1)
    expect(white.counts.Blunder).toBe(0)

    const black = reviewSide(line, 'black')
    expect(black.moves).toBe(3)
    expect(black.counts.Blunder).toBe(1)
    expect(black.counts.Mistake).toBe(1)
  })

  it('averages centipawn loss over judged moves only', () => {
    const white = reviewSide(
      [move(1, 'Best', 0), move(3, 'Mistake', 100), move(5, null, null)],
      'white',
    )
    expect(white.judged).toBe(2)
    expect(white.moves).toBe(3)
    expect(white.averageLossCp).toBe(50)
  })

  it('has no average before anything is judged', () => {
    expect(reviewSide([move(1, null, null)], 'white').averageLossCp).toBeNull()
  })

  it('ranks the costly moves by what they cost', () => {
    const black = reviewSide(line, 'black')
    expect(black.costly.map((m) => m.ply)).toEqual([4, 6])
    expect(black.costly[0].cpLoss).toBe(400)
  })

  it('leaves book and best moves out of the costly list', () => {
    const white = reviewSide(line, 'white')
    // White played Book, Best and one Inaccuracy — only the inaccuracy is costly.
    expect(white.costly.map((m) => m.ply)).toEqual([5])
  })
})

describe('reviewCoverage', () => {
  it('reports how much of the line has been judged', () => {
    expect(reviewCoverage([move(1, 'Best', 0), move(2, null, null)])).toEqual({
      judged: 1,
      total: 2,
      complete: false,
    })
  })

  it('is complete when every move has an evaluation', () => {
    expect(reviewCoverage([move(1, 'Best', 0)]).complete).toBe(true)
  })

  it('is complete for an empty line rather than dividing by zero', () => {
    expect(reviewCoverage([])).toEqual({ judged: 0, total: 0, complete: true })
  })
})

describe('REVIEW_LABELS', () => {
  it('runs best to worst so the chips read in one direction', () => {
    expect(REVIEW_LABELS[0]).toBe('Brilliant')
    expect(REVIEW_LABELS.at(-1)).toBe('Blunder')
  })
})

describe('formatCost', () => {
  it('shows an ordinary loss as centipawns', () => {
    expect(formatCost(739)).toBe('\u2212739')
  })

  it('caps a runaway figure instead of printing nonsense', () => {
    // The engine can report enormous scores near mate; "-8163" means nothing.
    expect(formatCost(8163)).toBe('\u2212999+')
  })

  it('rounds rather than showing decimals', () => {
    expect(formatCost(12.6)).toBe('\u221213')
  })

  it('never shows a negative cost', () => {
    expect(formatCost(-5)).toBe('\u22120')
  })

  it('shows nothing when the move has not been judged', () => {
    expect(formatCost(null)).toBe('')
    expect(formatCost(Number.NaN)).toBe('')
  })
})

describe('accuracy and the current move', () => {
  it('turns kept winning chances into Lichess-style accuracy', () => {
    expect(moveAccuracy(50, 50)).toBe(100)
    expect(moveAccuracy(50, 60)).toBe(100)
    expect(Math.round(moveAccuracy(60, 50))).toBe(64)
    expect(winningChances(0)).toBe(50)
    expect(winningChances(1000)).toBeGreaterThan(95)
  })

  it("reads a side's accuracy from the evaluations either side of each move", () => {
    const parent = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
    const child = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
    const line = (cp: number) => ({
      bestMove: 'e2e4',
      lines: [{ multipv: 1, depth: 22, score: { type: 'cp', value: cp }, pv: ['e2e4'] }],
    })
    const annotations = [
      { ply: 1, san: 'e4', uci: 'e2e4', fen: child, bestMove: 'e2e4', cpLoss: 0, label: 'Best' },
    ] as never
    const analysisByFen = { [parent]: line(30), [child]: line(-30) } as never
    expect(sideAccuracy(annotations, [parent, child], analysisByFen, 'white')).toBe(100)
    expect(sideAccuracy(annotations, [parent, child], analysisByFen, 'black')).toBeNull()
    expect(annotationAtFen(annotations, child)?.san).toBe('e4')
    expect(annotationAtFen(annotations, parent)).toBeNull()
  })

  it("withholds a side's accuracy until most of its moves are graded", () => {
    const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
    const afterE4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
    const afterE5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'
    const afterNf3 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2'
    const line = (cp: number) => ({
      bestMove: 'e2e4',
      lines: [{ multipv: 1, depth: 22, score: { type: 'cp', value: cp }, pv: ['e2e4'] }],
    })
    const annotations = [
      { ply: 1, san: 'e4', uci: 'e2e4', fen: afterE4, bestMove: 'e2e4', cpLoss: 0, label: 'Best' },
      { ply: 2, san: 'e5', uci: 'e7e5', fen: afterE5, bestMove: 'e7e5', cpLoss: 0, label: 'Best' },
      // White's second move is not graded yet.
      { ply: 3, san: 'Nf3', uci: 'g1f3', fen: afterNf3, bestMove: null, cpLoss: null, label: null },
    ] as never
    const analysisByFen = {
      [start]: line(30),
      [afterE4]: line(-30),
      [afterE5]: line(30),
    } as never
    const history = [start, afterE4, afterE5, afterNf3]
    const white = sideAccuracyReport(annotations, history, analysisByFen, 'white')
    expect(white).toEqual({ accuracy: null, graded: 1, total: 2 })
    expect(sideAccuracy(annotations, history, analysisByFen, 'white')).toBeNull()
    const black = sideAccuracyReport(annotations, history, analysisByFen, 'black')
    expect(black).toEqual({ accuracy: 100, graded: 1, total: 1 })
  })

  it("shows the winner's accuracy in a short game that ends in mate", () => {
    // 1.e4 e5 2.Bc4 Nc6 3.Qh5 Nf6 4.Qxf7#: the mating move is never searched.
    const chess = new Chess()
    const history = [chess.fen()]
    const annotations: ReplayMoveAnnotation[] = []
    for (const san of ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#']) {
      const played = chess.move(san)
      history.push(chess.fen())
      annotations.push({
        ply: annotations.length + 1,
        san,
        uci: played.lan,
        fen: chess.fen(),
        bestMove: played.lan,
        // Nf6?? is the blunder; the mate itself costs nothing.
        cpLoss: san === 'Nf6' ? 1500 : 0,
        label: san === 'Nf6' ? 'Blunder' : 'Best',
      })
    }
    const searched = (cp: number) => ({
      bestMove: 'e2e4',
      lines: [{ multipv: 1, depth: 22, score: { type: 'cp', value: cp }, pv: ['e2e4'] }],
    })
    // Every position but the final, checkmated one has been searched.
    const analysisByFen = Object.fromEntries(
      history.slice(0, -1).map((fen, index) => [fen, searched(index === 6 ? 1500 : 30)]),
    ) as never

    expect(reviewCoverage(annotations).complete).toBe(true)
    const white = sideAccuracyReport(annotations, history, analysisByFen, 'white')
    expect(white).toEqual({ accuracy: 100, graded: 4, total: 4 })
    expect(sideAccuracy(annotations, history, analysisByFen, 'black')).not.toBeNull()
  })

  it('says what a label means in a sentence', () => {
    expect(describeLabel('Blunder')).toBe('is a blunder')
    expect(describeLabel('Best')).toBe('is the best move')
    expect(describeLabel(null)).toBe('is not judged yet')
  })
})
