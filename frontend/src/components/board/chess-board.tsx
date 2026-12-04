import { Cpu, X } from 'lucide-react'

import type { OpeningSelection } from '@/hooks/use-board-workspace'
import { memo, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { Chessboard, defaultPieces } from 'react-chessboard'

import { EngineBar } from '@/components/analysis/engine-bar'
import { Button } from '@/components/ui/button'
import { BEST_MOVE_ARROW_COLOR, THREAT_ARROW_COLOR } from '@/lib/analysis/board-guidance'
import { shouldShowBoardAnnotations } from '@/lib/board-annotations'
import type { WorkspaceGame } from '@/hooks/use-workspace-data'
import { useChessGame, type PendingPromotion, type PromotionPiece } from '@/hooks/use-chess-game'
import { useMoveMarkers } from '@/hooks/use-move-markers'
import { formatGameDate } from '@/lib/format-date'
import { useAppStore } from '@/store/app-store'
import { useEngineStore } from '@/store/engine-store'
import { useIsSparring, useSparStore } from '@/store/spar-store'

const PIECE_FILL = { w: '#ffffff', b: '#312e2b' } as const
const PIECE_COLOR = { w: 'White', b: 'Black' } as const
const PIECE_NAME = {
  P: 'pawn',
  N: 'knight',
  B: 'bishop',
  R: 'rook',
  Q: 'queen',
  K: 'king',
} as const

const COARSE_POINTER = '(pointer: coarse)'

function subscribeCoarse(onChange: () => void) {
  const query = window.matchMedia?.(COARSE_POINTER)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

/** True on a touch screen, where a finger covers the piece it drags. */
function useCoarsePointer() {
  return useSyncExternalStore(
    subscribeCoarse,
    () => window.matchMedia?.(COARSE_POINTER).matches ?? false,
    () => false,
  )
}

/**
 * Under a finger the dragged piece is lifted above the thumb and enlarged,
 * so the player can see it and the square it is going to; with a mouse it
 * stays where react-chessboard puts it.
 */
const TOUCH_DRAG_STYLE = { transform: 'translateY(-55%) scale(1.6)' } as const

function describePiece(key: string) {
  const color = PIECE_COLOR[key[0] as keyof typeof PIECE_COLOR]
  const piece = PIECE_NAME[key[1] as keyof typeof PIECE_NAME]
  return color && piece ? `${color} ${piece}` : key
}

/**
 * react-chessboard wraps every piece in its own `role="button"` draggable with
 * no accessible name, so a keyboard user meets thirty-two anonymous buttons.
 * A labelled `role="img"` inside gives that button a name from its content.
 */
const pieces = Object.fromEntries(
  Object.entries(defaultPieces).map(([key, Piece]) => [
    key,
    (props: { fill?: string; svgStyle?: React.CSSProperties }) => (
      // The wrapper must be an <svg>, not a <span>. dnd-kit measures a
      // draggable by its first child when that child is an HTMLElement, and
      // otherwise by the draggable itself — so an HTML wrapper made the
      // dragged piece size itself from the overlay instead of from its square
      // and it came out bigger than the board. An SVGElement leaves the
      // measurement alone while still carrying the accessible name.
      <svg
        aria-label={describePiece(key)}
        height="100%"
        role="img"
        viewBox="0 0 45 45"
        width="100%"
      >
        <Piece {...props} fill={PIECE_FILL[key[0] as 'w' | 'b']} />
      </svg>
    ),
  ]),
) as typeof defaultPieces

const PROMOTION_CHOICES: { piece: PromotionPiece; name: string }[] = [
  { piece: 'q', name: 'queen' },
  { piece: 'n', name: 'knight' },
  { piece: 'r', name: 'rook' },
  { piece: 'b', name: 'bishop' },
]

/**
 * What a pawn on the last rank becomes. Four pieces in a column that starts on
 * the promotion square and runs toward the middle of the board, the queen on
 * the square itself so the usual choice is where the pawn was dropped. A
 * dialog: focus starts on the queen and stays inside, and Escape or a press
 * anywhere else on the board takes the move back.
 */
export function PromotionChooser({
  pending,
  orientation,
  onChoose,
  onCancel,
}: {
  pending: PendingPromotion
  orientation: 'white' | 'black'
  onChoose: (piece: PromotionPiece) => void
  onCancel: () => void
}) {
  const options = useRef<HTMLDivElement>(null)

  useEffect(() => {
    options.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
  }, [pending])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onCancel()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onCancel])

  function moveFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    const step =
      event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey)
        ? 1
        : event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)
          ? -1
          : 0
    if (!step) return
    const buttons = [...(options.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
    if (!buttons.length) return
    // Focus stays in the chooser: behind it is a board that cannot be used
    // until the pawn has become something.
    event.preventDefault()
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    buttons[(at + step + buttons.length) % buttons.length]?.focus({ preventScroll: true })
  }

  const file = pending.to.charCodeAt(0) - 97
  const rank = Number(pending.to[1])
  const column = orientation === 'white' ? file : 7 - file
  // The promotion square is on the top edge when the promoting side sits at
  // the bottom, which is the usual case; otherwise the column runs upward.
  const onTopEdge = orientation === 'white' ? rank === 8 : rank === 1
  const color = pending.color === 'w' ? 'White' : 'Black'

  return (
    <section
      aria-label={`Promote the ${color.toLowerCase()} pawn on ${pending.to}`}
      aria-modal="true"
      className="promo-choice"
      role="dialog"
    >
      <button
        aria-label="Cancel promotion"
        className="promo-choice__backdrop"
        onClick={onCancel}
        tabIndex={-1}
        type="button"
      />
      <div
        className="promo-choice__options"
        data-edge={onTopEdge ? 'top' : 'bottom'}
        onKeyDown={moveFocus}
        ref={options}
        style={{ left: `${column * 12.5}%` }}
      >
        {PROMOTION_CHOICES.map(({ piece, name }) => {
          const Piece = pieces[`${pending.color}${piece.toUpperCase()}`]
          return (
            <button
              aria-label={`Promote to ${name}`}
              className="promo-choice__piece"
              key={piece}
              onClick={() => onChoose(piece)}
              type="button"
            >
              {Piece ? <Piece /> : name}
            </button>
          )
        })}
      </div>
    </section>
  )
}

/**
 * Memoised: the workspace root still re-renders with the position, and the
 * board subscribes to what it draws itself.
 */
export const ChessBoard = memo(function ChessBoard({
  activeGame,
  selectedOpening,
  onClearContext,
  username,
}: {
  activeGame?: WorkspaceGame | null
  selectedOpening?: OpeningSelection | null
  onClearContext?: () => void
  username?: string | null
}) {
  const boardOrientation = useAppStore((state) => state.boardOrientation)
  const {
    position,
    squareStyles,
    onPieceDrag,
    onPieceDrop,
    onSquareClick,
    pendingPromotion,
    choosePromotion,
    cancelPromotion,
  } = useChessGame()
  // Three fields, not the whole engine: the board redrew on every line.
  const enabled = useEngineStore((state) => state.enabled)
  const toggle = useEngineStore((state) => state.toggle)
  const isLoadingNnue = useEngineStore((state) => state.isLoadingNnue)
  const engineDepth = useEngineStore((state) => state.engineDepth)
  const setEngineDepth = useEngineStore((state) => state.setEngineDepth)

  const isSolvingDrill = useAppStore((state) => state.drillSolving)
  const sparring = useIsSparring()
  const sparReview = useSparStore((state) => state.reviewing)
  const treeEpoch = useAppStore((state) => state.treeEpoch)
  const showAnnotations = shouldShowBoardAnnotations({
    hasActiveGame: Boolean(activeGame),
    hasSelectedOpening: Boolean(selectedOpening),
    hasSparringReview: sparReview !== null && sparReview.epoch === treeEpoch,
    // A sparring game is a question being answered move by move, like a drill.
    isSolvingDrill: isSolvingDrill || sparring,
  })
  const { squareRenderer, customArrows } = useMoveMarkers(showAnnotations, squareStyles)

  const gameMetadata = useMemo(() => {
    if (!activeGame) return null

    const formatDate = formatGameDate

    const getResultForPlayer = (playerColor: string) => {
      if (activeGame.result === '1/2-1/2') return 'draw'
      if (activeGame.result === '1-0') {
        return playerColor === 'white' ? 'win' : 'loss'
      }
      if (activeGame.result === '0-1') {
        return playerColor === 'black' ? 'win' : 'loss'
      }
      return null
    }

    const topPlayerColor = boardOrientation === 'white' ? 'black' : 'white'
    const bottomPlayerColor = boardOrientation === 'white' ? 'white' : 'black'

    return {
      date: formatDate(activeGame.played_at),
      timeClass: activeGame.time_class,
      topPlayerResult: getResultForPlayer(topPlayerColor),
      bottomPlayerResult: getResultForPlayer(bottomPlayerColor),
    }
  }, [activeGame, boardOrientation])

  const players = useMemo(() => {
    if (!activeGame) {
      return null
    }

    const userName = username ?? activeGame.username
    const whiteIsUser = activeGame.user_color === 'white'
    const blackIsUser = activeGame.user_color === 'black'
    const topPlayer =
      boardOrientation === 'white'
        ? {
            name: activeGame.black_username,
            role: blackIsUser ? 'You' : 'Opponent',
          }
        : {
            name: activeGame.white_username,
            role: whiteIsUser ? 'You' : 'Opponent',
          }
    const bottomPlayer =
      boardOrientation === 'white'
        ? {
            name: activeGame.white_username,
            role: whiteIsUser ? 'You' : 'Opponent',
          }
        : {
            name: activeGame.black_username,
            role: blackIsUser ? 'You' : 'Opponent',
          }

    return {
      top: {
        ...topPlayer,
        isUser: topPlayer.name === userName || topPlayer.role === 'You',
      },
      bottom: {
        ...bottomPlayer,
        isUser: bottomPlayer.name === userName || bottomPlayer.role === 'You',
      },
    }
  }, [activeGame, boardOrientation, username])

  const coarsePointer = useCoarsePointer()
  const options = useMemo(
    () => ({
      position,
      ...(coarsePointer ? { draggingPieceStyle: TOUCH_DRAG_STYLE } : {}),
      boardOrientation,
      onPieceDrag,
      onPieceDrop,
      onSquareClick,
      squareStyles,
      squareRenderer,
      arrows: customArrows,
      pieces,
      arrowOptions: {
        color: BEST_MOVE_ARROW_COLOR,
        secondaryColor: 'rgba(70, 140, 200, 0.8)',
        tertiaryColor: THREAT_ARROW_COLOR,
        arrowLengthReducerDenominator: 8,
        sameTargetArrowLengthReducerDenominator: 4,
        arrowWidthDenominator: 6,
        activeArrowWidthMultiplier: 0.9,
        opacity: 0.88,
        activeOpacity: 0.72,
        arrowStartOffset: 0.18,
      },
      darkSquareStyle: { backgroundColor: 'var(--board-dark)' } as React.CSSProperties,
      lightSquareStyle: { backgroundColor: 'var(--board-light)' } as React.CSSProperties,
      darkSquareNotationStyle: {
        color: 'var(--board-light)',
        fontSize: '11px',
        fontWeight: 600,
        opacity: 0.7,
      } as React.CSSProperties,
      lightSquareNotationStyle: {
        color: 'var(--board-dark)',
        fontSize: '11px',
        fontWeight: 600,
        opacity: 0.9,
      } as React.CSSProperties,
      animationDurationInMs: 150,
      boardStyle: {
        width: '100%',
        height: '100%',
      } as React.CSSProperties,
    }),
    [
      position,
      coarsePointer,
      boardOrientation,
      onPieceDrag,
      onPieceDrop,
      onSquareClick,
      squareStyles,
      squareRenderer,
      customArrows,
    ],
  )

  return (
    <div className="board-container">
      <div className="board-engine">
        <Button
          aria-label={enabled ? 'Disable engine' : 'Enable engine'}
          className="board-engine__toggle"
          // The opponent is this engine: switching it off mid-game stops it.
          disabled={sparring}
          onClick={() => void toggle()}
          type="button"
          variant={enabled ? 'primary' : 'default'}
        >
          <Cpu size={15} />
          <span>Engine</span>
        </Button>
        {enabled ? (
          <select
            aria-label="Analysis depth"
            className="board-engine__depth-select"
            disabled={sparring}
            onChange={(e) => setEngineDepth(Number(e.target.value))}
            value={engineDepth}
          >
            <option value={18}>d18</option>
            <option value={22}>d22</option>
            <option value={26}>d26</option>
            <option value={30}>d30</option>
            <option value={34}>d34</option>
          </select>
        ) : null}
        {enabled && isLoadingNnue ? (
          <span className="board-engine__status">Starting the engine…</span>
        ) : null}
        {sparring || isSolvingDrill ? (
          <span className="board-engine__status">
            {sparring ? 'Evaluation hidden while you play' : 'Evaluation hidden while you solve'}
          </span>
        ) : (
          <EngineBar />
        )}
      </div>
      <div className="board-container__inner">
        <div className="board-frame">
          {!players && selectedOpening ? (
            <div className="board-frame__context">
              <span className="board-frame__context-label">
                {selectedOpening.eco ? `${selectedOpening.eco} · ` : ''}
                {selectedOpening.openingName}
              </span>
              {onClearContext ? (
                <button
                  className="board-frame__context-clear"
                  onClick={onClearContext}
                  type="button"
                  title="Clear opening"
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
          ) : null}
          {players ? (
            <div className="board-frame__player board-frame__player--top">
              <div className="board-frame__player-id">
                <span className="board-frame__player-name">{players.top.name}</span>
                <span
                  className={`board-frame__player-role${players.top.isUser ? ' board-frame__player-role--user' : ''}`}
                >
                  {players.top.role}
                </span>
              </div>
              {gameMetadata ? (
                <div className="board-frame__player-meta">
                  <span className="board-frame__player-date">{gameMetadata.date}</span>
                  {gameMetadata.topPlayerResult ? (
                    <span
                      className={`board-frame__player-result board-frame__player-result--${gameMetadata.topPlayerResult}`}
                    >
                      {gameMetadata.topPlayerResult === 'win'
                        ? 'Won'
                        : gameMetadata.topPlayerResult === 'loss'
                          ? 'Lost'
                          : 'Draw'}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="board-frame__board">
            <Chessboard options={options} />
            {pendingPromotion ? (
              <PromotionChooser
                onCancel={cancelPromotion}
                onChoose={choosePromotion}
                orientation={boardOrientation}
                pending={pendingPromotion}
              />
            ) : null}
          </div>
          {players ? (
            <div className="board-frame__player board-frame__player--bottom">
              <div className="board-frame__player-id">
                <span className="board-frame__player-name">{players.bottom.name}</span>
                <span
                  className={`board-frame__player-role${players.bottom.isUser ? ' board-frame__player-role--user' : ''}`}
                >
                  {players.bottom.role}
                </span>
              </div>
              {gameMetadata ? (
                <div className="board-frame__player-meta">
                  <span className="badge">{gameMetadata.timeClass}</span>
                  {gameMetadata.bottomPlayerResult ? (
                    <span
                      className={`board-frame__player-result board-frame__player-result--${gameMetadata.bottomPlayerResult}`}
                    >
                      {gameMetadata.bottomPlayerResult === 'win'
                        ? 'Won'
                        : gameMetadata.bottomPlayerResult === 'loss'
                          ? 'Lost'
                          : 'Draw'}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
})
