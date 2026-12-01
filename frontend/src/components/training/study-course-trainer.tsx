import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Chess } from 'chess.js'
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Eye,
  MessageSquareText,
  RotateCcw,
  Swords,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { ExploreButton } from '@/components/ui/explore-button'
import { HintControl } from '@/components/training/hint-control'
import { SpeakButton } from '@/components/training/speak-button'
import { Medal, TitlePiece } from '@/components/training/trophies'
import { useHint } from '@/hooks/use-hint'
import { invalidateStudyCourses, submitStudyCourseReview } from '@/hooks/use-study-guide'
import { useApplyReward } from '@/hooks/use-training'
import { PLAY_ARROW_COLOR, type BoardArrow } from '@/lib/analysis/board-guidance'
import { play } from '@/lib/sound'
import {
  getSpeechState,
  prefetchSpeech,
  readAutoRead,
  speak,
  stopSpeech,
  useSpeechState,
  writeAutoRead,
} from '@/lib/speech'
import { browserTimeZone, readDailyGoal } from '@/lib/training/progress'
import type {
  StudyCourseColor,
  StudyCourseLine,
  StudyCourseMove,
  StudyCourseReviewResponse,
  StudyMarkColor,
  StudyTrainMode,
} from '@/lib/training/study-types'
import { useAppStore, type BoardHighlight } from '@/store/app-store'

const OPPONENT_DELAY_MS = 400
const ROLLBACK_DELAY_MS = 600

/** The colours a study author draws with, as the board's arrows and marked squares draw them. */
export const STUDY_ARROW_COLORS: Record<StudyMarkColor, string> = {
  green: 'rgba(21, 120, 27, 0.8)',
  red: 'rgba(214, 60, 45, 0.85)',
  blue: 'rgba(0, 72, 160, 0.8)',
  yellow: 'rgba(230, 170, 0, 0.85)',
}

type Phase = 'playing' | 'waiting' | 'finished'

type Feedback = { kind: 'right' | 'wrong'; text: string }

/** One explanation Auto-read can say: the move it belongs to, its Play button, its words. */
type SpeechPart = { at: number; id: string; text: string }

const NO_PARTS: SpeechPart[] = []

export type StudyNextStep = { label: string; onSelect: () => void }

function fullFen(fen: string) {
  return fen.split(' ').length >= 6 ? fen : `${fen} 0 1`
}

function sameBoard(a: string, b: string) {
  return a.split(' ').slice(0, 4).join(' ') === b.split(' ').slice(0, 4).join(' ')
}

function authorArrows(move: StudyCourseMove | undefined): BoardArrow[] {
  if (!move) return []
  return move.arrows.map((arrow) => ({
    startSquare: arrow.from,
    endSquare: arrow.to,
    color: STUDY_ARROW_COLORS[arrow.color] ?? STUDY_ARROW_COLORS.green,
  }))
}

/** The author's `[%csl]` squares for a move, as the board marks them. */
function authorHighlights(move: StudyCourseMove | undefined): BoardHighlight[] {
  if (!move) return []
  return move.highlights.map((mark) => ({
    square: mark.square,
    color: STUDY_ARROW_COLORS[mark.color] ?? STUDY_ARROW_COLORS.green,
  }))
}

function moveArrow(move: StudyCourseMove): BoardArrow {
  return {
    startSquare: move.uci.slice(0, 2),
    endSquare: move.uci.slice(2, 4),
    color: PLAY_ARROW_COLOR,
  }
}

/** "5." for White, "5..." for Black, counted from the line's own start. */
export function moveLabels(line: StudyCourseLine): string[] {
  const fields = fullFen(line.start_fen).split(' ')
  let number = Number.parseInt(fields[5] ?? '1', 10) || 1
  return line.moves.map((move) => {
    const black = move.fen.split(' ')[1] === 'b'
    const label = `${number}${black ? '...' : '.'}`
    if (black) number += 1
    return label
  })
}

/** The position after the move at `at`, or the line's start when there is no such move. */
export function positionAfter(
  line: StudyCourseLine,
  at: number,
): { fen: string; lastUci: string | null } {
  const move = line.moves[at]
  if (!move) return { fen: fullFen(line.start_fen), lastUci: null }
  try {
    const board = new Chess(fullFen(move.fen))
    board.move({
      from: move.uci.slice(0, 2),
      to: move.uci.slice(2, 4),
      promotion: move.uci.slice(4) || undefined,
    })
    return { fen: board.fen(), lastUci: move.uci }
  } catch {
    return { fen: fullFen(move.fen), lastUci: null }
  }
}

/** The position after the last move of the line, or its start when it has none. */
export function finalPosition(line: StudyCourseLine): { fen: string; lastUci: string | null } {
  return positionAfter(line, line.moves.length - 1)
}

/**
 * Where a pass through the line starts: the index of its first move to play.
 *
 * The lines of a chapter share their opening moves, so learning the second
 * line started back at move one and asked again every move of the first. The
 * leading moves the player already knows are played for them instead, and the
 * pass picks up at the opponent's move just before the first one to ask, so
 * that move is seen being played. Learn skips every move already taught;
 * Practice skips only those not yet due. A line with nothing left to ask, or
 * whose first move is the one to ask, is played from the start.
 */
export function resumeIndex(line: StudyCourseLine, mode: StudyTrainMode): number {
  const known = (move: StudyCourseMove) => (move.level ?? 0) >= 1 && (mode === 'learn' || !move.due)
  const firstAsk = line.moves.findIndex((move) => move.side === 'you' && !known(move))
  if (firstAsk <= 0) return 0
  const start = line.moves[firstAsk - 1]?.side === 'opponent' ? firstAsk - 1 : firstAsk
  return line.moves.slice(0, start).some((move) => move.side === 'you') ? start : 0
}

/**
 * One line of an imported study, played on the real board.
 *
 * The opponent's moves play themselves, with the author's comment beside them.
 * In Learn mode each of the player's moves comes with its comment and one
 * green arrow for the move itself. In Practice mode nothing is shown until the
 * player has tried or asked for a hint. A wrong move is taken back, the right
 * one and its comment are shown, and the player plays it by hand before the
 * line goes on. Only the first try at each move is sent, and the server scores
 * it against the line. Once the line is over, any move of it can be stepped
 * back to, with its comment and marks on the board.
 *
 * The board stays calm. While the voice reads a step, nothing is drawn but
 * what she is naming at that word. The author's own arrows and marked squares
 * (threats, plans) come up when she has finished, or when the player asks for
 * them with "Show threats & marks". A move is explained once: before it in
 * Learn, where it is not repeated after it is played, and after it in
 * Practice, where it was played from memory. Playing an explained move cuts
 * the voice off, and a line that ends on one ends on a quiet board: nothing
 * is shown again until the player picks a move to look at.
 */
export function StudyCourseTrainer({
  username,
  courseId,
  courseTitle,
  color,
  line,
  mode,
  next,
  onPracticeAgain,
  onPlayOut,
  onClose,
  backLabel = 'Back to course',
}: {
  username: string
  courseId: number
  courseTitle: string
  color: StudyCourseColor
  line: StudyCourseLine
  mode: StudyTrainMode
  next?: StudyNextStep | null
  onPracticeAgain: () => void
  onPlayOut: (position: { fen: string; lastUci: string | null; origin?: string }) => void
  onClose: () => void
  backLabel?: string
}) {
  const queryClient = useQueryClient()
  const applyReward = useApplyReward(username)
  const loadPosition = useAppStore((state) => state.loadPosition)
  const pushPosition = useAppStore((state) => state.pushPosition)
  const jumpToNode = useAppStore((state) => state.jumpToNode)
  const alignBoardToUserColor = useAppStore((state) => state.alignBoardToUserColor)
  const setDrillSolving = useAppStore((state) => state.setDrillSolving)
  const setTrainerArrows = useAppStore((state) => state.setTrainerArrows)
  const setTrainerHighlights = useAppStore((state) => state.setTrainerHighlights)
  const currentNodeId = useAppStore((state) => state.currentNodeId)
  const currentNode = useAppStore((state) => state.nodes[state.currentNodeId])

  // Starts where `begin` will put the board: the drive effect runs in the same
  // commit as the first `begin`, so an index of 0 there would ask the first move.
  const [index, setIndex] = useState(() => resumeIndex(line, mode))
  const [phase, setPhase] = useState<Phase>('playing')
  const [played, setPlayed] = useState<Record<number, string>>({})
  const [missed, setMissed] = useState<Record<number, boolean>>({})
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [result, setResult] = useState<StudyCourseReviewResponse | null>(null)
  const [submitError, setSubmitError] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  // The move whose comment and marks are on the board once the line is over.
  const [reviewAt, setReviewAt] = useState<number | null>(null)
  // The leading moves played for the player because they already know them.
  const [skipped, setSkipped] = useState(() => resumeIndex(line, mode))
  const [autoRead, setAutoRead] = useState(readAutoRead)
  const speech = useSpeechState()
  // The step whose threats and marks are all on the board. A new step starts calm.
  const [marksAt, setMarksAt] = useState<number | null>(null)
  // The move just played from memory in Practice, explained once it is on the board.
  const [takeaway, setTakeaway] = useState<number | null>(null)
  // Whether the reviewed move was chosen by the player, not landed on as the line ended.
  const [reviewPicked, setReviewPicked] = useState(false)
  // Bumped when the board is reloaded under the marks, so they are drawn again.
  const [boardEpoch, setBoardEpoch] = useState(0)
  // The moves Auto-read has explained on this pass. None is read twice.
  const autoSpoken = useRef(new Set<number>())
  const hinted = useRef<Record<number, boolean>>({})
  const expectedNodeId = useRef<string | null>(null)
  const rollbackTimer = useRef<number | null>(null)
  const submitted = useRef(false)
  const requestId = useMemo(
    () => `study:${courseId}:${line.id}:${mode}:${Date.now()}`,
    [courseId, line.id, mode],
  )

  const labels = useMemo(() => moveLabels(line), [line])
  const yours = useMemo(
    () => line.moves.map((move, at) => ({ move, at })).filter((entry) => entry.move.side === 'you'),
    [line.moves],
  )
  // The player's moves this pass asks for: the ones after the skipped prefix.
  const asked = useMemo(() => yours.filter(({ at }) => at >= skipped), [yours, skipped])
  const step: StudyCourseMove | undefined = line.moves[index]
  const previous: StudyCourseMove | undefined = index > 0 ? line.moves[index - 1] : undefined
  const ending = useMemo(() => finalPosition(line), [line])

  function clearRollbackTimer() {
    if (rollbackTimer.current !== null) {
      window.clearTimeout(rollbackTimer.current)
      rollbackTimer.current = null
    }
  }

  /** Arrows for the asked move: the author's marks on this board, then the move. */
  function askArrows(at: number): BoardArrow[] {
    const move = line.moves[at]
    if (!move) return []
    return [...authorArrows(line.moves[at - 1]), ...authorArrows(move), moveArrow(move)]
  }

  /** Marked squares for the asked move, the same way: the last move's, then its own. */
  function askHighlights(at: number): BoardHighlight[] {
    return [...authorHighlights(line.moves[at - 1]), ...authorHighlights(line.moves[at])]
  }

  /** Put one move of the finished line back on the board, with what the author said about it. */
  function reviewMove(at: number) {
    const move = line.moves[at]
    if (!move) return
    const after = positionAfter(line, at)
    // Loading the position clears the board's marks; the marks effect draws this move's.
    loadPosition(after.fen, after.lastUci)
    setReviewAt(at)
    setReviewPicked(true)
    setBoardEpoch((value) => value + 1)
  }

  function begin(fromStart = false) {
    stopSpeech()
    clearRollbackTimer()
    hinted.current = {}
    autoSpoken.current = new Set()
    setTrainerArrows([])
    setTrainerHighlights([])
    setReviewAt(null)
    setReviewPicked(false)
    setMarksAt(null)
    setTakeaway(null)
    setBoardEpoch((value) => value + 1)
    loadPosition(fullFen(line.start_fen))
    alignBoardToUserColor(color)
    // Play the moves already known onto the board, so the move list still
    // shows the whole line and the pass carries on from where it branches.
    let start = fromStart ? 0 : resumeIndex(line, mode)
    for (let at = 0; at < start; at += 1) {
      const after = positionAfter(line, at)
      if (!after.lastUci) {
        start = at
        break
      }
      pushPosition(after.fen, line.moves[at].san, after.lastUci)
    }
    setSkipped(start)
    expectedNodeId.current = useAppStore.getState().currentNodeId
    setIndex(start)
    setPlayed({})
    setMissed({})
    setFeedback(null)
    setResult(null)
    setSubmitError(false)
    submitted.current = false
    setPhase('playing')
  }

  // Start from the line's first position. A new line or mode remounts this.
  useEffect(() => {
    begin()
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

  // Drive the line: play the opponent's moves, ask for the player's.
  useEffect(() => {
    if (phase !== 'playing') return
    if (!step) {
      // Land on the last move only when it has something still unsaid: a move
      // played clean from memory, or the opponent's last word. One the player
      // read before playing it (Learn, or after a miss) is not shown again;
      // the board stays on the final position until a move is picked.
      const lastAt = line.moves.length - 1
      const lastMove: StudyCourseMove | undefined = line.moves[lastAt]
      const explained = lastMove?.side === 'you' && (mode === 'learn' || Boolean(missed[lastAt]))
      setReviewAt(lastMove?.comment && !explained ? lastAt : null)
      setPhase('finished')
      return
    }
    if (step.side === 'you') {
      expectedNodeId.current = useAppStore.getState().currentNodeId
      setPhase('waiting')
      return
    }
    const timer = window.setTimeout(() => {
      const state = useAppStore.getState()
      // Moves made out of turn are ignored: the line resumes from where it was.
      if (expectedNodeId.current && state.currentNodeId !== expectedNodeId.current) {
        jumpToNode(expectedNodeId.current)
      }
      try {
        const board = new Chess(fullFen(step.fen))
        const move = board.move({
          from: step.uci.slice(0, 2),
          to: step.uci.slice(2, 4),
          promotion: step.uci.slice(4) || undefined,
        })
        pushPosition(board.fen(), move.san, step.uci)
      } catch {
        // A move the board cannot play ends the line rather than freezing it.
        setReviewAt(index > 0 ? index - 1 : null)
        setPhase('finished')
        return
      }
      expectedNodeId.current = useAppStore.getState().currentNodeId
      setIndex((value) => value + 1)
    }, OPPONENT_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [index, jumpToNode, line.moves.length, phase, pushPosition, step])

  // The player's answer: the first move made from the position being asked.
  useEffect(() => {
    if (phase !== 'waiting' || !step || step.side !== 'you') return
    if (rollbackTimer.current !== null) return
    if (!currentNode?.uci || currentNode.parentId !== expectedNodeId.current) return
    if (!sameBoard(useAppStore.getState().nodes[currentNode.parentId ?? '']?.fen ?? '', step.fen))
      return
    const answer = currentNode.uci
    const first = !(index in played)
    if (first) setPlayed((value) => ({ ...value, [index]: answer }))
    if (answer === step.uci) {
      // The move was explained before it was played: she stops the moment it
      // is on the board, and never talks over the reply or the next move. A
      // clean Practice move was not, and its takeaway is about to be read.
      if (mode === 'learn' || missed[index]) stopSpeech()
      play('right')
      setFeedback({
        kind: 'right',
        text: `${labels[index]} ${step.san}, ${
          first && !missed[index]
            ? hinted.current[index]
              ? 'right, with a hint'
              : 'right'
            : 'now you have it'
        }.`,
      })
      // Played from memory with nothing shown: its explanation comes now, once.
      // In Learn, and after a miss, it was read before the move and is not repeated.
      setTakeaway(mode === 'practice' && !missed[index] && step.comment ? index : null)
      expectedNodeId.current = currentNodeId
      setIndex((value) => value + 1)
      setPhase('playing')
      return
    }
    setMissed((value) => ({ ...value, [index]: true }))
    setTakeaway(null)
    play('wrong')
    setFeedback({ kind: 'wrong', text: `Not ${currentNode.san ?? answer}. Play ${step.san}.` })
    const back = expectedNodeId.current
    // The marks are drawn for the asked position alone, so they are back with the board.
    rollbackTimer.current = window.setTimeout(() => {
      rollbackTimer.current = null
      if (back) jumpToNode(back)
    }, ROLLBACK_DELAY_MS)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new move is an answer
  }, [currentNodeId])

  // Score the pass once it is over.
  useEffect(() => {
    if (phase !== 'finished' || submitted.current) return
    submitted.current = true
    if (asked.length === 0) return
    setSubmitting(true)
    void submitStudyCourseReview(courseId, {
      username,
      line_id: line.id,
      mode,
      // Only what this pass asked: a skipped move was not played, so it is no miss.
      moves: asked.map(({ move, at }) => ({
        fen: move.fen,
        expected_uci: move.uci,
        played_uci: played[at] ?? '',
        hinted: Boolean(hinted.current[at]),
      })),
      request_id: requestId,
      tz: browserTimeZone(),
      daily_goal: readDailyGoal(),
    })
      .then((response) => {
        setResult(response)
        invalidateStudyCourses(queryClient, username)
        if (response.reward) void applyReward(response.reward, line.title)
      })
      .catch(() => setSubmitError(true))
      .finally(() => setSubmitting(false))
  }, [
    applyReward,
    asked,
    courseId,
    line.id,
    line.title,
    mode,
    phase,
    played,
    queryClient,
    requestId,
    username,
  ])

  const recalling =
    phase === 'waiting' && step?.side === 'you' && mode === 'practice' && !missed[index]
  const hints = useHint(
    recalling && step ? { fen: step.fen, uci: step.uci } : null,
    step ? index : null,
  )
  function takeHint() {
    hinted.current[index] = true
    hints.ask()
  }

  function reveal() {
    if (!step || step.side !== 'you') return
    setMissed((value) => ({ ...value, [index]: true }))
    setTakeaway(null)
    if (!(index in played)) setPlayed((value) => ({ ...value, [index]: '' }))
  }

  const shown = step?.side === 'you' && (mode === 'learn' || Boolean(missed[index]))
  // The move and its explanation are on screen, waiting to be played.
  const asking = phase === 'waiting' && shown
  const showAllMarks = marksAt === index
  // Whether the author drew anything here beyond the move itself.
  const hasExtraMarks = asking && (askArrows(index).length > 1 || askHighlights(index).length > 0)
  const done = asked.filter(({ at }) => at < index).length
  const right = asked.filter(({ at }) => !missed[at] && played[at] === line.moves[at].uci).length
  const recalled = result?.recalled ?? right
  const total = result?.total ?? asked.length
  // What the author said about the opponent's move just played. The player's
  // own move is never repeated here: in Learn its explanation was read before
  // it was played, and in Practice it is the takeaway below.
  const lastNote =
    previous?.side === 'opponent' && previous.comment
      ? { label: `${labels[index - 1]} ${previous.san}`, text: previous.comment }
      : null
  const takeawayMove = takeaway != null ? line.moves[takeaway] : undefined
  const takeawayNote =
    takeaway != null && takeawayMove?.comment
      ? { label: `${labels[takeaway]} ${takeawayMove.san}`, text: takeawayMove.comment }
      : null
  const reviewed = reviewAt != null ? line.moves[reviewAt] : undefined
  const reviewNote =
    reviewAt != null && reviewed?.comment
      ? { label: `${labels[reviewAt]} ${reviewed.san}`, text: reviewed.comment }
      : null
  const xpGained = result?.reward?.xp_gained ?? 0

  /** "5. Nf3. Why it is played." for the move at `at`; with `bare`, the move alone when it has no comment. */
  function moveSpeech(at: number, bare = false): string {
    const move: StudyCourseMove | undefined = line.moves[at]
    if (!move) return ''
    if (move.comment) return `${labels[at]} ${move.san}. ${move.comment}`
    return bare ? `${labels[at]} ${move.san}.` : ''
  }

  /**
   * What each Play button reads at step `at`, and the ids that tie the voice to
   * its button. `parts` is what Auto-read says there, in the order it is on
   * screen: the takeaway of the move just played from memory, the opponent's
   * reply, then the move to play.
   */
  function speechAt(at: number, showPrompt: boolean, takeawayAt: number | null) {
    const move: StudyCourseMove | undefined = line.moves[at]
    const before: StudyCourseMove | undefined = at > 0 ? line.moves[at - 1] : undefined
    const noteId = `study:${line.id}:note:${at - 1}`
    const noteSpeech = before?.side === 'opponent' ? moveSpeech(at - 1) : ''
    const promptId = `study:${line.id}:prompt:${at}`
    const promptSpeech = showPrompt && move?.side === 'you' ? moveSpeech(at, true) : ''
    const takeawayId = `study:${line.id}:takeaway:${takeawayAt ?? -1}`
    const takeawaySpeech = takeawayAt != null ? moveSpeech(takeawayAt) : ''
    const parts: SpeechPart[] = []
    if (takeawayAt != null && takeawaySpeech) {
      parts.push({ at: takeawayAt, id: takeawayId, text: takeawaySpeech })
    }
    if (noteSpeech) parts.push({ at: at - 1, id: noteId, text: noteSpeech })
    if (promptSpeech) parts.push({ at, id: promptId, text: promptSpeech })
    return { noteId, noteSpeech, promptId, promptSpeech, takeawayId, takeawaySpeech, parts }
  }

  /** The player's move a clean Practice pass would explain on reaching step `at`. */
  function cleanBefore(at: number): number | null {
    let from = at - 1
    if (line.moves[from]?.side === 'opponent') from -= 1
    const move: StudyCourseMove | undefined = line.moves[from]
    return move?.side === 'you' && move.comment ? from : null
  }

  const { noteId, noteSpeech, promptId, promptSpeech, takeawayId, takeawaySpeech, parts } =
    speechAt(index, shown, takeaway)
  const reviewId = `study:${line.id}:review:${reviewAt ?? -1}`
  const reviewSpeech = reviewNote ? `${reviewNote.label}. ${reviewNote.text}` : ''
  // Castling and "your knight" read from the side the line is played for.
  const voice = { side: color }

  // The clips that belong to what is on screen now. While one of them is
  // loading, playing or paused, the board shows only what she is naming.
  const voiceIds = phase === 'finished' ? [reviewId] : [promptId, noteId, takeawayId]
  const voiceKey = voiceIds.join('|')
  const speaking =
    speech.status !== 'idle' && speech.activeId != null && voiceIds.includes(speech.activeId)

  // Auto-read: each new explanation is read once, as it appears. What it has
  // already said on this pass is left out, so a miss reads the move to play
  // and not the opponent's reply a second time. The clip runs under the id of
  // the last thing it says, so that button can pause it.
  const autoParts = phase === 'waiting' ? parts : NO_PARTS
  const autoKey =
    phase === 'finished'
      ? `${reviewId}|${reviewPicked}|${reviewSpeech}`
      : autoParts.map((part) => `${part.id}|${part.text}`).join('||')
  // This effect stays above the one that draws the marks: starting the voice
  // here lets that one see her loading in the same pass and draw nothing first.
  useEffect(() => {
    if (!autoRead) return
    if (phase === 'finished') {
      if (reviewAt == null || !reviewSpeech) return
      const move = line.moves[reviewAt]
      // Landing on the last move as the line ends: say nothing the player has
      // just read or heard. A move they step to themselves is always read.
      const explained =
        autoSpoken.current.has(reviewAt) ||
        (move?.side === 'you' && (mode === 'learn' || Boolean(missed[reviewAt])))
      if (!reviewPicked && explained) return
      autoSpoken.current.add(reviewAt)
      void speak(reviewId, reviewSpeech, voice)
      return
    }
    const fresh = autoParts.filter((part) => !autoSpoken.current.has(part.at))
    if (fresh.length === 0) return
    for (const part of fresh) autoSpoken.current.add(part.at)
    void speak(fresh[fresh.length - 1].id, fresh.map((part) => part.text).join(' '), voice)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key names what is read
  }, [autoRead, autoKey, phase])

  // The board's marks, drawn from what is on screen rather than set step by step.
  const reviewFen = useMemo(
    () => (reviewAt != null ? positionAfter(line, reviewAt).fen : ending.fen),
    [ending.fen, line, reviewAt],
  )
  useEffect(() => {
    // Read live, not from this render: Auto-read may have started her just above.
    const live = getSpeechState()
    const voiced =
      live.status !== 'idle' && live.activeId != null && voiceIds.includes(live.activeId)
    if (phase === 'finished') {
      const move = voiced || reviewAt == null ? undefined : line.moves[reviewAt]
      setTrainerArrows(authorArrows(move), reviewFen)
      setTrainerHighlights(authorHighlights(move), reviewFen)
      return
    }
    if (!asking || !step || voiced) {
      setTrainerArrows([])
      setTrainerHighlights([])
      return
    }
    // Silent, or after she has finished: the move, and the author's marks only on request.
    setTrainerArrows(showAllMarks ? askArrows(index) : [moveArrow(step)], step.fen)
    setTrainerHighlights(showAllMarks ? askHighlights(index) : [], step.fen)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- voiceKey names the ids
  }, [
    asking,
    boardEpoch,
    index,
    line,
    phase,
    reviewAt,
    reviewFen,
    setTrainerArrows,
    setTrainerHighlights,
    showAllMarks,
    speech.activeId,
    speech.status,
    step,
    voiceKey,
  ])

  // She has read this move's explanation to its end: now the threats and marks come up.
  useEffect(() => {
    if (asking && speech.lastCompletedId === promptId) setMarksAt(index)
  }, [asking, index, promptId, speech.completedCount, speech.lastCompletedId])

  // Look ahead: fetch what this step and the next ones will read, so Play (or
  // Auto-read on the next move) starts from memory instead of waiting on the
  // voice. Silent, and a clip that fails is only asked for again on Play.
  const missedHere = Boolean(missed[index])
  useEffect(() => {
    if (phase === 'finished') return
    const texts = new Set<string>()
    if (autoRead) {
      // One clip per asked step, as Auto-read will join it there.
      for (let at = index; at < Math.min(line.moves.length, index + 4); at += 1) {
        if (line.moves[at].side !== 'you') continue
        const here = at === index
        const ahead = speechAt(
          at,
          mode === 'learn' || (here && missedHere),
          here ? takeaway : mode === 'practice' ? cleanBefore(at) : null,
        )
        const fresh = ahead.parts.filter((part) => !autoSpoken.current.has(part.at))
        if (fresh.length > 0) texts.add(fresh.map((part) => part.text).join(' '))
      }
    } else {
      // One clip per move, as each Play button reads it.
      for (let at = Math.max(0, index - 1); at < Math.min(line.moves.length, index + 3); at += 1) {
        const move = line.moves[at]
        const prompted = move.side === 'you' && (mode === 'learn' || (at === index && missedHere))
        const text = moveSpeech(at, prompted)
        if (text) texts.add(text)
      }
    }
    for (const text of texts) void prefetchSpeech(text, voice)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- speechAt reads only these
  }, [autoRead, color, index, line, missedHere, mode, phase, takeaway])

  function toggleAutoRead() {
    const next = !autoRead
    writeAutoRead(next)
    setAutoRead(next)
    if (next) return
    // Cut off mid-sentence: turning it back on reads this step from the top.
    if (getSpeechState().status !== 'idle') {
      for (const part of autoParts) autoSpoken.current.delete(part.at)
      if (phase === 'finished' && reviewAt != null) autoSpoken.current.delete(reviewAt)
    }
    stopSpeech()
  }

  return (
    <div className="study-trainer" data-mode={mode}>
      <div className="study-trainer__head">
        <Button onClick={onClose} type="button" variant="ghost">
          <ArrowLeft aria-hidden="true" size={14} /> {backLabel}
        </Button>
        <button
          aria-pressed={autoRead}
          className="study-trainer__autoread"
          onClick={toggleAutoRead}
          title="Read each explanation aloud as it appears"
          type="button"
        >
          {autoRead ? (
            <Volume2 aria-hidden="true" size={13} />
          ) : (
            <VolumeX aria-hidden="true" size={13} />
          )}
          Auto-read
        </button>
        <span className="study-trainer__mode">{mode === 'learn' ? 'Learn' : 'Practice'}</span>
      </div>
      <strong className="study-trainer__title">{line.title}</strong>
      <span className="muted study-trainer__course">{courseTitle}</span>

      <ol aria-label="Your moves in this line" className="line-trainer__dots">
        {yours.map(({ move, at }) => {
          const state =
            at < skipped
              ? 'known'
              : at < index
                ? missed[at]
                  ? 'missed'
                  : 'right'
                : at === index
                  ? 'current'
                  : 'todo'
          return (
            <li
              aria-current={state === 'current' ? 'step' : undefined}
              data-state={state}
              key={`${at}:${move.uci}`}
              title={`${labels[at]} ${move.san}${at < skipped ? ', already learned' : ''}`}
            >
              <span>
                {labels[at]} {at < index || shown ? move.san : '?'}
              </span>
            </li>
          )
        })}
      </ol>

      {skipped > 0 && phase !== 'finished' ? (
        <p className="muted study-trainer__skipped">
          {labels[0]} {line.moves[0]?.san} to {labels[skipped - 1]} {line.moves[skipped - 1]?.san}{' '}
          {skipped === 1 ? 'is' : 'are'} already learned, so the board starts where this line
          branches.{' '}
          <button className="line-trainer__restart" onClick={() => begin(true)} type="button">
            Play from the start
          </button>
        </p>
      ) : null}

      <p aria-live="polite" className="sr-only-inline">
        {feedback?.text ?? ''}
      </p>

      {feedback ? (
        <p className="line-trainer__feedback" data-kind={feedback.kind}>
          {feedback.kind === 'right' ? <Check size={14} /> : <X size={14} />}
          <span>{feedback.text}</span>
        </p>
      ) : null}

      {takeawayNote && phase !== 'finished' ? (
        <div className="study-trainer__note">
          <MessageSquareText aria-hidden="true" size={14} />
          <p>
            <strong>{takeawayNote.label}</strong> {takeawayNote.text}
          </p>
          <SpeakButton compact id={takeawayId} side={color} text={takeawaySpeech} />
        </div>
      ) : null}

      {lastNote && phase !== 'finished' ? (
        <div className="study-trainer__note">
          <MessageSquareText aria-hidden="true" size={14} />
          <p>
            <strong>{lastNote.label}</strong> {lastNote.text}
          </p>
          <SpeakButton compact id={noteId} side={color} text={noteSpeech} />
        </div>
      ) : null}

      {phase === 'finished' ? (
        <div className="study-trainer__finish">
          {line.moves.length > 0 ? (
            <div className="study-trainer__review">
              <ol aria-label="Step through the line" className="study-trainer__steps">
                {line.moves.map((move, at) => (
                  <li key={`${at}:${move.uci}`}>
                    <button
                      aria-current={at === reviewAt ? 'step' : undefined}
                      className="study-trainer__step"
                      data-side={move.side}
                      onClick={() => reviewMove(at)}
                      type="button"
                    >
                      {labels[at]} {move.san}
                    </button>
                  </li>
                ))}
              </ol>
              <div className="study-trainer__stepper">
                <Button
                  disabled={reviewAt != null && reviewAt <= 0}
                  // With no move picked the board is on the end of the line: back is its last move.
                  onClick={() => reviewMove((reviewAt ?? line.moves.length) - 1)}
                  type="button"
                  variant="ghost"
                >
                  <ChevronLeft aria-hidden="true" size={14} /> Previous
                </Button>
                <Button
                  disabled={reviewAt == null || reviewAt >= line.moves.length - 1}
                  onClick={() => reviewMove((reviewAt ?? -1) + 1)}
                  type="button"
                  variant="ghost"
                >
                  Next <ChevronRight aria-hidden="true" size={14} />
                </Button>
              </div>
              <div className="study-trainer__note">
                <MessageSquareText aria-hidden="true" size={14} />
                <p>
                  {reviewNote ? (
                    <>
                      <strong>{reviewNote.label}</strong> {reviewNote.text}
                    </>
                  ) : reviewed ? (
                    <>
                      <strong>
                        {labels[reviewAt ?? 0]} {reviewed.san}
                      </strong>{' '}
                      <span className="muted">No comment on this move.</span>
                    </>
                  ) : (
                    <span className="muted">
                      Line complete. Select any move above to review its idea and board marks.
                    </span>
                  )}
                </p>
                {reviewNote ? (
                  <SpeakButton compact id={reviewId} side={color} text={reviewSpeech} />
                ) : null}
              </div>
            </div>
          ) : null}
          {submitting && !result ? <p className="muted">Scoring...</p> : null}
          {submitError ? (
            <p className="study-trainer__error">The result could not be saved this time.</p>
          ) : null}
          {asked.length > 0 ? (
            <div className="result-hero">
              <Medal
                earned={total > 0 && recalled === total}
                emblem="book"
                label={`${recalled} of ${total} moves right`}
                progress={total ? recalled / total : 0}
                size={56}
              />
              <ol aria-label="Your moves" className="result-rank">
                {asked.map(({ move, at }, order) => {
                  const ok = !missed[at] && played[at] === move.uci
                  return (
                    <li data-shade={order % 2 ? 'dark' : 'light'} key={`${at}:${move.uci}`}>
                      {ok ? <TitlePiece title="Pawn" /> : null}
                      <span className="sr-only-inline">
                        Move {order + 1}: {ok ? 'right' : 'missed'}
                      </span>
                    </li>
                  )
                })}
              </ol>
            </div>
          ) : null}
          <p className="study-trainer__score">
            <strong>
              {recalled.toLocaleString()} / {total.toLocaleString()}
            </strong>{' '}
            {mode === 'learn' ? 'played without a miss.' : 'from memory.'}
            {xpGained > 0 ? (
              <span className="study-trainer__xp">+{xpGained.toLocaleString()} XP</span>
            ) : null}
          </p>
          {result ? (
            <p className="muted">
              {result.due_moves > 0
                ? `${result.due_moves.toLocaleString()} moves in this line come back for review.`
                : 'Nothing in this line is due now.'}
            </p>
          ) : null}
          <div className="study-trainer__actions">
            {next ? (
              <Button onClick={next.onSelect} type="button" variant="primary">
                {next.label}
              </Button>
            ) : null}
            <Button onClick={onPracticeAgain} type="button">
              <RotateCcw aria-hidden="true" size={14} /> Practice again
            </Button>
            <Button
              onClick={() =>
                onPlayOut({ ...ending, origin: `Course: ${courseTitle}, ${line.title}` })
              }
              type="button"
            >
              <Swords aria-hidden="true" size={14} /> Play it out vs Stockfish
            </Button>
          </div>
        </div>
      ) : step?.side === 'you' ? (
        <div className="study-trainer__prompt">
          <p className="line-trainer__ask">
            <strong>{labels[index]} ?</strong>{' '}
            {shown ? (
              <>
                Play <strong>{step.san}</strong>.
              </>
            ) : (
              'Your move, from memory.'
            )}
            {shown ? <SpeakButton compact id={promptId} side={color} text={promptSpeech} /> : null}
          </p>
          {shown ? (
            <>
              {step.comment ? <p className="study-trainer__why">{step.comment}</p> : null}
              {hasExtraMarks ? (
                <button
                  aria-pressed={showAllMarks}
                  className="study-trainer__marks"
                  disabled={speaking}
                  onClick={() => setMarksAt(showAllMarks ? null : index)}
                  title={
                    speaking
                      ? 'Shown when the voice has finished'
                      : "Draw the author's arrows and marked squares"
                  }
                  type="button"
                >
                  <Crosshair aria-hidden="true" size={13} />
                  Show threats &amp; marks
                </button>
              ) : null}
            </>
          ) : (
            <div className="line-trainer__help">
              <HintControl hints={{ ...hints, ask: takeHint }} />
              <Button onClick={reveal} type="button" variant="ghost">
                <Eye aria-hidden="true" size={14} /> Show me
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="study-trainer__prompt">
          <p className="muted">Your opponent is moving...</p>
        </div>
      )}

      <div className="trainer-actions trainer-actions--quiet">
        <ExploreButton />
      </div>
      <p className="muted line-trainer__count">
        {done.toLocaleString()} / {asked.length.toLocaleString()} moves
        {phase !== 'finished' ? (
          <button className="line-trainer__restart" onClick={() => begin()} type="button">
            <RotateCcw aria-hidden="true" size={12} /> Restart
          </button>
        ) : null}
      </p>
    </div>
  )
}
