import { describe, expect, it } from 'vite-plus/test'

import {
  buildAreaPath,
  buildLinePath,
  clampCp,
  EVAL_CLAMP_CP,
  formatWhiteEval,
  indexAtOffset,
  layoutEvalPoints,
  plyLabel,
  stepIndex,
  xForIndex,
} from './eval-graph'

describe('clampCp', () => {
  it('leaves ordinary evaluations alone', () => {
    expect(clampCp(120)).toBe(120)
  })

  it('caps a winning position at the limit in both directions', () => {
    expect(clampCp(5000)).toBe(EVAL_CLAMP_CP)
    expect(clampCp(-5000)).toBe(-EVAL_CLAMP_CP)
  })

  it('treats a non-number as equal', () => {
    expect(clampCp(Number.NaN)).toBe(0)
  })
})

describe('layoutEvalPoints', () => {
  const box = { width: 100, height: 50 }

  it('puts a dead-equal position on the midline', () => {
    const [point] = layoutEvalPoints({ evaluations: [0], ...box })
    expect(point.y).toBe(25)
  })

  it('puts White winning at the top and Black winning at the bottom', () => {
    const points = layoutEvalPoints({ evaluations: [EVAL_CLAMP_CP, -EVAL_CLAMP_CP], ...box })
    expect(points[0].y).toBe(0)
    expect(points[1].y).toBe(50)
  })

  it('spreads positions evenly across the width', () => {
    const points = layoutEvalPoints({ evaluations: [0, 0, 0], ...box })
    expect(points.map((p) => p.x)).toEqual([0, 50, 100])
  })

  it('skips positions with no evaluation instead of inventing one', () => {
    const points = layoutEvalPoints({ evaluations: [0, null, 100], ...box })
    expect(points.map((p) => p.index)).toEqual([0, 2])
  })

  it('keeps the x of later points anchored to their real ply', () => {
    const points = layoutEvalPoints({ evaluations: [0, null, 100], ...box })
    expect(points[1].x).toBe(100)
  })

  it('does not divide by zero on a single position', () => {
    expect(layoutEvalPoints({ evaluations: [50], ...box })[0].x).toBe(0)
  })

  it('returns nothing when nothing is analyzed', () => {
    expect(layoutEvalPoints({ evaluations: [null, null], ...box })).toEqual([])
  })
})

describe('buildLinePath', () => {
  it('moves to the first point and lines to the rest', () => {
    const points = layoutEvalPoints({ evaluations: [0, 0], width: 10, height: 10 })
    expect(buildLinePath(points)).toBe('M0.00 5.00 L10.00 5.00')
  })

  it('is empty with no points', () => {
    expect(buildLinePath([])).toBe('')
  })
})

describe('buildAreaPath', () => {
  it('closes the shape against the given edge', () => {
    const points = layoutEvalPoints({ evaluations: [0, 0], width: 10, height: 10 })
    const path = buildAreaPath(points, 10)
    expect(path.startsWith('M0.00 10')).toBe(true)
    expect(path.endsWith('Z')).toBe(true)
  })

  it('is empty with no points', () => {
    expect(buildAreaPath([], 10)).toBe('')
  })
})

describe('xForIndex', () => {
  it('maps the last position to the far edge', () => {
    expect(xForIndex(4, 5, 100)).toBe(100)
  })

  it('clamps an out-of-range index rather than overflowing', () => {
    expect(xForIndex(99, 5, 100)).toBe(100)
    expect(xForIndex(-3, 5, 100)).toBe(0)
  })
})

describe('the graph as a slider', () => {
  it('names a move the way a scoresheet does, from the side that moved', () => {
    const afterE4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
    const afterE5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'
    expect(plyLabel(afterE4, 'e4', 1)).toBe('1. e4')
    expect(plyLabel(afterE5, 'e5', 2)).toBe('1... e5')
    expect(plyLabel(afterE5, null, 0)).toBe('Start')
    // Without the move counters, the number comes from the ply.
    expect(plyLabel('8/8/8/8/8/8/8/K6k b - -', 'Qg7', 69)).toBe('35. Qg7')
    expect(plyLabel('8/8/8/8/8/8/8/K6k w - -', 'hxg6', 70)).toBe('35... hxg6')
  })

  it("formats White's evaluation in pawns, with mates as M", () => {
    expect(formatWhiteEval({ type: 'cp', value: -180 })).toBe('-1.8')
    expect(formatWhiteEval({ type: 'cp', value: 34 })).toBe('+0.3')
    expect(formatWhiteEval({ type: 'cp', value: 0 })).toBe('0.0')
    // Too small to print is level, not "+0.0" or "-0.0".
    expect(formatWhiteEval({ type: 'cp', value: 3 })).toBe('0.0')
    expect(formatWhiteEval({ type: 'cp', value: -4 })).toBe('0.0')
    expect(formatWhiteEval({ type: 'cp', value: 5 })).toBe('+0.1')
    expect(formatWhiteEval({ type: 'cp', value: -250 })).toBe('-2.5')
    expect(formatWhiteEval({ type: 'mate', value: -3 })).toBe('-M3')
    expect(formatWhiteEval(null)).toBe('not analyzed')
  })

  it('finds the position under the pointer', () => {
    expect(indexAtOffset(0, 400, 101)).toBe(0)
    expect(indexAtOffset(200, 400, 101)).toBe(50)
    expect(indexAtOffset(999, 400, 101)).toBe(100)
    expect(indexAtOffset(-5, 400, 101)).toBe(0)
  })

  it('steps with the arrow keys and stops at either end', () => {
    expect(stepIndex('ArrowRight', 4, 10)).toBe(5)
    expect(stepIndex('ArrowLeft', 4, 10)).toBe(3)
    expect(stepIndex('ArrowLeft', 0, 10)).toBe(0)
    expect(stepIndex('ArrowRight', 9, 10)).toBe(9)
    expect(stepIndex('PageUp', 4, 10)).toBe(9)
    expect(stepIndex('Home', 4, 10)).toBe(0)
    expect(stepIndex('End', 4, 10)).toBe(9)
    expect(stepIndex('a', 4, 10)).toBeNull()
  })
})
