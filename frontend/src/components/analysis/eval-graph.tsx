import { type CSSProperties, useMemo, useRef, useState } from 'react'

import { getAnnotationAppearance } from '@/components/ui/annotation-icon'
import {
  buildAreaPath,
  buildLinePath,
  EVAL_CLAMP_CP,
  formatWhiteEval,
  indexAtOffset,
  layoutEvalPoints,
  plyLabel,
  stepIndex,
  xForIndex,
} from '@/lib/analysis/eval-graph'
import { mainLineLeafId } from '@/lib/analysis/active-line'
import type { ReplayMoveAnnotation } from '@/lib/analysis/replay-annotations'
import { scoreToWhitePerspective } from '@/lib/stockfish/eval'
import type { EngineScore } from '@/lib/stockfish/uci'
import { useAppStore, type MoveNode } from '@/store/app-store'
import { useEngineStore } from '@/store/engine-store'

const WIDTH = 1000
const HEIGHT = 200
const MARKED: ReadonlySet<string> = new Set(['Blunder', 'Mistake', 'Brilliant'])

function whiteScore(
  fen: string,
  analysisByFen: ReturnType<typeof useEngineStore.getState>['analysisByFen'],
): EngineScore | null {
  const top = analysisByFen[fen]?.lines?.find((line) => line.multipv === 1)
  return top ? scoreToWhitePerspective(top.score, fen) : null
}

/**
 * The node behind each position of the plotted line, root first, or null when
 * the tree does not hold that line (the graph was handed some other history).
 * A position can repeat in a game, so stepping has to go by node: a jump by
 * FEN lands on the first time the position occurred.
 */
function lineNodeIds(
  nodes: Record<string, MoveNode>,
  leafId: string,
  fenHistory: string[],
): string[] | null {
  const ids: string[] = []
  const seen = new Set<string>()
  let cursor: MoveNode | undefined = nodes[leafId]
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    ids.push(cursor.id)
    cursor = cursor.parentId ? nodes[cursor.parentId] : undefined
  }
  ids.reverse()
  if (ids.length !== fenHistory.length) return null
  return ids.every((id, index) => nodes[id]?.fen === fenHistory[index]) ? ids : null
}

/**
 * Where the hover readout sits for a pointer `percent` across the graph: its
 * anchor slides from its own left edge at the start to its right edge at the
 * end, so it stays inside the graph whatever its width and always spans the
 * point under the pointer.
 */
function readoutPosition(percent: number): CSSProperties {
  const share = Math.max(0, Math.min(100, percent))
  return {
    left: `calc(4px + (100% - 8px) * ${share / 100})`,
    transform: `translateX(-${share}%)`,
  }
}

function cpOf(score: EngineScore | null) {
  if (!score) return null
  return score.type === 'mate' ? Math.sign(score.value || 1) * EVAL_CLAMP_CP : score.value
}

/**
 * The shape of the game: White's advantage over time, with the moves that
 * changed it marked. Clicking anywhere jumps the board to that position, which
 * makes it the fastest way to get to the moment a game turned; from the
 * keyboard it is one slider, stepped with the arrow keys.
 */
export function EvalGraph({
  annotations,
  fenHistory,
}: {
  annotations: ReplayMoveAnnotation[]
  fenHistory: string[]
}) {
  const currentFen = useAppStore((state) => state.currentFen)
  const currentNodeId = useAppStore((state) => state.currentNodeId)
  const nodes = useAppStore((state) => state.nodes)
  const leafId = useAppStore((state) => mainLineLeafId(state.nodes, state.currentNodeId))
  const version = useEngineStore((state) => state.analysisVersion)
  const surface = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)

  const { linePath, areaPath, markers, judged, scores, sanByIndex } = useMemo(() => {
    const analysisByFen = useEngineStore.getState().analysisByFen
    const whiteScores = fenHistory.map((fen) => whiteScore(fen, analysisByFen))
    const laid = layoutEvalPoints({
      evaluations: whiteScores.map(cpOf),
      width: WIDTH,
      height: HEIGHT,
    })

    // A move's mark belongs on the position it produced, which is the ply
    // after the parent: index `ply` in the FEN history. Points are looked up
    // through a map; a `find` per marked move scanned the whole game each time.
    const pointByIndex = new Map(laid.map((point) => [point.index, point]))
    const marks: { annotation: ReplayMoveAnnotation; point: (typeof laid)[number] }[] = []
    const sans = new Map<number, string>()
    for (const annotation of annotations) {
      sans.set(annotation.ply, annotation.san)
      if (annotation.label == null || !MARKED.has(annotation.label)) continue
      const point = pointByIndex.get(annotation.ply)
      if (point) marks.push({ annotation, point })
    }

    return {
      linePath: buildLinePath(laid),
      areaPath: buildAreaPath(laid, HEIGHT),
      markers: marks,
      judged: whiteScores.filter((value) => value != null).length,
      scores: whiteScores,
      sanByIndex: sans,
    }
    // analysisVersion is the reactivity gate for the imperatively-read store.
  }, [annotations, fenHistory, version])

  const nodeIds = useMemo(() => lineNodeIds(nodes, leafId, fenHistory), [nodes, leafId, fenHistory])

  if (fenHistory.length < 2) return null

  const count = fenHistory.length
  const currentIndex = nodeIds ? nodeIds.indexOf(currentNodeId) : fenHistory.indexOf(currentFen)
  const cursorX = currentIndex >= 0 ? xForIndex(currentIndex, count, WIDTH) : null
  const describe = (index: number) =>
    `${plyLabel(fenHistory[index], sanByIndex.get(index), index)}, ${formatWhiteEval(scores[index] ?? null)}`
  const percentX = (index: number) => (xForIndex(index, count, WIDTH) / WIDTH) * 100

  function jumpTo(index: number) {
    const nodeId = nodeIds?.[index]
    if (nodeId) {
      useAppStore.getState().jumpToNode(nodeId)
      return
    }
    const fen = fenHistory[index]
    // The graph plots the loaded game, so a jump lands on that game's node.
    if (fen) useAppStore.getState().jumpToFen(fen)
  }

  function indexAt(clientX: number) {
    const box = surface.current?.getBoundingClientRect()
    return box ? indexAtOffset(clientX - box.left, box.width, count) : 0
  }

  return (
    <div className="eval-graph">
      <svg
        aria-hidden="true"
        className="eval-graph__svg"
        preserveAspectRatio="none"
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      >
        {/* Black's half of the board, so the fill reads as "who was winning". */}
        <rect className="eval-graph__ground" height={HEIGHT} width={WIDTH} x={0} y={0} />
        {linePath ? (
          <>
            <path className="eval-graph__area" d={areaPath} />
            <path className="eval-graph__line" d={linePath} vectorEffect="non-scaling-stroke" />
          </>
        ) : null}
        <line
          className="eval-graph__midline"
          vectorEffect="non-scaling-stroke"
          x1={0}
          x2={WIDTH}
          y1={HEIGHT / 2}
          y2={HEIGHT / 2}
        />
        {cursorX != null ? (
          <line
            className="eval-graph__cursor"
            vectorEffect="non-scaling-stroke"
            x1={cursorX}
            x2={cursorX}
            y1={0}
            y2={HEIGHT}
          />
        ) : null}
      </svg>

      {/* Markers are HTML over the stretched SVG: inside it, preserveAspectRatio
          "none" squashed circles into ovals, and the clamp cut them in half. */}
      {markers.map(({ annotation, point }) => (
        <span
          aria-hidden="true"
          className="eval-graph__marker"
          key={annotation.ply}
          style={{
            // Clamped like `top`, so the last ply's mark is not cut in half.
            left: `clamp(6px, ${(point.x / WIDTH) * 100}%, calc(100% - 6px))`,
            top: `clamp(6px, ${(point.y / HEIGHT) * 100}%, calc(100% - 6px))`,
            background: getAnnotationAppearance(annotation.label!)?.tone ?? 'currentColor',
          }}
        />
      ))}

      {hover != null ? (
        <span
          aria-hidden="true"
          className="eval-graph__readout"
          style={readoutPosition(percentX(hover))}
        >
          {describe(hover)}
        </span>
      ) : null}

      {/* One focusable control for the whole game: a button per ply put a
          long game's 190-odd tab stops between the reader and the review. */}
      <div
        aria-label={`Evaluation across the game, ${judged.toLocaleString()} of ${count.toLocaleString()} positions analyzed`}
        aria-valuemax={count - 1}
        aria-valuemin={0}
        aria-valuenow={Math.max(0, currentIndex)}
        aria-valuetext={currentIndex >= 0 ? describe(currentIndex) : 'Board is off this game'}
        className="eval-graph__slider"
        onClick={(event) => jumpTo(indexAt(event.clientX))}
        onKeyDown={(event) => {
          const next = stepIndex(event.key, Math.max(0, currentIndex), count)
          if (next == null) return
          // The board's own arrow keys listen on the document: without this
          // one press would step the slider and the board both.
          event.preventDefault()
          event.stopPropagation()
          jumpTo(next)
        }}
        onPointerLeave={() => setHover(null)}
        onPointerMove={(event) => {
          if (event.pointerType === 'mouse') setHover(indexAt(event.clientX))
        }}
        ref={surface}
        role="slider"
        tabIndex={0}
      />
    </div>
  )
}
