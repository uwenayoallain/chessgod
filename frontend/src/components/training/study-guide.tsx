import { useEffect, useMemo, useRef, useState } from 'react'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Crown,
  ExternalLink,
  GraduationCap,
  ListTree,
  Microscope,
  Play,
  ShieldAlert,
  Sparkles,
  Swords,
  Target,
} from 'lucide-react'

import { ResultBar } from '@/components/dashboard/result-bar'
import { SpeakButton } from '@/components/training/speak-button'
import { StudyCourseTrainer, type StudyNextStep } from '@/components/training/study-course-trainer'
import { drillableFixes, StudyFixTrainer } from '@/components/training/study-fix-trainer'
import { Button } from '@/components/ui/button'
import { revealSection } from '@/components/ui/collapsible-section'
import { PanelError } from '@/components/ui/panel-error'
import { PanelSkeleton } from '@/components/ui/panel-skeleton'
import { useStartSparring } from '@/hooks/use-sparring'
import {
  studyCourseQueryKey,
  useImportStudyCourse,
  useStudyCourse,
  useStudyCourses,
  useStudyGuide,
} from '@/hooks/use-study-guide'
import { api } from '@/lib/api'
import { getApiErrorMessage } from '@/lib/api-errors'
import { OPEN_EXPLORE_EVENT } from '@/lib/explore-position'
import { capSpeechText, prefetchSpeech, stopSpeech } from '@/lib/speech'
import type {
  ConcreteOpeningFix,
  MasterPlaybook,
  StudyCourseChapter,
  StudyCourseColor,
  StudyCourseDetail,
  StudyCourseLine,
  StudyCourseSummary,
  StudyLineStatus,
  StudyRecommendation,
  StudyTrainMode,
} from '@/lib/training/study-types'
import { useAppStore } from '@/store/app-store'
import { useReviewBoard } from '@/store/review-board'
import { plural } from '@/lib/plural'

const CATEGORY_LABELS: Record<MasterPlaybook['category'], string> = {
  opening: 'Opening',
  middlegame: 'Middlegame',
  tactics: 'Tactics',
  defense: 'Defense',
  endgame: 'Endgame',
  habits: 'Habits',
}

const STATUS_LABELS: Record<StudyLineStatus, string> = {
  new: 'New',
  learning: 'Learning',
  due: 'Review due',
  mastered: 'Mastered',
}

type PlayOut = (position: { fen: string; lastUci: string | null; origin?: string }) => void

/**
 * What a lesson button asks for, out of the lines its playbook trains: the
 * ones to play, in order, and how.
 */
type LessonPick = (lines: StudyCourseLine[]) => { queue: StudyCourseLine[]; mode: StudyTrainMode }

type Lesson = {
  courseId: number
  courseTitle: string
  color: StudyCourseColor
  queue: StudyCourseLine[]
  at: number
  mode: StudyTrainMode
  /** Bumped to replay the same line in the same mode. */
  run: number
  /** The playbook's own chapters of a shared course. "Next line" stays inside them. */
  chapters?: number[]
}

/** A playbook's repeated mistakes, queued to be drilled on the board. */
type FixDrill = {
  title: string
  color: MasterPlaybook['color']
  fixes: ConcreteOpeningFix[]
  /** Bumped to start a new drill, so the same queue opens fresh. */
  run: number
}

type CourseLink = {
  /** The player's copy of the playbook's course, once it has been added. */
  summary: StudyCourseSummary | undefined
  /** Set while this playbook's course is being added or loaded. */
  busy: boolean
  error: string | null
  onLesson: (pick: LessonPick) => void
  /** Adds the course without starting anything, so its chapters can be read. */
  onEnsure: () => void
}

/** One course as the server holds it for the player, cached under the key the hooks share. */
function courseQueryOptions(username: string, courseId: number | null) {
  return queryOptions({
    queryKey: studyCourseQueryKey(username, courseId),
    queryFn: async ({ signal }) => {
      const { data } = await api.get<StudyCourseDetail>(`/api/study/courses/${courseId}`, {
        params: { username },
        signal,
      })
      return data
    },
    staleTime: 60 * 1000,
  })
}

type BoardHandlers = {
  onLoadBoard: (fen: string, color: MasterPlaybook['color'], lastUci?: string | null) => void
  onPlayOut: (fen: string, title: string, lastUci?: string | null) => void
  courseFor: (playbook: MasterPlaybook) => CourseLink | null
  /** Which playbooks have their chapters open; kept here so a lesson can come back to them. */
  browsing: ReadonlySet<string>
  onBrowse: (playbookId: string, open: boolean) => void
  /** Drills a playbook's repeated mistakes on the board, in the order given. */
  onDrillFixes: (playbook: MasterPlaybook, fixes: ConcreteOpeningFix[]) => void
  username: string
}

/** A study FEN may stop after the en-passant field; the board wants all six. */
export function fullFen(fen: string) {
  return fen.trim().split(/\s+/).length >= 6 ? fen.trim() : `${fen.trim()} 0 1`
}

/**
 * The chapters of a course one playbook trains. Several playbooks share a
 * course (the Scotch and the Italian are chapters of one Black repertoire), and
 * each names its own by position. No positions, or none that the course has,
 * means the whole course: a playbook is never left with nothing to train.
 */
export function scopedChapters(
  course: StudyCourseDetail,
  chapters?: number[],
): StudyCourseChapter[] {
  if (!chapters || chapters.length === 0) return course.chapters
  const wanted = new Set(chapters)
  const found = course.chapters.filter((chapter) => wanted.has(chapter.position))
  return found.length > 0 ? found : course.chapters
}

/** Every line of the chapters a playbook trains, in course order. */
export function scopedLines(course: StudyCourseDetail, chapters?: number[]): StudyCourseLine[] {
  return scopedChapters(course, chapters).flatMap((chapter) => chapter.lines)
}

/**
 * A course's counts as one playbook should show them: its own chapters' lines,
 * moves known and moves due once the course has been read, and the whole
 * course's until then or when the playbook trains all of it.
 */
export function scopedSummary(
  summary: StudyCourseSummary,
  detail: StudyCourseDetail | undefined,
  chapters?: number[],
): StudyCourseSummary {
  if (!detail || !chapters || chapters.length === 0) return summary
  const own = scopedChapters(detail, chapters)
  if (own.length === detail.chapters.length) return summary
  const lines = own.flatMap((chapter) => chapter.lines)
  const sum = (count: (line: StudyCourseLine) => number) =>
    lines.reduce((total, line) => total + count(line), 0)
  return {
    ...summary,
    chapter_count: own.length,
    line_count: lines.length,
    your_moves: sum((line) => line.your_moves),
    known_moves: sum((line) => line.known_moves),
    due_moves: sum((line) => line.due_moves),
  }
}

/**
 * The line "Start learning" opens: the first one never learned, else the first
 * with moves due, else the first still being learned, else the first.
 */
export function firstLessonLine(lines: StudyCourseLine[]): StudyCourseLine | undefined {
  return (
    lines.find((line) => line.status === 'new') ??
    lines.find((line) => line.due_moves > 0) ??
    lines.find((line) => line.status !== 'mastered') ??
    lines[0]
  )
}

/** What "Practice" plays: every line with moves due, else every line already learned. */
export function practiceQueue(lines: StudyCourseLine[]): StudyCourseLine[] {
  const due = lines.filter((line) => line.due_moves > 0)
  if (due.length > 0) return due
  const learned = lines.filter((line) => line.status !== 'new')
  if (learned.length > 0) return learned
  return lines.slice(0, 1)
}

const pickLearn: LessonPick = (lines) => {
  const first = firstLessonLine(lines)
  return { queue: first ? [first] : [], mode: 'learn' }
}

const pickPractice: LessonPick = (lines) => ({ queue: practiceQueue(lines), mode: 'practice' })

function percent(known: number, total: number) {
  return total > 0 ? Math.round((known / total) * 100) : 0
}

function DueBadge({ summary }: { summary: StudyCourseSummary | undefined }) {
  if (!summary || summary.due_moves === 0) return null
  return (
    <span className="study-course-due">
      <Clock aria-hidden="true" size={11} />
      {summary.due_moves.toLocaleString()} due
    </span>
  )
}

function CourseProgress({ title, summary }: { title: string; summary: StudyCourseSummary }) {
  const value = percent(summary.known_moves, summary.your_moves)
  return (
    <>
      <div
        aria-label={`${title}: ${summary.known_moves} of ${summary.your_moves} moves known`}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={value}
        className="study-course-meter"
        role="progressbar"
      >
        <span className="study-course-meter__fill" style={{ width: `${value}%` }} />
      </div>
      <span className="muted study-course__meta">
        {summary.known_moves.toLocaleString()} / {summary.your_moves.toLocaleString()} moves known,{' '}
        {summary.line_count.toLocaleString()} lines
        {summary.due_moves > 0 ? `, ${summary.due_moves.toLocaleString()} due` : ''}
      </span>
    </>
  )
}

/** Every chapter and line the playbook trains in its course, each one a lesson to start. */
function ChapterBrowser({
  username,
  link,
  chapters,
}: {
  username: string
  link: CourseLink
  /** The playbook's own chapters, by position. Left out: the whole course. */
  chapters?: number[]
}) {
  const detail = useStudyCourse(username, link.summary?.id ?? null)
  const [openChapter, setOpenChapter] = useState<number | null>(null)

  if (!link.summary || (detail.isLoading && !detail.data)) return <PanelSkeleton rows={3} />
  if (detail.error || !detail.data) {
    return (
      <PanelError
        error={detail.error ?? new Error('Course unavailable')}
        onRetry={() => void detail.refetch()}
        what="the chapters"
      />
    )
  }
  const own = scopedChapters(detail.data, chapters)
  const shown = openChapter ?? own[0]?.id ?? null
  if (own.length === 0) {
    return <p className="muted">This course has no lines to train yet.</p>
  }
  return (
    <div className="study-chapters">
      {own.map((chapter) => {
        const open = shown === chapter.id
        const chapterDue = chapter.lines.reduce((sum, line) => sum + line.due_moves, 0)
        return (
          <article className={`study-card${open ? ' study-card--open' : ''}`} key={chapter.id}>
            <button
              aria-expanded={open}
              className="study-card__toggle"
              onClick={() => setOpenChapter(open ? -1 : chapter.id)}
              type="button"
            >
              <span className="study-card__rank">{chapter.position}</span>
              <div className="study-card__head">
                <strong>{chapter.title}</strong>
                <span className="muted study-card__evidence">
                  {plural(chapter.lines.length, 'line')}
                  {chapterDue > 0 ? `, ${plural(chapterDue, 'move')} due` : ''}
                </span>
              </div>
              <span aria-hidden="true" className="study-card__chevron">
                {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              </span>
            </button>
            {open ? (
              <div className="study-card__body">
                <ul className="study-lines">
                  {chapter.lines.map((line) => (
                    <li className="study-line" key={line.id}>
                      <div className="study-line__text">
                        <span className="study-line__title">{line.title}</span>
                        <span className="study-line__meta">
                          <span className="study-line-status" data-status={line.status}>
                            {STATUS_LABELS[line.status]}
                          </span>
                          <span className="muted">
                            {line.known_moves.toLocaleString()} / {line.your_moves.toLocaleString()}{' '}
                            moves
                          </span>
                        </span>
                      </div>
                      <div className="study-line__actions">
                        <Button
                          aria-label={`Learn ${line.title}`}
                          disabled={link.busy}
                          onClick={() => link.onLesson(() => ({ queue: [line], mode: 'learn' }))}
                          type="button"
                          variant={line.status === 'new' ? 'primary' : 'default'}
                        >
                          <GraduationCap aria-hidden="true" size={14} /> Learn
                        </Button>
                        <Button
                          aria-label={`Practice ${line.title}`}
                          disabled={link.busy}
                          onClick={() => link.onLesson(() => ({ queue: [line], mode: 'practice' }))}
                          type="button"
                          variant={line.status === 'new' ? 'default' : 'primary'}
                        >
                          <Play aria-hidden="true" size={14} /> Practice
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </article>
        )
      })}
    </div>
  )
}

/** What the playbook's Listen button reads: its summary, then its core ideas, cut to fit one clip. */
export function playbookSpeech(playbook: MasterPlaybook): string {
  const ideas = playbook.core_ideas.length
    ? ` Core ideas. ${playbook.core_ideas.map((idea) => idea.trim().replace(/([^.!?])$/, '$1.')).join(' ')}`
    : ''
  return capSpeechText(`${playbook.title}. ${playbook.summary}${ideas}`)
}

function PlaybookReader({
  playbook,
  concreteFixes,
  summary,
  onLoadBoard,
  onPlayOut,
  courseFor,
  browsing: browsingIds,
  onBrowse,
  onDrillFixes,
  username,
}: BoardHandlers & {
  playbook: MasterPlaybook
  concreteFixes?: ConcreteOpeningFix[]
  /** The course's counts for this playbook's own chapters, once the player has the course. */
  summary?: StudyCourseSummary
}) {
  const link = courseFor(playbook)
  const browsing = browsingIds.has(playbook.id)
  const due = summary?.due_moves ?? 0
  // The mistakes that can be asked on the board, in the order the card lists them.
  const drillable = useMemo(
    () => drillableFixes(concreteFixes ?? []).map((entry) => entry.fix),
    [concreteFixes],
  )
  const speech = playbookSpeech(playbook)
  const side = playbook.color === 'both' ? undefined : playbook.color

  // The card is open: fetch its voice now, so Listen starts at once.
  useEffect(() => {
    void prefetchSpeech(speech, side ? { side } : undefined)
  }, [speech, side])

  return (
    <div className="study-playbook">
      <div className="study-playbook__lead">
        <p className="study-playbook__summary">{playbook.summary}</p>
        <SpeakButton id={`playbook:${playbook.id}`} label="Listen" side={side} text={speech} />
      </div>

      <div className="study-playbook__meta">
        <span className="study-chip">{playbook.structure_name}</span>
        <span className="study-chip">{playbook.level}</span>
        {playbook.color !== 'both' ? (
          <span className="study-chip">{playbook.color === 'white' ? 'As White' : 'As Black'}</span>
        ) : null}
      </div>

      {summary ? <CourseProgress summary={summary} title={playbook.title} /> : null}

      {link || playbook.tabiya_fen ? (
        <div className="study-playbook__actions">
          {link ? (
            <>
              <Button
                disabled={link.busy}
                onClick={() => link.onLesson(pickLearn)}
                type="button"
                variant="primary"
              >
                <GraduationCap aria-hidden="true" size={14} />
                {link.busy ? 'Setting up...' : 'Start learning'}
              </Button>
              <Button
                disabled={link.busy}
                onClick={() => link.onLesson(pickPractice)}
                type="button"
              >
                <Play aria-hidden="true" size={14} />
                {due > 0 ? `Review due (${due.toLocaleString()})` : 'Practice'}
              </Button>
            </>
          ) : null}
          {playbook.tabiya_fen ? (
            <>
              <Button
                onClick={() => onPlayOut(playbook.tabiya_fen!, playbook.title)}
                type="button"
                variant={link ? 'default' : 'primary'}
              >
                <Swords aria-hidden="true" size={14} />
                Play it out vs Stockfish
              </Button>
              <Button
                onClick={() => onLoadBoard(playbook.tabiya_fen!, playbook.color)}
                type="button"
                variant="ghost"
              >
                <Microscope aria-hidden="true" size={14} />
                Analyze position
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {link?.error ? (
        <p className="study-trainer__error" role="alert">
          {link.error}
        </p>
      ) : null}

      {link ? (
        <div className="study-block">
          <button
            aria-expanded={browsing}
            className="study-block__title study-block__toggle"
            onClick={() => {
              if (!browsing && !link.summary) link.onEnsure()
              onBrowse(playbook.id, !browsing)
            }}
            type="button"
          >
            <ListTree aria-hidden="true" size={14} />
            Browse chapters &amp; lines
            {browsing ? (
              <ChevronDown aria-hidden="true" size={14} />
            ) : (
              <ChevronRight aria-hidden="true" size={14} />
            )}
          </button>
          {browsing ? (
            <ChapterBrowser chapters={playbook.course_chapters} link={link} username={username} />
          ) : null}
        </div>
      ) : null}
      {playbook.tabiya_label ? (
        <p className="muted study-playbook__tabiya">{playbook.tabiya_label}</p>
      ) : null}

      {concreteFixes && concreteFixes.length > 0 ? (
        <div className="study-block study-block--fixes">
          <div className="study-block__head">
            <h4 className="study-block__title">
              <Target aria-hidden="true" size={14} />
              Repeated mistakes from your games
            </h4>
            {drillable.length > 0 ? (
              <Button
                onClick={() => onDrillFixes(playbook, drillable)}
                type="button"
                variant="primary"
              >
                <Play aria-hidden="true" size={14} />
                Drill your mistakes
              </Button>
            ) : null}
          </div>
          <ul className="study-list">
            {concreteFixes.map((fix) => {
              const order = drillable.indexOf(fix)
              return (
                <li className="study-fix-row" key={`${fix.fen}-${fix.played_san}`}>
                  <span className="study-fix-row__text">
                    <strong>{fix.opening_name || 'Your line'}:</strong> played{' '}
                    <code>{fix.played_san}</code> {fix.occurrences}x (avg -{fix.average_loss_cp}{' '}
                    cp). Switch to <code>{fix.best_san}</code>.
                  </span>
                  <span className="study-fix-row__actions">
                    {order >= 0 ? (
                      <Button
                        aria-label={`Drill the ${fix.played_san} mistake`}
                        // This mistake first, then the rest in the card's order.
                        onClick={() =>
                          onDrillFixes(playbook, [
                            ...drillable.slice(order),
                            ...drillable.slice(0, order),
                          ])
                        }
                        type="button"
                      >
                        Drill
                      </Button>
                    ) : null}
                    <Button
                      onClick={() => onLoadBoard(fix.fen, playbook.color, fix.last_move_uci)}
                      type="button"
                      variant="ghost"
                    >
                      Inspect
                    </Button>
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      <div className="study-block">
        <h4 className="study-block__title">
          <Sparkles aria-hidden="true" size={14} />
          Grandmaster core ideas
        </h4>
        <ul className="study-list">
          {playbook.core_ideas.map((idea) => (
            <li key={idea}>{idea}</li>
          ))}
        </ul>
      </div>

      {playbook.white_plans.length > 0 || playbook.black_plans.length > 0 ? (
        <div className="study-plans-grid">
          {playbook.white_plans.length > 0 ? (
            <div className="study-block">
              <h4 className="study-block__title">White&apos;s plans</h4>
              <ul className="study-list">
                {playbook.white_plans.map((plan) => (
                  <li key={plan}>{plan}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {playbook.black_plans.length > 0 ? (
            <div className="study-block">
              <h4 className="study-block__title">Black&apos;s plans</h4>
              <ul className="study-list">
                {playbook.black_plans.map((plan) => (
                  <li key={plan}>{plan}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {playbook.key_breaks.length > 0 ? (
        <div className="study-block">
          <h4 className="study-block__title">Key pawn breaks</h4>
          <ul className="study-list">
            {playbook.key_breaks.map((brk) => (
              <li key={brk}>{brk}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {playbook.piece_guide.length > 0 ? (
        <div className="study-block">
          <h4 className="study-block__title">Piece placement &amp; trades</h4>
          <ul className="study-list">
            {playbook.piece_guide.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {playbook.checklist.length > 0 ? (
        <div className="study-block">
          <h4 className="study-block__title">
            <CheckCircle2 aria-hidden="true" size={14} />
            Over-the-board checklist
          </h4>
          <ul className="study-list">
            {playbook.checklist.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {playbook.common_traps.length > 0 ? (
        <div className="study-block">
          <h4 className="study-block__title">
            <ShieldAlert aria-hidden="true" size={14} />
            Common pitfalls to avoid
          </h4>
          <ul className="study-list">
            {playbook.common_traps.map((trap) => (
              <li key={trap}>{trap}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {playbook.courses.length > 0 ? (
        <div className="study-block">
          <h4 className="study-block__title">
            <GraduationCap aria-hidden="true" size={14} />
            Recommended courses (Chess.com Premium &amp; free)
          </h4>
          <div className="study-resources">
            {playbook.courses.map((course) => {
              const isInternal = course.url.startsWith('#')
              return (
                <div className="study-resource" key={`${course.platform}-${course.title}`}>
                  <div className="study-resource__head">
                    <strong>{course.title}</strong>
                    <span
                      className={`study-badge ${
                        course.source === 'chesscom_premium'
                          ? 'study-badge--premium'
                          : 'study-badge--free'
                      }`}
                    >
                      {course.source === 'chesscom_premium' ? (
                        <Crown aria-hidden="true" size={11} />
                      ) : null}
                      {course.platform}
                    </span>
                  </div>
                  <span className="muted study-resource__meta">
                    {course.author} ({course.level})
                  </span>
                  <p className="study-resource__why">{course.why}</p>
                  {isInternal ? (
                    <button
                      className="study-resource__link"
                      onClick={() => revealSection(course.url.slice(1))}
                      type="button"
                    >
                      Open in ChessGod
                    </button>
                  ) : (
                    <a
                      className="study-resource__link"
                      href={course.url}
                      rel="noreferrer"
                      target="_blank"
                    >
                      Open resource
                      <ExternalLink aria-hidden="true" size={12} />
                    </a>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      {playbook.books.length > 0 ? (
        <div className="study-block">
          <h4 className="study-block__title">
            <BookOpen aria-hidden="true" size={14} />
            Master books for deeper study
          </h4>
          <ul className="study-books">
            {playbook.books.map((book) => (
              <li key={book.title}>
                <strong>{book.title}</strong> <span className="muted">by {book.author}</span>
                <p className="muted">{book.focus}</p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/** The side the player has an opening as: the server's count, else the playbook's own. */
export function recommendationColor(item: StudyRecommendation): MasterPlaybook['color'] {
  return item.color ?? item.playbook.color
}

/** The openings for one side. A playbook for both sides belongs to each. */
export function openingsFor(
  items: StudyRecommendation[],
  side: OpeningSide,
): StudyRecommendation[] {
  if (side === 'all') return items
  return items.filter((item) => {
    const color = recommendationColor(item)
    return color === side || color === 'both'
  })
}

function PlaybookCard({
  playbook,
  expanded,
  onToggle,
  rank,
  recommendation,
  handlers,
}: {
  playbook: MasterPlaybook
  expanded: boolean
  onToggle: () => void
  rank?: number
  recommendation?: StudyRecommendation
  handlers: BoardHandlers
}) {
  const link = handlers.courseFor(playbook)
  const side = recommendation ? recommendationColor(recommendation) : playbook.color
  const games = recommendation?.games ?? 0
  const scope = playbook.course_chapters
  const scoped = Boolean(scope?.length) && link?.summary != null
  // A playbook with chapters of its own counts those, not the whole shared
  // course. An open card reads the course for it; a closed one uses what is cached.
  const detail = useQuery({
    ...courseQueryOptions(handlers.username, scoped ? (link?.summary?.id ?? null) : null),
    enabled: scoped && expanded,
  })
  const summary = link?.summary ? scopedSummary(link.summary, detail.data, scope) : undefined
  return (
    <article className={`study-card${expanded ? ' study-card--open' : ''}`}>
      <button
        aria-expanded={expanded}
        className="study-card__toggle"
        onClick={onToggle}
        type="button"
      >
        {rank != null ? <span className="study-card__rank">#{rank}</span> : null}
        <div className="study-card__head">
          <div className="study-card__title-row">
            <strong>{playbook.title}</strong>
            <span className="study-chip">{CATEGORY_LABELS[playbook.category]}</span>
            {playbook.category === 'opening' && side !== 'both' ? (
              <span className="study-chip">{side === 'white' ? 'White' : 'Black'}</span>
            ) : null}
            <DueBadge summary={summary} />
          </div>
          {recommendation ? (
            <>
              <span className="study-card__reason">{recommendation.reason}</span>
              <span className="muted study-card__evidence">{recommendation.evidence}</span>
              {games > 0 ? (
                <div className="study-card__record">
                  <ResultBar
                    draws={recommendation.draws ?? 0}
                    losses={recommendation.losses ?? 0}
                    wins={recommendation.wins ?? 0}
                  />
                  <span className="muted">
                    {games.toLocaleString()} {games === 1 ? 'game' : 'games'}
                  </span>
                </div>
              ) : null}
              <div className="study-card__metrics">
                <span>
                  {recommendation.metric_label}: <strong>{recommendation.current_value}</strong>
                </span>
                <span className="muted">Target: {recommendation.target_value}</span>
              </div>
            </>
          ) : (
            <span className="muted study-card__evidence">{playbook.subtitle}</span>
          )}
        </div>
        <span aria-hidden="true" className="study-card__chevron">
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </span>
      </button>
      {expanded ? (
        <div className="study-card__body">
          <PlaybookReader
            {...handlers}
            concreteFixes={recommendation?.concrete_fixes}
            playbook={playbook}
            summary={summary}
          />
        </div>
      ) : null}
    </article>
  )
}

type GuideView = 'openings' | 'mastery' | 'library'
type OpeningSide = 'all' | 'white' | 'black'

const OPENING_SIDES: { id: OpeningSide; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'white', label: 'White' },
  { id: 'black', label: 'Black' },
]

/**
 * Playbooks, openings first: every opening the player plays, by colour, with
 * their record and the mistakes they repeat in it; then the playbooks for the
 * rest of the game; then the whole library. Each one is a guide to read and,
 * when it has one, a course to train move by move on the board without leaving
 * the card.
 */
export function StudyGuide({
  username,
  timeClass,
  onBeginDrill,
  onPlayOut,
  onOpenExplore,
}: {
  username: string
  timeClass: string | null
  /** Clears a loaded game or opening before a lesson or a position takes the board. */
  onBeginDrill?: () => void
  onPlayOut?: PlayOut
  onOpenExplore?: (section: string) => void
}) {
  const { data, isLoading, error, refetch } = useStudyGuide({ username, timeClass })
  const courses = useStudyCourses(username)
  const importer = useImportStudyCourse(username)
  const queryClient = useQueryClient()
  // Null until a tab is chosen: the default depends on what the player has.
  const [view, setView] = useState<GuideView | null>(null)
  const [sideFilter, setSideFilter] = useState<OpeningSide>('all')
  const [categoryFilter, setCategoryFilter] = useState<'all' | MasterPlaybook['category']>('all')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [lesson, setLesson] = useState<Lesson | null>(null)
  const [fixDrill, setFixDrill] = useState<FixDrill | null>(null)
  const [browsing, setBrowsing] = useState<ReadonlySet<string>>(() => new Set())
  const [busyPreset, setBusyPreset] = useState<string | null>(null)
  const [courseError, setCourseError] = useState<{ presetId: string; message: string } | null>(null)
  const lessonRequest = useRef<AbortController | null>(null)
  const { playOut } = useStartSparring(username, () => {})
  const lessonDetail = useStudyCourse(username, lesson?.courseId ?? null)

  // Nothing read from a playbook carries on past a change of tab or leaving Playbooks.
  useEffect(
    () => () => {
      lessonRequest.current?.abort()
      stopSpeech()
    },
    [],
  )
  useEffect(() => {
    stopSpeech()
  }, [view, categoryFilter, sideFilter])

  const byPreset = useMemo(() => {
    const found = new Map<string, StudyCourseSummary>()
    for (const course of courses.data?.courses ?? []) {
      if (course.source_type === 'builtin' && course.source_ref) {
        found.set(course.source_ref, course)
      }
    }
    return found
  }, [courses.data])

  function openExplore(section: string) {
    if (onOpenExplore) onOpenExplore(section)
    else window.dispatchEvent(new CustomEvent(OPEN_EXPLORE_EVENT, { detail: { section } }))
  }

  function handleLoadBoard(
    fen: string,
    color: MasterPlaybook['color'],
    lastUci: string | null = null,
  ) {
    onBeginDrill?.()
    const app = useAppStore.getState()
    app.loadPosition(fullFen(fen), lastUci)
    if (color === 'white' || color === 'black') {
      app.alignBoardToUserColor(color)
    }
    openExplore('explore-engine')
  }

  function handlePlayOut(fen: string, title: string, lastUci: string | null = null) {
    sendPlayOut({ fen: fullFen(fen), lastUci, origin: `Playbook: ${title}` })
  }

  function sendPlayOut(position: { fen: string; lastUci: string | null; origin?: string }) {
    if (onPlayOut) {
      onPlayOut(position)
    } else {
      playOut(position)
      openExplore('explore-sparring')
    }
  }

  /** The player's copy of a built-in course, added first when they have none. */
  async function ensureCourse(presetId: string): Promise<StudyCourseDetail> {
    const owned = byPreset.get(presetId)
    if (!owned) return importer.mutateAsync({ preset_id: presetId })
    return queryClient.fetchQuery(courseQueryOptions(username, owned.id))
  }

  /** Starts a lesson from the playbook's own chapters of the course, adding the course first. */
  async function prepare(presetId: string, pick?: LessonPick, chapters?: number[]) {
    if (lessonRequest.current) return
    const request = new AbortController()
    lessonRequest.current = request
    setBusyPreset(presetId)
    setCourseError(null)
    try {
      const course = await ensureCourse(presetId)
      if (request.signal.aborted || !pick) return
      const { queue, mode } = pick(scopedLines(course, chapters))
      if (queue.length === 0) {
        setCourseError({ presetId, message: 'This course has no lines to train yet.' })
        return
      }
      onBeginDrill?.()
      setLesson({
        courseId: course.id,
        courseTitle: course.title,
        color: course.color,
        queue,
        at: 0,
        mode,
        run: 0,
        chapters,
      })
    } catch (failure) {
      if (request.signal.aborted) return
      setCourseError({
        presetId,
        message: getApiErrorMessage(failure, 'The course could not be opened.'),
      })
    } finally {
      lessonRequest.current = null
      if (!request.signal.aborted) setBusyPreset(null)
    }
  }

  function closeTrainer() {
    useReviewBoard.getState().hide()
    setLesson(null)
    setFixDrill(null)
  }

  function courseFor(playbook: MasterPlaybook): CourseLink | null {
    const presetId = playbook.course_preset_id
    if (!presetId) return null
    return {
      summary: byPreset.get(presetId),
      busy: busyPreset === presetId,
      error: courseError?.presetId === presetId ? courseError.message : null,
      onLesson: (pick) => void prepare(presetId, pick, playbook.course_chapters),
      onEnsure: () => void prepare(presetId),
    }
  }

  function nextStep(current: Lesson): StudyNextStep | null {
    const line = current.queue[current.at]
    if (current.at + 1 < current.queue.length) {
      return {
        label: current.mode === 'practice' ? 'Next due line' : 'Next line',
        onSelect: () => setLesson({ ...current, at: current.at + 1, run: current.run + 1 }),
      }
    }
    // Only the playbook's own chapters: the next line is never another opening's.
    const lines = lessonDetail.data
      ? scopedLines(lessonDetail.data, current.chapters)
      : current.queue
    const due = lines.find((other) => other.due_moves > 0 && other.id !== line.id)
    if (due) {
      return {
        label: 'Next due line',
        onSelect: () =>
          setLesson({ ...current, queue: [due], at: 0, mode: 'practice', run: current.run + 1 }),
      }
    }
    const position = lines.findIndex((other) => other.id === line.id)
    const following = position >= 0 ? lines[position + 1] : undefined
    if (!following) return null
    return {
      label: 'Next line',
      onSelect: () =>
        setLesson({
          ...current,
          queue: [following],
          at: 0,
          mode: following.status === 'new' ? 'learn' : 'practice',
          run: current.run + 1,
        }),
    }
  }

  if (lesson) {
    // The course as it stands now: the queue was read when the lesson began, and
    // the moves learned since decide where the next line starts.
    const queued = lesson.queue[lesson.at]
    const line =
      (lessonDetail.data &&
        scopedLines(lessonDetail.data).find((candidate) => candidate.id === queued.id)) ||
      queued
    return (
      <div className="study-guide">
        <StudyCourseTrainer
          backLabel="Back to Playbooks"
          color={lesson.color}
          courseId={lesson.courseId}
          courseTitle={lesson.courseTitle}
          key={`${line.id}:${lesson.mode}:${lesson.run}`}
          line={line}
          mode={lesson.mode}
          next={nextStep(lesson)}
          onClose={closeTrainer}
          onPlayOut={sendPlayOut}
          onPracticeAgain={() => setLesson({ ...lesson, mode: 'practice', run: lesson.run + 1 })}
          username={username}
        />
      </div>
    )
  }

  if (fixDrill) {
    return (
      <div className="study-guide">
        <StudyFixTrainer
          color={fixDrill.color}
          fixes={fixDrill.fixes}
          key={fixDrill.run}
          onClose={closeTrainer}
          onPlayOut={sendPlayOut}
          title={fixDrill.title}
        />
      </div>
    )
  }

  if (isLoading && !data) {
    return <PanelSkeleton rows={5} />
  }

  if (error || !data) {
    return (
      <PanelError
        error={error ?? new Error('Study Guide data unavailable')}
        onRetry={() => void refetch()}
        what="your Study Guide"
      />
    )
  }

  const handlers: BoardHandlers = {
    onLoadBoard: handleLoadBoard,
    onPlayOut: handlePlayOut,
    courseFor,
    browsing,
    onBrowse: (playbookId, open) =>
      setBrowsing((current) => {
        const next = new Set(current)
        if (open) next.add(playbookId)
        else next.delete(playbookId)
        return next
      }),
    onDrillFixes: (playbook, fixes) => {
      if (fixes.length === 0) return
      onBeginDrill?.()
      setFixDrill((current) => ({
        title: playbook.title,
        color: playbook.color,
        fixes,
        run: (current?.run ?? 0) + 1,
      }))
    },
    username,
  }
  // A server that predates the split sends one list; the category splits it.
  const yourOpenings =
    data.your_openings ?? data.recommended.filter((item) => item.playbook.category === 'opening')
  const masterySkills =
    data.mastery_skills ?? data.recommended.filter((item) => item.playbook.category !== 'opening')
  // Openings first. Only a player with none starts on the rest of the game.
  const activeView: GuideView =
    view ?? (yourOpenings.length === 0 && masterySkills.length > 0 ? 'mastery' : 'openings')
  const shownOpenings = openingsFor(yourOpenings, sideFilter)
  const filteredCatalog =
    categoryFilter === 'all'
      ? data.catalog
      : data.catalog.filter((pb) => pb.category === categoryFilter)

  // A new tab or filter opens on its own first card, not on one left open elsewhere.
  function chooseView(next: GuideView) {
    setView(next)
    setExpandedId(null)
  }

  /** A list of playbooks matched to the player, its first card open until another is chosen. */
  function recommendationCards(items: StudyRecommendation[]) {
    const first = items[0]?.playbook_id ?? null
    const open = expandedId ?? first
    return (
      <div className="study-cards">
        {items.map((item, idx) => (
          <PlaybookCard
            expanded={open === item.playbook_id}
            handlers={handlers}
            key={item.playbook_id}
            onToggle={() =>
              setExpandedId((current) =>
                (current ?? first) === item.playbook_id ? '' : item.playbook_id,
              )
            }
            playbook={item.playbook}
            rank={idx + 1}
            recommendation={item}
          />
        ))}
      </div>
    )
  }

  const tabs: { id: GuideView; label: string }[] = [
    { id: 'openings', label: `Your Openings (${yourOpenings.length})` },
    { id: 'mastery', label: `Middlegame & Endgames (${masterySkills.length})` },
    { id: 'library', label: `All Playbooks (${data.catalog.length})` },
  ]

  return (
    <div className="study-guide">
      <div className="study-guide__intro">
        <div className="study-guide__headline">
          <strong>Playbooks for the Openings You Play</strong>
          <span className="muted">
            {data.player_snapshot.latest_rating
              ? `Rated ${data.player_snapshot.latest_rating}`
              : 'Your library'}
            {data.player_snapshot.analyzed_decisions > 0
              ? ` - ${data.player_snapshot.analyzed_decisions.toLocaleString()} analyzed decisions`
              : ''}
            {data.player_snapshot.biggest_phase && data.player_snapshot.biggest_phase_share != null
              ? ` - ${Math.round(data.player_snapshot.biggest_phase_share * 100)}% of loss in ${data.player_snapshot.biggest_phase}`
              : ''}
          </span>
          <span className="muted">
            Start with your openings, one colour at a time. Start learning walks each line on the
            board, then Practice tests you from memory.
          </span>
        </div>

        <div aria-label="Study Guide view" className="study-tabs" role="group">
          {tabs.map((tab) => (
            <button
              aria-pressed={activeView === tab.id}
              className={`study-tabs__btn${activeView === tab.id ? ' study-tabs__btn--active' : ''}`}
              key={tab.id}
              onClick={() => chooseView(tab.id)}
              type="button"
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {activeView === 'openings' ? (
        <div className="study-library">
          <div aria-label="Opening colour" className="study-filters" role="group">
            {OPENING_SIDES.map((side) => (
              <button
                aria-pressed={sideFilter === side.id}
                className={`study-chip-btn${sideFilter === side.id ? ' study-chip-btn--active' : ''}`}
                key={side.id}
                onClick={() => {
                  setSideFilter(side.id)
                  setExpandedId(null)
                }}
                type="button"
              >
                {side.label} ({openingsFor(yourOpenings, side.id).length})
              </button>
            ))}
          </div>
          {shownOpenings.length > 0 ? (
            recommendationCards(shownOpenings)
          ) : yourOpenings.length > 0 ? (
            <p className="muted">
              No opening playbook matches your games as {sideFilter === 'white' ? 'White' : 'Black'}{' '}
              yet.
            </p>
          ) : (
            <p className="muted">
              No opening playbook matches your games yet. Import and analyze more games, or browse
              All Playbooks above.
            </p>
          )}
        </div>
      ) : activeView === 'mastery' ? (
        masterySkills.length > 0 ? (
          recommendationCards(masterySkills)
        ) : (
          <p className="muted">
            Nothing past the opening is matched to your games yet. Import and analyze more games, or
            browse All Playbooks above.
          </p>
        )
      ) : (
        <div className="study-library">
          <div aria-label="Playbook category" className="study-filters" role="group">
            {(
              ['all', 'opening', 'middlegame', 'tactics', 'defense', 'endgame', 'habits'] as const
            ).map((cat) => (
              <button
                aria-pressed={categoryFilter === cat}
                className={`study-chip-btn${categoryFilter === cat ? ' study-chip-btn--active' : ''}`}
                key={cat}
                onClick={() => setCategoryFilter(cat)}
                type="button"
              >
                {cat === 'all' ? 'All' : CATEGORY_LABELS[cat]}
              </button>
            ))}
          </div>
          <div className="study-cards">
            {filteredCatalog.map((pb) => (
              <PlaybookCard
                expanded={expandedId === pb.id}
                handlers={handlers}
                key={pb.id}
                onToggle={() => setExpandedId((cur) => (cur === pb.id ? '' : pb.id))}
                playbook={pb}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
