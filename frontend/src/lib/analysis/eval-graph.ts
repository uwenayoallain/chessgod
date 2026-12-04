/**
 * Geometry for the evaluation graph: the shape of a game at a glance.
 *
 * Everything here is pure so the curve can be tested without a renderer. The
 * component supplies the evaluations; this decides where they sit.
 */

/** Beyond six pawns the exact number stops mattering — it is simply winning. */
export const EVAL_CLAMP_CP = 600

export type GraphPoint = {
  /** Index into the position list: 0 is the starting position. */
  index: number
  x: number
  y: number
  /** Clamped centipawns, White's perspective. */
  cp: number
}

export function clampCp(cp: number, limit: number = EVAL_CLAMP_CP): number {
  if (!Number.isFinite(cp)) return 0
  return Math.max(-limit, Math.min(limit, cp))
}

/**
 * Places each known evaluation in the box. Positions with no evaluation are
 * skipped rather than guessed at, so a partly analysed game draws only the
 * part that is real.
 */
export function layoutEvalPoints({
  evaluations,
  width,
  height,
  limit = EVAL_CLAMP_CP,
}: {
  evaluations: Array<number | null>
  width: number
  height: number
  limit?: number
}): GraphPoint[] {
  const span = Math.max(1, evaluations.length - 1)
  const midline = height / 2
  const points: GraphPoint[] = []

  evaluations.forEach((value, index) => {
    if (value == null) return
    const cp = clampCp(value, limit)
    points.push({
      index,
      cp,
      x: (index / span) * width,
      // Positive is good for White, and White belongs at the top.
      y: midline - (cp / limit) * midline,
    })
  })

  return points
}

export function buildLinePath(points: GraphPoint[]): string {
  if (!points.length) return ''
  return points
    .map((point, i) => `${i === 0 ? 'M' : 'L'}${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
    .join(' ')
}

/**
 * The line closed against one edge, so the filled region reads as "how much of
 * the game each side was winning".
 */
export function buildAreaPath(points: GraphPoint[], edgeY: number): string {
  if (!points.length) return ''
  const first = points[0]
  const last = points[points.length - 1]
  return [
    `M${first.x.toFixed(2)} ${edgeY}`,
    buildLinePath(points).slice(1),
    `L${last.x.toFixed(2)} ${edgeY}`,
    'Z',
  ].join(' ')
}

/** Where a given position sits horizontally, for the "you are here" marker. */
export function xForIndex(index: number, count: number, width: number): number {
  const span = Math.max(1, count - 1)
  return (Math.max(0, Math.min(index, span)) / span) * width
}

/**
 * The move that produced a position, as a scoresheet writes it: "12. Qxd4"
 * after White's move, "12... Qxd4" after Black's. Read off the FEN rather than
 * the ply, because a line played out from a position can start with Black.
 */
export function plyLabel(fen: string, san: string | null | undefined, index: number): string {
  if (!san) return 'Start'
  const [, toMove, , , , fullmove] = fen.split(' ')
  // Positions kept without the move counters number from the ply instead.
  const counted = Number(fullmove)
  if (!counted) {
    const number = Math.max(1, Math.ceil(index / 2))
    return toMove === 'w' ? `${number}... ${san}` : `${number}. ${san}`
  }
  return toMove === 'w' ? `${Math.max(1, counted - 1)}... ${san}` : `${counted}. ${san}`
}

/** White's evaluation in pawns, "+0.3", "-1.8", "+M3", or null when unknown. */
export function formatWhiteEval(score: { type: 'cp' | 'mate'; value: number } | null): string {
  if (!score) return 'not analyzed'
  if (score.type === 'mate') return `${score.value < 0 ? '-' : '+'}M${Math.abs(score.value)}`
  // Signed by what is printed: +0.03 rounds to "0.0", never "+0.0" or "-0.0".
  const tenths = Math.round(Math.abs(score.value) / 10)
  if (tenths === 0) return '0.0'
  return `${score.value > 0 ? '+' : '-'}${(tenths / 10).toFixed(1)}`
}

/** The position under a pointer `offset` pixels into a graph `width` wide. */
export function indexAtOffset(offset: number, width: number, count: number): number {
  if (count <= 1 || width <= 0) return 0
  const share = Math.max(0, Math.min(1, offset / width))
  return Math.round(share * (count - 1))
}

/**
 * Where a key moves the graph's cursor, or null for a key it ignores: arrows
 * step one ply, Page Up/Down ten, Home/End to either end.
 */
export function stepIndex(key: string, current: number, count: number): number | null {
  const last = Math.max(0, count - 1)
  const clamp = (value: number) => Math.max(0, Math.min(last, value))
  switch (key) {
    case 'ArrowRight':
    case 'ArrowUp':
      return clamp(current + 1)
    case 'ArrowLeft':
    case 'ArrowDown':
      return clamp(current - 1)
    case 'PageUp':
      return clamp(current + 10)
    case 'PageDown':
      return clamp(current - 10)
    case 'Home':
      return 0
    case 'End':
      return last
    default:
      return null
  }
}
