import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronRight, Eye, RotateCcw, Swords, X } from 'lucide-react'

import { HintControl } from '@/components/training/hint-control'
import { SpeakButton } from '@/components/training/speak-button'
import { STUDY_ARROW_COLORS } from '@/components/training/study-course-trainer'
import { Medal, TitlePiece } from '@/components/training/trophies'
import { Button } from '@/components/ui/button'
import { ExploreButton } from '@/components/ui/explore-button'
import { useHint } from '@/hooks/use-hint'
import { PLAY_ARROW_COLOR } from '@/lib/analysis/board-guidance'
import { shortOpeningName } from '@/lib/analysis/points-lost'
import { sanToUci } from '@/lib/chess-utils'
import { play } from '@/lib/sound'
import { stopSpeech } from '@/lib/speech'
import type { ConcreteOpeningFix, MasterPlaybook } from '@/lib/training/study-types'
import { useAppStore } from '@/store/app-store'

/**
 * A loss in pawns the way a coach says it: "a little", "about half a pawn",
 * "about a pawn", "about 1.5 pawns". The voice is English whatever the
 * browser's language, so numbers are written the English way ("1.5", never
 * "1,5").
 */
export function spokenPawns(cp: number): string {
  const pawns = Math.round(Math.abs(cp) / 50) / 2
  if (pawns === 0) return 'a little'
  if (pawns === 0.5) return 'about half a pawn'
  if (pawns === 1) return 'about a pawn'
  return `about ${pawns.toLocaleString('en-US')} pawns`
}

/** "once", "twice", "5 times". */
export function spokenTimes(count: number): string {
  if (count === 1) return 'once'
  if (count === 2) return 'twice'
  return `${count.toLocaleString('en-US')} times`
}

const ROLLBACK_DELAY_MS = 600
/** A second wrong move shows the answer: the drill teaches the move, it does not guard it. */
const MISSES_BEFORE_REVEAL = 2

type Feedback = { kind: 'right' | 'wrong'; text: string }

/** A fix with its two moves as the board plays them. */
export type DrillableFix = {
  fix: ConcreteOpeningFix
  bestUci: string
  /** Null when the move the player kept playing no longer plays on the position. */
  playedUci: string | null
}

function fullFen(fen: string) {
  return fen.trim().split(/\s+/).length >= 6 ? fen.trim() : `${fen.trim()} 0 1`
}

/** A move as the board plays it: the server's UCI, else the SAN played on the position. */
function resolveUci(fen: string, uci: string | undefined, san: string): string | null {
  if (uci) return uci
  const played = sanToUci(fen, san)
  if (played) return played
  // A server with no SAN for the move sends its UCI in the SAN field.
  return /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(san) ? san : null
}

/** "Nf6+" and "Nf6" are the same move to the player. */
function sameSan(a: string | null | undefined, b: string) {
  const bare = (san: string) => san.replace(/[+#!?]/g, '')
  return Boolean(a) && bare(a ?? '') === bare(b)
}

/**
 * The fixes that can be asked on the board: those whose stronger move plays on
 * their position. A fix that does not (stale data) is left to Inspect.
 */
export function drillableFixes(fixes: ConcreteOpeningFix[]): DrillableFix[] {
  return fixes.flatMap((fix) => {
    const bestUci = resolveUci(fix.fen, fix.best_uci, fix.best_san)
    if (!bestUci) return []
    return [{ fix, bestUci, playedUci: resolveUci(fix.fen, fix.played_uci, fix.played_san) }]
  })
}

/** The side that has the move in a fix, which is the player's. */
function sideToMove(fen: string): 'white' | 'black' {
  return fen.trim().split(/\s+/)[1] === 'b' ? 'black' : 'white'
}

function repeatedLine(fix: ConcreteOpeningFix) {
  return `${fix.occurrences.toLocaleString()}x before (avg -${fix.average_loss_cp.toLocaleString()} cp)`
}

/**
 * The player's own repeated opening mistakes, drilled on the board.
 *
 * Each fix is the position one of them was played in, with the move that led
 * there highlighted and the player's side at the bottom. The question is the
 * stronger move. Playing the old mistake again is named as that: the move, how
 * often it was played and what it cost. A wrong move is taken back; a second
 * one, or "Show me", draws one green arrow for the move, which is then played
 * by hand. Nothing is sent to the server: the drill is a rehearsal of moves the
 * playbook's course scores.
 */
export function StudyFixTrainer({
  title,
  color,
  fixes,
  onPlayOut,
  onClose,
  backLabel = 'Back to Playbooks',
}: {
  /** The playbook the fixes belong to. */
  title: string
  color: MasterPlaybook['color']
  fixes: ConcreteOpeningFix[]
  onPlayOut: (position: { fen: string; lastUci: string | null; origin?: string }) => void
  onClose: () => void
  backLabel?: string
}) {
  const loadPosition = useAppStore((state) => state.loadPosition)
  const jumpToNode = useAppStore((state) => state.jumpToNode)
  const alignBoardToUserColor = useAppStore((state) => state.alignBoardToUserColor)
  const setDrillSolving = useAppStore((state) => state.setDrillSolving)
  const setTrainerArrows = useAppStore((state) => state.setTrainerArrows)
  const setTrainerHighlights = useAppStore((state) => state.setTrainerHighlights)
  const currentNodeId = useAppStore((state) => state.currentNodeId)
  const currentNode = useAppStore((state) => state.nodes[state.currentNodeId])

  const queue = useMemo(() => drillableFixes(fixes), [fixes])
  const [at, setAt] = useState(0)
  // Bumped by "Practice again", so the hints and the voice start over with the queue.
  const [run, setRun] = useState(0)
  const [solved, setSolved] = useState(false)
  const [misses, setMisses] = useState(0)
  const [revealed, setRevealed] = useState(false)
  // Where the old mistake landed, marked once the player has repeated it.
  const [blunderSquare, setBlunderSquare] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  // How each fix went on its first resolution: found clean, or with a miss or the answer shown.
  const [outcomes, setOutcomes] = useState<Record<number, 'clean' | 'missed'>>({})
  const rootId = useRef<string | null>(null)
  const rollbackTimer = useRef<number | null>(null)

  const entry: DrillableFix | undefined = queue[at]
  const fix = entry?.fix
  /** The player's side: the playbook's, or whoever has the move when it is for both. */
  const sideOf = (target: ConcreteOpeningFix) =>
    color === 'white' || color === 'black' ? color : sideToMove(target.fen)
  const side = fix ? sideOf(fix) : 'white'
  const last = at >= queue.length - 1
  const finished = solved && last

  function clearRollbackTimer() {
    if (rollbackTimer.current !== null) {
      window.clearTimeout(rollbackTimer.current)
      rollbackTimer.current = null
    }
  }

  /** Put one fix on the board and ask it from scratch. */
  function open(index: number) {
    const next = queue[index]
    if (!next) return
    clearRollbackTimer()
    stopSpeech()
    loadPosition(fullFen(next.fix.fen), next.fix.last_move_uci)
    alignBoardToUserColor(sideOf(next.fix))
    rootId.current = useAppStore.getState().currentNodeId
    setAt(index)
    setSolved(false)
    setMisses(0)
    setRevealed(false)
    setBlunderSquare(null)
    setFeedback(null)
  }

  function restart() {
    setOutcomes({})
    setRun((value) => value + 1)
    open(0)
  }

  // Start on the first fix. A new queue remounts this.
  useEffect(() => {
    open(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per mount
  }, [])

  useEffect(() => {
    setDrillSolving(true)
    return () => {
      clearRollbackTimer()
      stopSpeech()
      setDrillSolving(false)
      setTrainerArrows([])
      setTrainerHighlights([])
    }
  }, [setDrillSolving, setTrainerArrows, setTrainerHighlights])

  // The player's answer: a move made from the fix's own position.
  useEffect(() => {
    if (!entry || !fix || solved) return
    if (rollbackTimer.current !== null) return
    if (!currentNode?.uci || !rootId.current || currentNode.parentId !== rootId.current) return
    const answer = currentNode.uci
    const san = currentNode.san ?? answer
    if (answer === entry.bestUci || sameSan(currentNode.san, fix.best_san)) {
      play('right')
      setFeedback({
        kind: 'right',
        text: `${fix.best_san} fixes it, saving ~${fix.average_loss_cp.toLocaleString()} cp.`,
      })
      setOutcomes((value) =>
        at in value ? value : { ...value, [at]: misses === 0 && !revealed ? 'clean' : 'missed' },
      )
      setSolved(true)
      return
    }
    const repeated =
      (entry.playedUci != null && answer === entry.playedUci) ||
      sameSan(currentNode.san, fix.played_san)
    const showAnswer = misses + 1 >= MISSES_BEFORE_REVEAL
    play('wrong')
    setMisses((value) => value + 1)
    if (showAnswer) setRevealed(true)
    if (repeated) setBlunderSquare(answer.slice(2, 4))
    setFeedback({
      kind: 'wrong',
      text: repeated
        ? `That is the move you played ${repeatedLine(fix)}. ${
            showAnswer ? `Play ${fix.best_san} instead.` : 'Look for a stronger move.'
          }`
        : showAnswer
          ? `Not ${san}. Play ${fix.best_san} instead.`
          : `Not ${san}. Try another move, or use Hint / Show me.`,
    })
    const back = rootId.current
    rollbackTimer.current = window.setTimeout(() => {
      rollbackTimer.current = null
      jumpToNode(back)
    }, ROLLBACK_DELAY_MS)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new move is an answer
  }, [currentNodeId])

  // The board's marks, redrawn from what is asked: a move made on the board
  // clears them, and they belong to the fix's position alone.
  useEffect(() => {
    if (!entry || !fix || solved) {
      setTrainerArrows([])
      setTrainerHighlights([])
      return
    }
    setTrainerArrows(
      revealed
        ? [
            {
              startSquare: entry.bestUci.slice(0, 2),
              endSquare: entry.bestUci.slice(2, 4),
              color: PLAY_ARROW_COLOR,
            },
          ]
        : [],
      fix.fen,
    )
    setTrainerHighlights(
      blunderSquare ? [{ square: blunderSquare, color: STUDY_ARROW_COLORS.red }] : [],
      fix.fen,
    )
  }, [
    blunderSquare,
    currentNodeId,
    entry,
    fix,
    revealed,
    setTrainerArrows,
    setTrainerHighlights,
    solved,
  ])

  const asking = Boolean(entry) && !solved && !revealed
  const hints = useHint(
    asking && entry ? { fen: entry.fix.fen, uci: entry.bestUci } : null,
    `${run}:${at}`,
  )

  function reveal() {
    if (!fix || solved) return
    setRevealed(true)
    setFeedback({ kind: 'wrong', text: `Play ${fix.best_san} instead.` })
  }

  if (!entry || !fix) {
    return (
      <div className="study-trainer" data-mode="practice">
        <div className="study-trainer__head">
          <Button onClick={onClose} type="button" variant="ghost">
            <ArrowLeft aria-hidden="true" size={14} /> {backLabel}
          </Button>
        </div>
        <p className="muted">These positions can no longer be played on the board.</p>
      </div>
    )
  }

  const clean = queue.filter((_, index) => outcomes[index] === 'clean').length
  const told = revealed || solved
  // The voice gives the answer only once it is on screen.
  const speechId = `fix:${run}:${at}:${told ? 'answer' : 'ask'}`
  const speech = told
    ? `The move here is ${fix.best_san}, not ${fix.played_san}. That's worth ${spokenPawns(fix.average_loss_cp)}.`
    : `${fix.opening_name ? `In the ${shortOpeningName(fix.opening_name) ?? fix.opening_name}, you've` : "You've"} played ${fix.played_san} here ${spokenTimes(fix.occurrences)}, and it cost you ${spokenPawns(fix.average_loss_cp)} each time. What's the stronger move?`
  const playOut = () =>
    onPlayOut({
      fen: fullFen(fix.fen),
      lastUci: fix.last_move_uci,
      origin: `Playbook fix: ${title}`,
    })

  return (
    <div className="study-trainer" data-mode="practice">
      <div className="study-trainer__head">
        <Button onClick={onClose} type="button" variant="ghost">
          <ArrowLeft aria-hidden="true" size={14} /> {backLabel}
        </Button>
        <span className="study-trainer__mode">Fix</span>
      </div>
      <strong className="study-trainer__title">{fix.opening_name || 'Your line'}</strong>
      <span className="muted study-trainer__course">{title}</span>

      <ol aria-label="Your repeated mistakes" className="line-trainer__dots">
        {queue.map((item, index) => {
          const state =
            index in outcomes
              ? outcomes[index] === 'clean'
                ? 'right'
                : 'missed'
              : index === at
                ? 'current'
                : 'todo'
          return (
            <li
              aria-current={index === at && !finished ? 'step' : undefined}
              data-state={state}
              key={`${item.fix.fen}:${item.fix.played_san}`}
            >
              <span>
                Mistake {index + 1}: {item.fix.played_san}
              </span>
            </li>
          )
        })}
      </ol>

      <div className="study-trainer__note">
        <p>
          You played <strong>{fix.played_san}</strong> {fix.occurrences.toLocaleString()}x, avg -
          {fix.average_loss_cp.toLocaleString()} cp.
        </p>
        <SpeakButton compact id={speechId} side={side} text={speech} />
      </div>

      <p aria-live="polite" className="sr-only-inline">
        {feedback?.text ?? ''}
      </p>

      {feedback ? (
        <p className="line-trainer__feedback" data-kind={feedback.kind}>
          {feedback.kind === 'right' ? <Check size={14} /> : <X size={14} />}
          <span>{feedback.text}</span>
        </p>
      ) : null}

      {finished ? (
        <div className="study-trainer__finish">
          <div className="result-hero">
            <Medal
              earned={clean === queue.length}
              emblem="shield"
              label={`${clean} of ${queue.length} fixes found without a miss`}
              progress={queue.length ? clean / queue.length : 0}
              size={56}
            />
            <ol aria-label="Your fixes" className="result-rank">
              {queue.map((item, index) => {
                const ok = outcomes[index] === 'clean'
                return (
                  <li
                    data-shade={index % 2 ? 'dark' : 'light'}
                    key={`${item.fix.fen}:${item.fix.played_san}`}
                  >
                    {ok ? <TitlePiece title="Pawn" /> : null}
                    <span className="sr-only-inline">
                      Fix {index + 1}: {ok ? 'found' : 'missed'}
                    </span>
                  </li>
                )
              })}
            </ol>
          </div>
          <p className="study-trainer__score">
            <strong>
              {clean.toLocaleString()} / {queue.length.toLocaleString()}
            </strong>{' '}
            found without a miss.
          </p>
          <div className="study-trainer__actions">
            <Button onClick={restart} type="button" variant="primary">
              <RotateCcw aria-hidden="true" size={14} /> Practice again
            </Button>
            <Button onClick={playOut} type="button">
              <Swords aria-hidden="true" size={14} /> Play it out vs Stockfish
            </Button>
            <Button onClick={onClose} type="button" variant="ghost">
              {backLabel}
            </Button>
          </div>
        </div>
      ) : solved ? (
        <div className="study-trainer__prompt">
          <p className="line-trainer__ask">
            <strong>{fix.best_san}</strong>, not {fix.played_san}.
          </p>
          <div className="study-trainer__actions">
            <Button onClick={() => open(at + 1)} type="button" variant="primary">
              Next mistake <ChevronRight aria-hidden="true" size={14} />
            </Button>
            <Button onClick={playOut} type="button">
              <Swords aria-hidden="true" size={14} /> Play it out vs Stockfish
            </Button>
          </div>
        </div>
      ) : (
        <div className="study-trainer__prompt">
          <p className="line-trainer__ask">
            <strong>{side === 'white' ? 'White' : 'Black'} to move.</strong>{' '}
            {revealed ? (
              <>
                Play <strong>{fix.best_san}</strong>.
              </>
            ) : (
              'Find the stronger move.'
            )}
          </p>
          {revealed ? null : (
            <div className="line-trainer__help">
              <HintControl hints={hints} />
              <Button onClick={reveal} type="button" variant="ghost">
                <Eye aria-hidden="true" size={14} /> Show me
              </Button>
            </div>
          )}
        </div>
      )}

      {solved ? (
        <div className="trainer-actions trainer-actions--quiet">
          <ExploreButton />
        </div>
      ) : null}
      <p className="muted line-trainer__count">
        {(at + 1).toLocaleString()} / {queue.length.toLocaleString()}{' '}
        {queue.length === 1 ? 'fix' : 'fixes'}
        {finished ? null : (
          <button className="line-trainer__restart" onClick={restart} type="button">
            <RotateCcw aria-hidden="true" size={12} /> Restart
          </button>
        )}
      </p>
    </div>
  )
}
