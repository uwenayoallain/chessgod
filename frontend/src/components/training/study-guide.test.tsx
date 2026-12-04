// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Chess } from 'chess.js'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { finalPosition, moveLabels, resumeIndex } from '@/components/training/study-course-trainer'
import { drillableFixes } from '@/components/training/study-fix-trainer'
import {
  firstLessonLine,
  fullFen,
  practiceQueue,
  scopedChapters,
  scopedLines,
  scopedSummary,
  StudyGuide,
} from '@/components/training/study-guide'
import type {
  ConcreteOpeningFix,
  MasterPlaybook,
  StudyCourseDetail,
  StudyCourseLine,
  StudyCoursesListResponse,
  StudyGuideResponse,
} from '@/lib/training/study-types'
import { play } from '@/lib/sound'
import { clearSpeechCache, getSpeechState, stopSpeech } from '@/lib/speech'
import { useAppStore } from '@/store/app-store'
import { useReviewBoard } from '@/store/review-board'

const { get, post, del } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: { get, post, delete: del } }))
vi.mock('@/lib/sound', () => ({ play: vi.fn() }))

const mockApplyReward = vi.fn()
vi.mock('@/hooks/use-training', () => ({ useApplyReward: () => mockApplyReward }))

const mockPlayOut = vi.fn()
vi.mock('@/hooks/use-sparring', () => ({
  useStartSparring: () => ({ playOut: mockPlayOut }),
}))

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -'
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -'
const AFTER_E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -'
const SCOTCH = 'r1bqkbnr/pppp1ppp/8/8/3QP3/8/PPP2PPP/RNB1KB1R b KQkq -'

const line: StudyCourseLine = {
  id: 'line-1',
  title: 'Italian: main line',
  start_fen: START,
  moves: [
    {
      ply: 1,
      fen: START,
      san: 'e4',
      uci: 'e2e4',
      side: 'you',
      comment: 'Take the centre.',
      arrows: [{ from: 'd2', to: 'd4', color: 'blue' }],
      highlights: [{ square: 'e5', color: 'red' }],
    },
    {
      ply: 2,
      fen: AFTER_E4,
      san: 'e5',
      uci: 'e7e5',
      side: 'opponent',
      comment: 'Black mirrors.',
      arrows: [],
      highlights: [],
    },
    {
      ply: 3,
      fen: AFTER_E5,
      san: 'Nf3',
      uci: 'g1f3',
      side: 'you',
      comment: 'Attack e5.',
      arrows: [{ from: 'f3', to: 'e5', color: 'red' }],
      highlights: [],
    },
  ],
  your_moves: 2,
  known_moves: 1,
  due_moves: 1,
  status: 'due',
}

/** The player's copy of the Open Games course: one line, one move due. */
const openGamesCourse: StudyCourseDetail = {
  id: 7,
  title: 'Open Games Starter',
  color: 'white',
  source_type: 'builtin',
  source_ref: 'open-games',
  description: 'Annotated 1.e4 e5 lines.',
  chapter_count: 1,
  line_count: 1,
  your_moves: 2,
  known_moves: 1,
  due_moves: 1,
  created_at: '2026-11-20T10:00:00Z',
  chapters: [{ id: 1, position: 1, title: 'Italian Game', start_fen: START, lines: [line] }],
}

/** The Scotch course, not added yet: Start learning adds it first. */
const scotchCourse: StudyCourseDetail = {
  ...openGamesCourse,
  id: 11,
  title: 'Scotch Defense Pack',
  source_ref: 'scotch-defense',
  known_moves: 0,
  due_moves: 0,
  chapters: [
    {
      id: 2,
      position: 1,
      title: 'Meeting 4.Nxd4',
      start_fen: START,
      lines: [
        {
          ...line,
          id: 'scotch-1',
          title: 'Scotch: 5...Qf6',
          known_moves: 0,
          due_moves: 0,
          status: 'new',
        },
      ],
    },
  ],
}

const listing: StudyCoursesListResponse = {
  courses: [openGamesCourse],
  presets: [],
}

const openGames: MasterPlaybook = {
  id: 'open_games',
  category: 'opening',
  title: 'Open Games for White',
  subtitle: 'Italian and Scotch ideas',
  color: 'white',
  structure_name: 'Open centre',
  level: '1200-1800',
  tabiya_fen: null,
  tabiya_label: null,
  summary: 'Fast development and central control.',
  core_ideas: ['Develop toward the centre.'],
  white_plans: [],
  black_plans: [],
  key_breaks: [],
  piece_guide: [],
  checklist: [],
  common_traps: [],
  eco_prefixes: ['C50'],
  opening_keywords: ['italian'],
  books: [],
  courses: [],
  course_preset_id: 'open-games',
}

const mockGuide: StudyGuideResponse = {
  username: 'saint_uwe',
  time_class: 'rapid_blitz',
  player_snapshot: {
    latest_rating: 1695,
    analyzed_decisions: 99088,
    total_decisions: 99474,
    biggest_phase: 'middlegame',
    biggest_phase_share: 0.688,
    top_focus: 'Middlegame Plans, Pawn Structures & Prophylaxis',
  },
  recommended: [
    {
      playbook_id: 'scotch_black',
      priority_score: 112.5,
      reason: 'Repeated opening blunder (Nf6 instead of Qf6 21x, avg -221 cp)',
      evidence: 'Last 12 months: 18 games (4W-2D-12L, 22.2% win / 66.7% loss).',
      metric_label: '12-month loss rate',
      current_value: '66.7%',
      target_value: 'Under 40%',
      trend: 'worsening',
      concrete_fixes: [
        {
          fen: 'r1bqkbnr/pppp1ppp/8/8/3QP3/8/PPP2PPP/RNB1KB1R b KQkq -',
          last_move_uci: 'd1d4',
          opening_name: 'Scotch Game',
          played_san: 'Nf6',
          best_san: 'Qf6',
          occurrences: 21,
          average_loss_cp: 221,
        },
      ],
      playbook: {
        id: 'scotch_black',
        category: 'opening',
        title: 'Neutralizing the Scotch Game (Black)',
        subtitle: 'Fix the 5.Qxd4 trap and counterattack cleanly',
        color: 'black',
        structure_name: 'Open Scotch Center',
        level: '1600-2100',
        tabiya_fen: 'r1bqkbnr/pppp1ppp/8/8/3QP3/8/PPP2PPP/RNB1KB1R b KQkq -',
        tabiya_label: 'Play 5...Qf6! instead of 5...Nf6?',
        summary: 'Active piece play cures the Scotch.',
        core_ideas: ['Play 4...Bc5 or 4...Nf6, or answer 5.Qxd4 with 5...Qf6!.'],
        white_plans: ['Push e5 and castle queenside.'],
        black_plans: ['Challenge d4 immediately and break with ...d5.'],
        key_breaks: ['Black: ...d7-d5'],
        piece_guide: ['Queen belongs on f6 to stop e5.'],
        checklist: ['Never play 5...Nf6? after 5.Qxd4.'],
        common_traps: ['Walking into 6.e5!.'],
        eco_prefixes: ['C45'],
        opening_keywords: ['scotch'],
        course_preset_id: 'scotch-defense',
        books: [
          {
            title: 'Playing 1.e4 e5',
            author: 'GM Nikolaos Ntirlis',
            focus: 'Anti-Scotch middlegame blueprints.',
            level: '1700-2200',
          },
        ],
        courses: [
          {
            title: 'Learn Every Chess Opening (Scotch Game Module)',
            author: 'Chess.com Lessons',
            platform: 'Chess.com Premium',
            source: 'chesscom_premium',
            why: 'Covers Scotch traps and Black counterplay.',
            url: 'https://www.chess.com/lessons',
            level: '1500-2000',
          },
        ],
      },
    },
  ],
  catalog: [openGames],
}

const middlegamePlans: MasterPlaybook = {
  ...openGames,
  id: 'middlegame_plans',
  category: 'middlegame',
  title: 'Middlegame Plans',
  subtitle: 'What to do when the opening is over',
  color: 'both',
  course_preset_id: null,
}

/** The answer of a server that splits the guide: two openings, one per colour, then the rest. */
const splitGuide: StudyGuideResponse = {
  ...mockGuide,
  your_openings: [
    { ...mockGuide.recommended[0], games: 18, wins: 4, draws: 2, losses: 12, color: 'black' },
    {
      ...mockGuide.recommended[0],
      playbook_id: 'open_games',
      reason: 'Your main weapon as White',
      evidence: 'Last 12 months: 40 games.',
      current_value: '30.0%',
      concrete_fixes: [],
      playbook: openGames,
      games: 40,
      wins: 22,
      draws: 6,
      losses: 12,
      color: 'white',
    },
  ],
  mastery_skills: [
    {
      ...mockGuide.recommended[0],
      playbook_id: 'middlegame_plans',
      reason: 'Most of your loss comes after move 10',
      evidence: '68.8% of winning chances lost in the middlegame.',
      concrete_fixes: [],
      playbook: middlegamePlans,
    },
  ],
  catalog: [openGames, middlegamePlans],
}

function serve(guide: StudyGuideResponse) {
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === '/api/study/guide'
          ? guide
          : url === '/api/study/courses'
            ? listing
            : url === '/api/study/courses/11'
              ? scotchCourse
              : openGamesCourse,
    }),
  )
}

/** One line of the shared course: the same moves under its own id, title and progress. */
function sharedLine(
  id: string,
  title: string,
  progress: Pick<StudyCourseLine, 'status' | 'known_moves' | 'due_moves'>,
): StudyCourseLine {
  return { ...line, id, title, ...progress }
}

/**
 * One Black course shared by three playbooks: the Scotch and the King's Gambit
 * come first, and the Italian playbook trains its third chapter alone.
 */
const sharedCourse: StudyCourseDetail = {
  ...openGamesCourse,
  id: 21,
  title: 'Black against 1.e4 e5',
  source_ref: 'scotch_kings_gambit_black',
  chapter_count: 3,
  line_count: 4,
  your_moves: 8,
  known_moves: 3,
  due_moves: 2,
  chapters: [
    {
      id: 31,
      position: 1,
      title: 'Scotch Game',
      start_fen: START,
      lines: [
        sharedLine('s-1', 'Scotch: 4...Bc5', { status: 'new', known_moves: 0, due_moves: 0 }),
      ],
    },
    {
      id: 32,
      position: 2,
      title: 'Kings Gambit',
      start_fen: START,
      lines: [
        sharedLine('kg-1', 'Kings Gambit: 2...exf4', {
          status: 'due',
          known_moves: 1,
          due_moves: 1,
        }),
      ],
    },
    {
      id: 33,
      position: 3,
      title: 'Italian Game',
      start_fen: START,
      lines: [
        sharedLine('it-1', 'Italian: 3...Bc5', { status: 'new', known_moves: 0, due_moves: 0 }),
        sharedLine('it-2', 'Italian: Two Knights', {
          status: 'due',
          known_moves: 2,
          due_moves: 1,
        }),
      ],
    },
  ],
}

const italianBlack: MasterPlaybook = {
  ...openGames,
  id: 'italian_black',
  title: 'Defending the Italian & Two Knights (Black)',
  subtitle: 'Meet 3.Bc4 with a plan',
  course_preset_id: 'scotch_kings_gambit_black',
  course_chapters: [3],
}

/** The guide and courses of a player who owns the shared course. */
function serveShared() {
  const { chapters: _chapters, ...sharedSummary } = sharedCourse
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === '/api/study/guide'
          ? { ...mockGuide, catalog: [openGames, italianBlack] }
          : url === '/api/study/courses'
            ? { courses: [openGamesCourse, sharedSummary], presets: [] }
            : url === '/api/study/courses/21'
              ? sharedCourse
              : openGamesCourse,
    }),
  )
}

async function openItalianCard() {
  fireEvent.click(await screen.findByRole('button', { name: /All Playbooks/ }))
  fireEvent.click(screen.getByRole('button', { name: /Defending the Italian/ }))
  // The open card reads the course, and its counts become its own chapter's.
  await screen.findByRole('button', { name: 'Review due (1)' })
}

/** Plays a move on the board as the player would, from wherever the board stands. */
function playMove(san: string) {
  const board = new Chess(useAppStore.getState().currentFen)
  const move = board.move(san)
  act(() =>
    useAppStore
      .getState()
      .pushPosition(board.fen(), move.san, `${move.from}${move.to}${move.promotion ?? ''}`),
  )
}

/** Waits until the board stands on `fen`: a reply played, or a wrong move taken back. */
function boardOn(fen: string) {
  return waitFor(() => expect(useAppStore.getState().currentFen.startsWith(fen)).toBe(true))
}

/** Plays the whole test line: 1.e4, Black's reply, 2.Nf3. */
async function playLineThrough() {
  // Wait until the trainer has entered 'waiting' on move 1 so the move is not ignored.
  await screen.findByText(/Your move, from memory\.|Play /)
  playMove('e4')
  await boardOn(AFTER_E5)
  playMove('Nf3')
  expect(await screen.findByText('2 / 2')).toBeTruthy()
}

const LINE_COMPLETE = 'Line complete. Select any move above to review its idea and board marks.'

/** A second repeated mistake, sent with its moves as the board plays them. */
const kingsPawnFix: ConcreteOpeningFix = {
  fen: AFTER_E4,
  last_move_uci: 'e2e4',
  opening_name: 'Kings Pawn Opening',
  played_san: 'f6',
  played_uci: 'f7f6',
  best_san: 'e5',
  best_uci: 'e7e5',
  occurrences: 9,
  average_loss_cp: 150,
}

const twoFixGuide: StudyGuideResponse = {
  ...mockGuide,
  recommended: [
    {
      ...mockGuide.recommended[0],
      concrete_fixes: [...mockGuide.recommended[0].concrete_fixes, kingsPawnFix],
    },
  ],
}

/** The fix trainer's line about the mistake, read across its bold move. */
function mistakeLine() {
  return [...document.querySelectorAll('.study-trainer__note p')].map((node) => node.textContent)
}

const QUIET = { activeId: null, status: 'idle', activeCues: [], lastCompletedId: null }
const AFTER_NF3 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2'

function drawnArrows() {
  return useAppStore
    .getState()
    .trainerArrows.map((arrow) => `${arrow.startSquare}${arrow.endSquare}`)
}

function markedSquares() {
  return useAppStore.getState().trainerHighlights.map((mark) => mark.square)
}

/** How many clips the voice was asked for whose text holds `words`. */
function narrated(words: string) {
  return ttsCalls().filter(([, body]) => (body as { text: string }).text.includes(words)).length
}

/** HTMLAudioElement as far as the voice uses it; jsdom cannot play media. */
class FakeAudio {
  static instances: FakeAudio[] = []
  src: string
  paused = true
  currentTime = 0
  plays = 0
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  ontimeupdate: (() => void) | null = null
  constructor(src: string) {
    this.src = src
    FakeAudio.instances.push(this)
  }
  play() {
    this.paused = false
    this.plays += 1
    return Promise.resolve()
  }
  pause() {
    this.paused = true
  }
}

function ttsCalls() {
  return post.mock.calls.filter(([url]) => url === '/api/study/tts/narrate')
}

/** The narrated clip: the voice names e4 and draws e2 to e4 for its first five seconds. */
const narration = {
  audio_base64: btoa('mp3'),
  mime_type: 'audio/mpeg',
  voice: 'en-US-AvaNeural',
  spoken_text: 'e4 pawn.',
  cues: [
    {
      start_ms: 0,
      end_ms: 5000,
      squares: ['e4'],
      arrows: [{ from: 'e2', to: 'e4', color: 'gold' }],
      color: 'gold',
    },
  ],
}

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

const reviewResponse = {
  line_id: 'line-1',
  recalled: 2,
  missed: 0,
  total: 2,
  known_moves: 2,
  due_moves: 0,
  status: 'learning',
  reward: { xp_gained: 12 },
}

/**
 * The trainers' own timers (the opponent's reply, a wrong move taken back) run
 * on a fake clock, so a test waits on them in fake time rather than real time.
 * Testing Library advances a fake clock inside `waitFor` / `findBy*` only when
 * it sees Jest's, so the one call it makes is pointed at Vitest's.
 */
function useFakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) })
}

beforeEach(() => {
  useFakeClock()
  serve(mockGuide)
  post.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === '/api/study/tts/narrate'
          ? narration
          : url === '/api/study/courses/import'
            ? scotchCourse
            : reviewResponse,
    }),
  )
  FakeAudio.instances = []
  vi.stubGlobal('Audio', FakeAudio)
  URL.createObjectURL = vi.fn(() => 'blob:clip')
  URL.revokeObjectURL = vi.fn()
  useAppStore.getState().loadPosition(`${START} 0 1`)
})

afterEach(() => {
  cleanup()
  stopSpeech()
  clearSpeechCache()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  vi.clearAllMocks()
  vi.useRealTimers()
})

function renderGuide(props: Partial<Parameters<typeof StudyGuide>[0]> = {}) {
  return render(wrap(<StudyGuide timeClass="rapid_blitz" username="saint_uwe" {...props} />))
}

async function openLibraryCard() {
  fireEvent.click(await screen.findByRole('button', { name: /All Playbooks/ }))
  fireEvent.click(screen.getByRole('button', { name: /Open Games for White/ }))
  // The card's course is looked up from the player's courses.
  await screen.findByRole('button', { name: 'Review due (1)' })
}

describe('study helpers', () => {
  it('completes a four-field FEN and keeps a full one', () => {
    expect(fullFen(SCOTCH)).toBe(`${SCOTCH} 0 1`)
    expect(fullFen(`${SCOTCH} 3 5`)).toBe(`${SCOTCH} 3 5`)
  })

  it('numbers moves from the line start and finds the final position', () => {
    expect(moveLabels(line)).toEqual(['1.', '1...', '2.'])
    const end = finalPosition(line)
    expect(end.lastUci).toBe('g1f3')
    expect(end.fen.startsWith('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b')).toBe(true)
  })

  it('learns new lines first and practises due lines first', () => {
    const mastered = { ...line, id: 'm', status: 'mastered' as const, due_moves: 0 }
    const learning = { ...line, id: 'l', status: 'learning' as const, due_moves: 0 }
    const due = { ...line, id: 'd', status: 'due' as const, due_moves: 1 }
    const fresh = { ...line, id: 'n', status: 'new' as const, due_moves: 0 }
    expect(firstLessonLine([mastered, learning, due, fresh])?.id).toBe('n')
    expect(firstLessonLine([mastered, learning, due])?.id).toBe('d')
    expect(firstLessonLine([mastered, learning])?.id).toBe('l')
    expect(firstLessonLine([mastered])?.id).toBe('m')
    expect(firstLessonLine([])).toBeUndefined()
    expect(practiceQueue([fresh, learning, due]).map((l) => l.id)).toEqual(['d'])
    expect(practiceQueue([fresh, learning, mastered]).map((l) => l.id)).toEqual(['l', 'm'])
    expect(practiceQueue([fresh]).map((l) => l.id)).toEqual(['n'])
  })

  it('starts a pass where the line leaves the moves already known', () => {
    const [e4, e5, nf3] = line.moves
    const known = { ...line, moves: [{ ...e4, level: 1 }, e5, { ...nf3, level: 0 }] }
    // 1.e4 is learned: the pass opens on Black's 1...e5, just before 2.Nf3.
    expect(resumeIndex(known, 'learn')).toBe(1)
    expect(resumeIndex(known, 'practice')).toBe(1)
    // A known move that is due is asked again in practice, not skipped.
    const due = { ...line, moves: [{ ...e4, level: 2, due: true }, e5, { ...nf3, level: 1 }] }
    expect(resumeIndex(due, 'practice')).toBe(0)
    expect(resumeIndex(due, 'learn')).toBe(0)
    // Nothing to skip before the first move, and a line known to the end replays whole.
    expect(resumeIndex(line, 'learn')).toBe(0)
    const all = { ...line, moves: [{ ...e4, level: 1 }, e5, { ...nf3, level: 1 }] }
    expect(resumeIndex(all, 'learn')).toBe(0)
  })

  it('keeps a playbook to its own chapters of a shared course', () => {
    const titles = (chapters?: number[]) =>
      scopedChapters(sharedCourse, chapters).map((chapter) => chapter.title)
    expect(titles([3])).toEqual(['Italian Game'])
    expect(titles([2, 1])).toEqual(['Scotch Game', 'Kings Gambit'])
    // No chapters named, or none the course has: the whole course.
    expect(titles()).toHaveLength(3)
    expect(titles([])).toHaveLength(3)
    expect(titles([9])).toHaveLength(3)
    expect(scopedLines(sharedCourse, [3]).map((item) => item.id)).toEqual(['it-1', 'it-2'])
    expect(scopedLines(sharedCourse).map((item) => item.id)).toEqual([
      's-1',
      'kg-1',
      'it-1',
      'it-2',
    ])
  })

  it('counts a playbook own chapters once the course has been read', () => {
    const { chapters: _chapters, ...summary } = sharedCourse
    expect(scopedSummary(summary, sharedCourse, [3])).toMatchObject({
      chapter_count: 1,
      line_count: 2,
      your_moves: 4,
      known_moves: 2,
      due_moves: 1,
    })
    // Not read yet, no chapters named, or all of them: the course's own counts.
    expect(scopedSummary(summary, undefined, [3])).toBe(summary)
    expect(scopedSummary(summary, sharedCourse)).toBe(summary)
    expect(scopedSummary(summary, sharedCourse, [1, 2, 3])).toBe(summary)
    expect(scopedSummary(summary, sharedCourse, [9])).toBe(summary)
  })

  it('finds the moves of a fix from their SAN when the server sends no UCI', () => {
    const [scotch] = mockGuide.recommended[0].concrete_fixes
    expect(drillableFixes([scotch, kingsPawnFix])).toEqual([
      { fix: scotch, bestUci: 'd8f6', playedUci: 'g8f6' },
      { fix: kingsPawnFix, bestUci: 'e7e5', playedUci: 'f7f6' },
    ])
    // A stronger move that does not play on the position cannot be asked.
    expect(drillableFixes([{ ...scotch, best_san: 'Qd5' }])).toEqual([])
  })
})

describe('StudyGuide', () => {
  it('opens on Your Openings, ahead of the rest of the game and the library', async () => {
    renderGuide()
    const openings = await screen.findByRole('button', { name: /Your Openings/ })
    expect(openings.getAttribute('aria-pressed')).toBe('true')
    const tabs = screen.getByRole('group', { name: 'Study Guide view' })
    // A server that sends one list: its openings and the rest are told apart by category.
    expect([...tabs.querySelectorAll('button')].map((tab) => tab.textContent)).toEqual([
      'Your Openings (1)',
      'Middlegame & Endgames (0)',
      'All Playbooks (1)',
    ])
    expect(screen.queryByRole('button', { name: /For your weaknesses/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Interactive Courses|My Courses/ })).toBeNull()
    expect(screen.queryByLabelText('Lichess study URL')).toBeNull()
    expect(screen.queryByRole('button', { name: /Load structure on board/ })).toBeNull()
    expect(screen.getByText('Neutralizing the Scotch Game (Black)')).toBeTruthy()
    expect(screen.getByText('66.7%')).toBeTruthy()
    // The first opening is open: its repeated mistakes, its course and what to read.
    expect(screen.getByText('Repeated mistakes from your games')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start learning' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Browse chapters & lines/ })).toBeTruthy()
    expect(screen.getByText('Chess.com Premium')).toBeTruthy()
    expect(screen.getByText('Playing 1.e4 e5')).toBeTruthy()
  })

  it('lists every opening the player plays and filters them by colour', async () => {
    serve(splitGuide)
    renderGuide()
    const tabs = await screen.findByRole('group', { name: 'Study Guide view' })
    expect([...tabs.querySelectorAll('button')].map((tab) => tab.textContent)).toEqual([
      'Your Openings (2)',
      'Middlegame & Endgames (1)',
      'All Playbooks (2)',
    ])
    const sides = screen.getByRole('group', { name: 'Opening colour' })
    expect([...sides.querySelectorAll('button')].map((chip) => chip.textContent)).toEqual([
      'All (2)',
      'White (1)',
      'Black (1)',
    ])
    expect(screen.getByText('Neutralizing the Scotch Game (Black)')).toBeTruthy()
    expect(screen.getByText('Open Games for White')).toBeTruthy()
    expect(screen.queryByText('Middlegame Plans')).toBeNull()
    // Each opening carries the player's record in it.
    expect(screen.getByRole('img', { name: '4 wins, 2 draws, 12 losses' })).toBeTruthy()
    expect(screen.getByText('18 games')).toBeTruthy()
    expect(screen.getByRole('img', { name: '22 wins, 6 draws, 12 losses' })).toBeTruthy()

    // White: the one White opening, open, with its course ready to train.
    fireEvent.click(screen.getByRole('button', { name: 'White (1)' }))
    expect(screen.getByRole('button', { name: 'White (1)' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(screen.queryByText('Neutralizing the Scotch Game (Black)')).toBeNull()
    expect(screen.getByText('Open Games for White')).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Review due (1)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start learning' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Browse chapters & lines/ })).toBeTruthy()

    // Black: the Scotch, with the mistake repeated in the player's own games.
    fireEvent.click(screen.getByRole('button', { name: 'Black (1)' }))
    expect(screen.queryByText('Open Games for White')).toBeNull()
    expect(screen.getByText('Neutralizing the Scotch Game (Black)')).toBeTruthy()
    expect(screen.getByText('Repeated mistakes from your games')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Inspect' })).toBeTruthy()

    // After the openings: the rest of the game, then the whole library.
    fireEvent.click(screen.getByRole('button', { name: /Middlegame & Endgames/ }))
    expect(screen.getByText('Middlegame Plans')).toBeTruthy()
    expect(screen.getByText('Most of your loss comes after move 10')).toBeTruthy()
    expect(screen.queryByText('Neutralizing the Scotch Game (Black)')).toBeNull()
    expect(screen.queryByRole('group', { name: 'Opening colour' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /All Playbooks/ }))
    expect(screen.getByRole('group', { name: 'Playbook category' })).toBeTruthy()
    expect(screen.getByText('Open Games for White')).toBeTruthy()
    expect(screen.getByText('Middlegame Plans')).toBeTruthy()
  })

  it('starts on the rest of the game only when the player has no opening matched', async () => {
    serve({ ...splitGuide, your_openings: [] })
    renderGuide()
    const mastery = await screen.findByRole('button', { name: /Middlegame & Endgames/ })
    expect(mastery.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Your Openings (0)' })).toBeTruthy()
    expect(screen.getByText('Middlegame Plans')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Your Openings (0)' }))
    expect(screen.getByText(/No opening playbook matches your games yet/)).toBeTruthy()
  })

  it('adds the course and runs its first lesson inline from an opening card', async () => {
    const onBeginDrill = vi.fn()
    renderGuide({ onBeginDrill })
    fireEvent.click(await screen.findByRole('button', { name: 'Start learning' }))

    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/study/courses/import', {
        preset_id: 'scotch-defense',
        username: 'saint_uwe',
      }),
    )
    expect(await screen.findByText('Take the centre.')).toBeTruthy()
    expect(screen.getByText('Scotch: 5...Qf6')).toBeTruthy()
    expect(onBeginDrill).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(drawnArrows()).toEqual(['e2e4']))

    act(() => useReviewBoard.getState().show())
    fireEvent.click(screen.getByRole('button', { name: /Back to Playbooks/ }))
    expect(await screen.findByText('Neutralizing the Scotch Game (Black)')).toBeTruthy()
    expect(useReviewBoard.getState().open).toBe(false)
  })

  it('leaves the board alone if the user leaves while a Playbook lesson loads', async () => {
    let resolveCourse!: (value: { data: StudyCourseDetail }) => void
    const course = new Promise<{ data: StudyCourseDetail }>((resolve) => {
      resolveCourse = resolve
    })
    post.mockImplementation((url: string) =>
      url === '/api/study/courses/import' ? course : Promise.resolve({ data: narration }),
    )
    const onBeginDrill = vi.fn()
    const { unmount } = renderGuide({ onBeginDrill })
    fireEvent.click(await screen.findByRole('button', { name: 'Start learning' }))
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/study/courses/import', expect.anything()),
    )
    unmount()

    await act(async () => resolveCourse({ data: scotchCourse }))
    expect(onBeginDrill).not.toHaveBeenCalled()
  })

  it('shows course progress on the card and starts Practice on the due lines', async () => {
    renderGuide()
    await openLibraryCard()
    expect(screen.getByText('1 due')).toBeTruthy()
    expect(
      screen
        .getByRole('progressbar', { name: /Open Games for White/ })
        .getAttribute('aria-valuenow'),
    ).toBe('50')

    fireEvent.click(screen.getByRole('button', { name: 'Review due (1)' }))
    expect(await screen.findByText('Your move, from memory.')).toBeTruthy()
    expect(post).not.toHaveBeenCalledWith('/api/study/courses/import', expect.anything())
  })

  it('browses chapters and starts any line in Learn or Practice', async () => {
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: /Browse chapters & lines/ }))
    expect(await screen.findByText('Italian: main line')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Practice Italian: main line' }))
    expect(await screen.findByText('Your move, from memory.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Back to Playbooks/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Learn Italian: main line' }))
    expect(await screen.findByText('Take the centre.')).toBeTruthy()
  })

  it('adds a course that is not added yet when its chapters are browsed', async () => {
    renderGuide()
    fireEvent.click(await screen.findByRole('button', { name: /Browse chapters & lines/ }))
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/study/courses/import', {
        preset_id: 'scotch-defense',
        username: 'saint_uwe',
      }),
    )
  })

  it('learns a line on the board, scores it, and plays it out', async () => {
    const onPlayOut = vi.fn()
    renderGuide({ onPlayOut })
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Start learning' }))

    // Learn mode shows the comment and one arrow, for the move. The author's
    // other arrow and marked square stay off the board until they are asked for.
    expect(await screen.findByText('Take the centre.')).toBeTruthy()
    await waitFor(() => expect(drawnArrows()).toEqual(['e2e4']))
    expect(markedSquares()).toEqual([])
    const marks = screen.getByRole('button', { name: /Show threats & marks/ })
    expect(marks.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(marks)
    expect(marks.getAttribute('aria-pressed')).toBe('true')
    expect(drawnArrows()).toEqual(['d2d4', 'e2e4'])
    // The author's marked square is painted on the board, for this position only.
    expect(markedSquares()).toEqual(['e5'])
    expect(useAppStore.getState().trainerHighlightsFen).toBe(START)
    fireEvent.click(marks)
    expect(drawnArrows()).toEqual(['e2e4'])
    expect(markedSquares()).toEqual([])
    fireEvent.click(marks)

    act(() => useAppStore.getState().pushPosition(`${AFTER_E4} 0 1`, 'e4', 'e2e4'))
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(await screen.findByText('Black mirrors.', { exact: false })).toBeTruthy()
    // The move just played was explained before it; it is not shown again.
    expect(screen.queryByText('Take the centre.', { exact: false })).toBeNull()
    // The next move starts calm again, whatever was open on the last one.
    expect(screen.getByText('Attack e5.')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: /Show threats & marks/ }).getAttribute('aria-pressed'),
    ).toBe('false')
    expect(drawnArrows()).toEqual(['g1f3'])

    act(() => useAppStore.getState().pushPosition(AFTER_NF3, 'Nf3', 'g1f3'))
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/api/study/courses/7/review',
        expect.objectContaining({
          username: 'saint_uwe',
          line_id: 'line-1',
          mode: 'learn',
          moves: [
            { fen: START, expected_uci: 'e2e4', played_uci: 'e2e4', hinted: false },
            { fen: AFTER_E5, expected_uci: 'g1f3', played_uci: 'g1f3', hinted: false },
          ],
          tz: expect.any(String),
          daily_goal: expect.any(Number),
        }),
      ),
    )
    expect(await screen.findByText('2 / 2')).toBeTruthy()
    // The pass earns XP, celebrated like any other line.
    expect(await screen.findByText('+12 XP')).toBeTruthy()
    expect(mockApplyReward).toHaveBeenCalledWith({ xp_gained: 12 }, 'Italian: main line')

    // The last move was explained before it was played, so the line ends on a
    // quiet board: no comment shown again, no move picked, nothing drawn.
    expect(screen.getByText(LINE_COMPLETE)).toBeTruthy()
    expect(screen.queryByText('Attack e5.', { exact: false })).toBeNull()
    expect(document.querySelector('.study-trainer__step[aria-current]')).toBeNull()
    expect(useAppStore.getState().currentFen).toBe(AFTER_NF3)
    expect(drawnArrows()).toEqual([])
    expect(screen.getByRole('button', { name: 'Next' })).toHaveProperty('disabled', true)

    // Previous steps onto the last move: its comment and its marks, on the same board.
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(screen.getByText('Attack e5.')).toBeTruthy()
    expect(screen.queryByText(LINE_COMPLETE)).toBeNull()
    expect(screen.getByRole('button', { name: '2. Nf3' }).getAttribute('aria-current')).toBe('step')
    expect(useAppStore.getState().currentFen.startsWith(AFTER_NF3.slice(0, -4))).toBe(true)
    expect(drawnArrows()).toEqual(['f3e5'])

    // Step back to the first move: its position, its comment and its marks.
    fireEvent.click(screen.getByRole('button', { name: '1. e4' }))
    expect(screen.getByText('Take the centre.')).toBeTruthy()
    expect(useAppStore.getState().currentFen.startsWith(AFTER_E4)).toBe(true)
    expect(markedSquares()).toEqual(['e5'])
    expect(drawnArrows()).toEqual(['d2d4'])
    expect(screen.getByRole('button', { name: 'Previous' })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('Black mirrors.', { exact: false })).toBeTruthy()
    expect(useAppStore.getState().trainerHighlights).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: /Play it out vs Stockfish/ }))
    expect(onPlayOut).toHaveBeenCalledWith(
      expect.objectContaining({
        lastUci: 'g1f3',
        origin: 'Course: Open Games Starter, Italian: main line',
      }),
    )
  })

  it('plays the moves already learned and asks only from where the line branches', async () => {
    const [e4, e5, nf3] = line.moves
    const branching: StudyCourseDetail = {
      ...openGamesCourse,
      chapters: [
        {
          ...openGamesCourse.chapters[0],
          lines: [{ ...line, moves: [{ ...e4, level: 1 }, e5, { ...nf3, level: 0 }] }],
        },
      ],
    }
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === '/api/study/guide'
            ? mockGuide
            : url === '/api/study/courses'
              ? listing
              : branching,
      }),
    )
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: /Browse chapters & lines/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Learn Italian: main line' }))

    // 1.e4 is on the board already, Black's reply follows, and 2.Nf3 is asked.
    expect(
      await screen.findByText(/already learned, so the board starts where this line/),
    ).toBeTruthy()
    expect(await screen.findByText('Attack e5.')).toBeTruthy()
    expect(useAppStore.getState().currentFen.startsWith(AFTER_E5)).toBe(true)
    expect(screen.getByText('0 / 1 moves', { exact: false })).toBeTruthy()

    act(() => useAppStore.getState().pushPosition(AFTER_NF3, 'Nf3', 'g1f3'))
    // Only the move this pass asked is scored; the one played for you is no miss.
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/api/study/courses/7/review',
        expect.objectContaining({
          mode: 'learn',
          moves: [{ fen: AFTER_E5, expected_uci: 'g1f3', played_uci: 'g1f3', hinted: false }],
        }),
      ),
    )
  })

  it('replays a line from its first move on request', async () => {
    const [e4, e5, nf3] = line.moves
    const branching: StudyCourseDetail = {
      ...openGamesCourse,
      chapters: [
        {
          ...openGamesCourse.chapters[0],
          lines: [{ ...line, moves: [{ ...e4, level: 1 }, e5, { ...nf3, level: 0 }] }],
        },
      ],
    }
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === '/api/study/guide'
            ? mockGuide
            : url === '/api/study/courses'
              ? listing
              : branching,
      }),
    )
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: /Browse chapters & lines/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Learn Italian: main line' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Play from the start' }))
    expect(await screen.findByText('Take the centre.')).toBeTruthy()
    expect(useAppStore.getState().currentFen.startsWith(START)).toBe(true)
    expect(screen.getByText('0 / 2 moves', { exact: false })).toBeTruthy()
  })

  it('takes back a wrong move in practice and asks for the right one', async () => {
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Review due (1)' }))
    expect(await screen.findByText('Your move, from memory.')).toBeTruthy()
    expect(useAppStore.getState().trainerArrows).toEqual([])

    act(() =>
      useAppStore
        .getState()
        .pushPosition('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1', 'd4', 'd2d4'),
    )
    expect((await screen.findAllByText('Not d4. Play e4.')).length).toBeGreaterThan(0)
    // After a miss: the move to play and why, still without the author's other marks.
    await waitFor(() => expect(drawnArrows()).toEqual(['e2e4']))
    expect(markedSquares()).toEqual([])
    expect(screen.getByText('Take the centre.')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: /Show threats & marks/ }).getAttribute('aria-pressed'),
    ).toBe('false')
  })

  it('plays the tabiya out against Stockfish as a full FEN', async () => {
    renderGuide()
    fireEvent.click(await screen.findByRole('button', { name: /Play it out vs Stockfish/i }))
    expect(mockPlayOut).toHaveBeenCalledWith({
      fen: `${SCOTCH} 0 1`,
      lastUci: null,
      origin: 'Playbook: Neutralizing the Scotch Game (Black)',
    })
  })

  it('analyzes the tabiya and inspects a fix as full FENs after clearing the loaded game', async () => {
    const onBeginDrill = vi.fn()
    const onOpenExplore = vi.fn()
    renderGuide({ onBeginDrill, onOpenExplore })

    fireEvent.click(await screen.findByRole('button', { name: 'Analyze position' }))
    expect(onBeginDrill).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().currentFen).toBe(`${SCOTCH} 0 1`)
    expect(onOpenExplore).toHaveBeenCalledWith('explore-engine')

    useAppStore.getState().loadPosition(`${START} 0 1`)
    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
    expect(onBeginDrill).toHaveBeenCalledTimes(2)
    expect(useAppStore.getState().currentFen).toBe(`${SCOTCH} 0 1`)
  })

  it('reads a playbook aloud, pauses and resumes it, and stops when its card closes', async () => {
    renderGuide()
    const listen = await screen.findByRole('button', { name: 'Listen to explanation' })
    expect(listen.getAttribute('aria-pressed')).toBe('false')

    // The open card fetched its voice already, so Listen asks for nothing more.
    await waitFor(() => expect(ttsCalls()).toHaveLength(1))
    const body = ttsCalls()[0][1] as { text: string; side?: string }
    expect(body.text).toContain('Active piece play cures the Scotch.')
    expect(body.text).toContain('Core ideas.')
    expect(body.text.length).toBeLessThanOrEqual(1150)
    expect(body.side).toBe('black')
    expect(getSpeechState().status).toBe('idle')

    fireEvent.click(listen)
    const pause = await screen.findByRole('button', { name: 'Pause voice' })
    expect(ttsCalls()).toHaveLength(1)
    expect(pause.getAttribute('aria-pressed')).toBe('true')
    const clip = FakeAudio.instances[0]
    expect(clip.paused).toBe(false)

    // Pause holds the clip where it is; Resume carries on from there.
    clip.currentTime = 2.5
    fireEvent.click(pause)
    expect(clip.paused).toBe(true)
    const resume = await screen.findByRole('button', { name: 'Resume voice' })
    expect(resume.getAttribute('title')).toBe('Resume')
    expect(screen.getByRole('button', { name: 'Restart voice' }).getAttribute('title')).toBe(
      'Start over',
    )
    expect(screen.getByText('Active piece play cures the Scotch.')).toBeTruthy()
    fireEvent.click(resume)
    await screen.findByRole('button', { name: 'Pause voice' })
    expect(clip.paused).toBe(false)
    expect(clip.currentTime).toBe(2.5)
    expect(FakeAudio.instances).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Restart voice' })).toBeNull()

    // Start over rewinds the same clip.
    fireEvent.click(screen.getByRole('button', { name: 'Pause voice' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Restart voice' }))
    await screen.findByRole('button', { name: 'Pause voice' })
    expect(clip.currentTime).toBe(0)
    expect(clip.paused).toBe(false)
    expect(ttsCalls()).toHaveLength(1)

    // Collapsing the card takes the voice with it.
    fireEvent.click(screen.getByRole('button', { name: /Neutralizing the Scotch Game/ }))
    expect(clip.paused).toBe(true)
    expect(getSpeechState()).toMatchObject(QUIET)
  })

  it('narrates a lesson with Auto-read, lights what she names, and goes quiet when it closes', async () => {
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Start learning' }))
    expect(await screen.findByText('Take the centre.')).toBeTruthy()

    const auto = screen.getByRole('button', { name: /Auto-read/ })
    expect(auto.getAttribute('aria-pressed')).toBe('false')
    expect(FakeAudio.instances).toHaveLength(0)

    // Looking ahead: this move's prompt and the next two steps' comments are
    // fetched for White before anything is played.
    await waitFor(() =>
      expect(ttsCalls().map(([, body]) => body)).toEqual(
        expect.arrayContaining([
          { text: '1. e4. Take the centre.', side: 'white' },
          { text: '1... e5. Black mirrors.', side: 'white' },
          { text: '2. Nf3. Attack e5.', side: 'white' },
        ]),
      ),
    )
    const asked = (text: string) =>
      ttsCalls().filter(([, body]) => (body as { text: string }).text === text).length

    fireEvent.click(auto)
    expect(auto.getAttribute('aria-pressed')).toBe('true')
    expect(window.localStorage.getItem('chessgod.study.autoRead')).toBe('true')
    expect(await screen.findByRole('button', { name: 'Pause voice' })).toBeTruthy()
    // Played straight from the prefetched clip, which was asked for once.
    expect(asked('1. e4. Take the centre.')).toBe(1)
    expect(getSpeechState().activeId).toBe('study:line-1:prompt:0')

    // The lesson hides every hint, but what the voice names is on the board.
    expect(useAppStore.getState().drillSolving).toBe(true)
    await waitFor(() =>
      expect(useAppStore.getState().speechHighlights).toEqual([
        { square: 'e4', color: 'rgba(245, 184, 46, 0.92)' },
      ]),
    )
    expect(useAppStore.getState().speechArrows).toEqual([
      { startSquare: 'e2', endSquare: 'e4', color: 'rgba(245, 184, 46, 0.92)' },
    ])

    fireEvent.click(screen.getByRole('button', { name: /Back to Playbooks/ }))
    expect(await screen.findByText('Open Games for White')).toBeTruthy()
    expect(FakeAudio.instances[0].paused).toBe(true)
    expect(getSpeechState()).toMatchObject(QUIET)
    expect(useAppStore.getState().speechHighlights).toEqual([])
  })

  it('draws only what the voice names while she speaks, and the marks once she is done', async () => {
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Start learning' }))
    expect(await screen.findByText('Take the centre.')).toBeTruthy()
    await waitFor(() => expect(drawnArrows()).toEqual(['e2e4']))

    // Play: the move arrow goes too, and only her own cues are on the board.
    fireEvent.click(screen.getByRole('button', { name: 'Listen to explanation' }))
    const pause = await screen.findByRole('button', { name: 'Pause voice' })
    expect(getSpeechState().activeId).toBe('study:line-1:prompt:0')
    expect(drawnArrows()).toEqual([])
    expect(markedSquares()).toEqual([])
    await waitFor(() =>
      expect(useAppStore.getState().speechHighlights.map((mark) => mark.square)).toEqual(['e4']),
    )
    expect(useAppStore.getState().speechArrows).toHaveLength(1)
    const marks = screen.getByRole('button', { name: /Show threats & marks/ })
    expect(marks).toHaveProperty('disabled', true)

    // Paused, she still holds the board.
    fireEvent.click(pause)
    await screen.findByRole('button', { name: 'Resume voice' })
    expect(drawnArrows()).toEqual([])
    expect(markedSquares()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Resume voice' }))
    await screen.findByRole('button', { name: 'Pause voice' })

    // She reaches the end: the move and the author's threats and marks come up.
    act(() => FakeAudio.instances[0].onended?.())
    expect(getSpeechState().lastCompletedId).toBe('study:line-1:prompt:0')
    expect(drawnArrows()).toEqual(['d2d4', 'e2e4'])
    expect(markedSquares()).toEqual(['e5'])
    expect(useAppStore.getState().speechHighlights).toEqual([])
    expect(marks).toHaveProperty('disabled', false)
    expect(marks.getAttribute('aria-pressed')).toBe('true')

    // Stopped before the end, she reveals nothing: the move arrow alone is back.
    fireEvent.click(marks)
    fireEvent.click(screen.getByRole('button', { name: 'Listen to explanation' }))
    await screen.findByRole('button', { name: 'Pause voice' })
    expect(drawnArrows()).toEqual([])
    act(() => stopSpeech())
    expect(drawnArrows()).toEqual(['e2e4'])
    expect(markedSquares()).toEqual([])
  })

  it('never reads a Learn move again once it is played, nor at the end of the line', async () => {
    window.localStorage.setItem('chessgod.study.autoRead', 'true')
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Start learning' }))
    expect(await screen.findByText('Take the centre.')).toBeTruthy()

    // Auto-read starts with the step, so not even the move arrow is drawn first.
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:prompt:0'))
    expect(drawnArrows()).toEqual([])
    await screen.findByRole('button', { name: 'Pause voice' })
    expect(narrated('Take the centre.')).toBe(1)

    act(() => useAppStore.getState().pushPosition(`${AFTER_E4} 0 1`, 'e4', 'e2e4'))
    expect(await screen.findByText('Black mirrors.', { exact: false })).toBeTruthy()
    // On screen: Black's reply and the next move. The one just played is gone.
    expect(screen.queryByText('Take the centre.', { exact: false })).toBeNull()
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:prompt:2'))
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(2))
    expect(narrated('1... e5. Black mirrors. 2. Nf3. Attack e5.')).toBe(1)
    expect(narrated('Take the centre.')).toBe(1)

    // The last move was explained before it was played: the line ends in silence.
    act(() => useAppStore.getState().pushPosition(AFTER_NF3, 'Nf3', 'g1f3'))
    expect(await screen.findByText('2 / 2')).toBeTruthy()
    expect(getSpeechState()).toMatchObject(QUIET)
    expect(FakeAudio.instances).toHaveLength(2)
    expect(narrated('Attack e5.')).toBe(1)
    // Nor is it shown or drawn again: the board is quiet until a move is picked.
    expect(screen.getByText(LINE_COMPLETE)).toBeTruthy()
    expect(screen.queryByText('Attack e5.', { exact: false })).toBeNull()
    expect(drawnArrows()).toEqual([])

    // A move the player steps back to is read, with the board hers until she is done.
    fireEvent.click(screen.getByRole('button', { name: '1. e4' }))
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:review:0'))
    await screen.findByRole('button', { name: 'Pause voice' })
    expect(FakeAudio.instances).toHaveLength(3)
    expect(drawnArrows()).toEqual([])
    expect(markedSquares()).toEqual([])
    act(() => FakeAudio.instances[2].onended?.())
    expect(drawnArrows()).toEqual(['d2d4'])
    expect(markedSquares()).toEqual(['e5'])
  })

  it('explains a Practice move once, after it is played from memory', async () => {
    window.localStorage.setItem('chessgod.study.autoRead', 'true')
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Review due (1)' }))
    expect(await screen.findByText('Your move, from memory.')).toBeTruthy()
    // Nothing is shown or said before the move.
    expect(screen.queryByText('Take the centre.', { exact: false })).toBeNull()
    expect(screen.queryByRole('button', { name: /Show threats & marks/ })).toBeNull()
    expect(getSpeechState().status).toBe('idle')

    act(() => useAppStore.getState().pushPosition(`${AFTER_E4} 0 1`, 'e4', 'e2e4'))
    // Played clean: its explanation is the takeaway, with Black's reply after it.
    expect(await screen.findByText('Take the centre.', { exact: false })).toBeTruthy()
    expect(await screen.findByText('Black mirrors.', { exact: false })).toBeTruthy()
    expect(screen.getByText('Take the centre.', { exact: false })).toBeTruthy()
    // Both are read as one clip, once the reply is on the board.
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:note:1'))
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(1))
    expect(narrated('1. e4. Take the centre. 1... e5. Black mirrors.')).toBe(1)
    expect(drawnArrows()).toEqual([])

    // A miss on the next move: the takeaway goes, and only the move to play is read.
    act(() =>
      useAppStore
        .getState()
        .pushPosition('rnbqkbnr/pppp1ppp/8/4p3/3PP3/8/PPP2PPP/RNBQKBNR b KQkq - 0 2', 'd4', 'd2d4'),
    )
    expect(await screen.findByText('Attack e5.')).toBeTruthy()
    expect(screen.queryByText('Take the centre.', { exact: false })).toBeNull()
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:prompt:2'))
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(2))
    expect(narrated('Take the centre.')).toBe(1)
    expect(narrated('Black mirrors.')).toBe(1)
    expect(narrated('2. Nf3. Attack e5.')).toBe(1)
  })

  it('stops the voice the moment an explained Learn move is played', async () => {
    window.localStorage.setItem('chessgod.study.autoRead', 'true')
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Start learning' }))
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:prompt:0'))
    await screen.findByRole('button', { name: 'Pause voice' })
    const clip = FakeAudio.instances[0]
    expect(clip.paused).toBe(false)

    // Mid-sentence, the move goes on the board: she is cut off before Black replies.
    playMove('e4')
    expect(clip.paused).toBe(true)
    expect(getSpeechState()).toMatchObject(QUIET)
    expect(useAppStore.getState().currentFen.startsWith(AFTER_E4)).toBe(true)
    expect(useAppStore.getState().speechHighlights).toEqual([])

    // The lesson carries on: Black's reply and the next move are read as before.
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:prompt:2'))
    expect(narrated('Take the centre.')).toBe(1)
  })

  it('stops the voice when the move shown after a miss is played', async () => {
    window.localStorage.setItem('chessgod.study.autoRead', 'true')
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Review due (1)' }))
    expect(await screen.findByText('Your move, from memory.')).toBeTruthy()

    playMove('d4')
    // The miss shows the move and reads it; the wrong move is taken back.
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:prompt:0'))
    await screen.findByRole('button', { name: 'Pause voice' })
    await boardOn(START)

    playMove('e4')
    expect(FakeAudio.instances[0].paused).toBe(true)
    expect(getSpeechState()).toMatchObject(QUIET)
  })

  it('ends a Practice line on the takeaway of a last move played from memory', async () => {
    window.localStorage.setItem('chessgod.study.autoRead', 'true')
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Review due (1)' }))
    expect(await screen.findByText('Your move, from memory.')).toBeTruthy()
    await playLineThrough()

    // Never shown before it was played: the line lands on it, and it is read once.
    expect(screen.getByText('Attack e5.', { exact: false })).toBeTruthy()
    expect(screen.queryByText(LINE_COMPLETE)).toBeNull()
    expect(screen.getByRole('button', { name: '2. Nf3' }).getAttribute('aria-current')).toBe('step')
    await waitFor(() => expect(getSpeechState().activeId).toBe('study:line-1:review:2'))
    expect(narrated('2. Nf3. Attack e5.')).toBe(1)
  })

  it('ends a Practice line quietly when its last move was shown after a miss', async () => {
    renderGuide()
    await openLibraryCard()
    fireEvent.click(screen.getByRole('button', { name: 'Review due (1)' }))
    expect(await screen.findByText('Your move, from memory.')).toBeTruthy()
    playMove('e4')
    await boardOn(AFTER_E5)

    // A miss on the last move: it is explained, taken back, then played by hand.
    playMove('d4')
    expect(await screen.findByText('Attack e5.')).toBeTruthy()
    await boardOn(AFTER_E5)
    playMove('Nf3')
    expect(await screen.findByText('2 / 2')).toBeTruthy()
    expect(screen.getByText(LINE_COMPLETE)).toBeTruthy()
    expect(screen.queryByText('Attack e5.', { exact: false })).toBeNull()
  })
})

describe('StudyGuide chapter scoping', () => {
  beforeEach(serveShared)

  it('shows a playbook the progress of its own chapters of a shared course', async () => {
    renderGuide()
    fireEvent.click(await screen.findByRole('button', { name: /All Playbooks/ }))
    fireEvent.click(screen.getByRole('button', { name: /Defending the Italian/ }))
    // Until the course is read, the card can only show the whole course.
    expect(await screen.findByRole('button', { name: 'Review due (2)' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Review due (1)' })).toBeTruthy()
    const meter = screen.getByRole('progressbar', { name: /Defending the Italian/ })
    expect(meter.getAttribute('aria-valuenow')).toBe('50')
    expect(meter.getAttribute('aria-label')).toContain('2 of 4 moves known')
    expect(screen.getByText('2 / 4 moves known, 2 lines, 1 due')).toBeTruthy()
    // The closed-card badge counts the same chapter, not the course's two.
    const card = screen.getByRole('button', { name: /Defending the Italian/ })
    expect(within(card).getByText('1 due')).toBeTruthy()
  })

  it('starts learning on the playbook chapter and keeps the next line inside it', async () => {
    renderGuide()
    await openItalianCard()
    fireEvent.click(screen.getByRole('button', { name: 'Start learning' }))

    // Chapter 3 (the Italian), not chapter 1 (the Scotch) of the shared course.
    expect(await screen.findByText('Italian: 3...Bc5')).toBeTruthy()
    expect(screen.queryByText('Scotch: 4...Bc5')).toBeNull()
    expect(screen.getByText('Black against 1.e4 e5')).toBeTruthy()
    expect(post).not.toHaveBeenCalledWith('/api/study/courses/import', expect.anything())

    await playLineThrough()
    // The Kings Gambit has a line due too, in a chapter that is not this playbook's.
    fireEvent.click(await screen.findByRole('button', { name: 'Next due line' }))
    expect(await screen.findByText('Italian: Two Knights')).toBeTruthy()
    expect(screen.queryByText(/Kings Gambit/)).toBeNull()
    expect(screen.getByText('Your move, from memory.')).toBeTruthy()
  })

  it('practises only the playbook due lines and offers nothing outside its chapters', async () => {
    renderGuide()
    await openItalianCard()
    fireEvent.click(screen.getByRole('button', { name: 'Review due (1)' }))
    expect(await screen.findByText('Italian: Two Knights')).toBeTruthy()
    expect(screen.queryByText(/Kings Gambit/)).toBeNull()

    await playLineThrough()
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/api/study/courses/21/review',
        expect.objectContaining({ line_id: 'it-2', mode: 'practice' }),
      ),
    )
    // It was the chapter's last line and its only one due: the Kings Gambit
    // line that is due elsewhere in the course is not offered.
    expect(screen.getByRole('button', { name: /Practice again/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Next due line' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Next line' })).toBeNull()
  })

  it('browses only the playbook chapters, the first of them open', async () => {
    renderGuide()
    await openItalianCard()
    fireEvent.click(screen.getByRole('button', { name: /Browse chapters & lines/ }))
    expect(await screen.findByRole('button', { name: /Italian Game/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Scotch Game/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Kings Gambit/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Italian Game/ }).getAttribute('aria-expanded')).toBe(
      'true',
    )
    expect(screen.getByRole('button', { name: 'Learn Italian: 3...Bc5' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Practice Italian: Two Knights' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Practice Italian: Two Knights' }))
    expect(await screen.findByText('Your move, from memory.')).toBeTruthy()
    expect(screen.getByText('Italian: Two Knights')).toBeTruthy()
  })

  it('leaves a playbook with no chapters named the whole course', async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === '/api/study/guide'
            ? { ...mockGuide, catalog: [{ ...italianBlack, course_chapters: [] }] }
            : url === '/api/study/courses'
              ? { courses: [sharedCourse], presets: [] }
              : sharedCourse,
      }),
    )
    renderGuide()
    fireEvent.click(await screen.findByRole('button', { name: /All Playbooks/ }))
    fireEvent.click(screen.getByRole('button', { name: /Defending the Italian/ }))
    expect(await screen.findByRole('button', { name: 'Review due (2)' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Browse chapters & lines/ }))
    expect(await screen.findByRole('button', { name: /Scotch Game/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Kings Gambit/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Italian Game/ })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Start learning' }))
    expect(await screen.findByText('Scotch: 4...Bc5', { selector: 'strong' })).toBeTruthy()
  })
})

describe('StudyFixTrainer', () => {
  it('drills a repeated mistake on the board and names the old move when it is played again', async () => {
    const onBeginDrill = vi.fn()
    renderGuide({ onBeginDrill })
    fireEvent.click(await screen.findByRole('button', { name: /Drill your mistakes/ }))

    // The mistake's own position, the move that led to it, the player's side down.
    expect(onBeginDrill).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Find the stronger move.', { exact: false })).toBeTruthy()
    expect(screen.getByText('Scotch Game')).toBeTruthy()
    expect(screen.getByText('Neutralizing the Scotch Game (Black)')).toBeTruthy()
    expect(mistakeLine()).toEqual(['You played Nf6 21x, avg -221 cp.'])
    expect(screen.getByText('1 / 1 fix', { exact: false })).toBeTruthy()
    const board = useAppStore.getState()
    expect(board.currentFen).toBe(`${SCOTCH} 0 1`)
    expect(board.nodes[board.currentNodeId].uci).toBe('d1d4')
    expect(board.boardOrientation).toBe('black')
    expect(board.drillSolving).toBe(true)
    expect(drawnArrows()).toEqual([])
    // The answer is not on screen while it is asked.
    expect(screen.queryByText('Qf6', { exact: false })).toBeNull()

    // The old mistake again: named as that, taken back, its square marked.
    playMove('Nf6')
    expect(
      (
        await screen.findAllByText(
          'That is the move you played 21x before (avg -221 cp). Look for a stronger move.',
        )
      ).length,
    ).toBeGreaterThan(0)
    expect(play).toHaveBeenLastCalledWith('wrong')
    await boardOn(`${SCOTCH} 0 1`)
    expect(markedSquares()).toEqual(['f6'])
    expect(useAppStore.getState().trainerHighlightsFen).toBe(SCOTCH)
    expect(drawnArrows()).toEqual([])

    // A second miss shows the move: one green arrow, and it is played by hand.
    playMove('d6')
    expect((await screen.findAllByText('Not d6. Play Qf6 instead.')).length).toBeGreaterThan(0)
    await boardOn(`${SCOTCH} 0 1`)
    expect(drawnArrows()).toEqual(['d8f6'])
    expect(useAppStore.getState().trainerArrowsFen).toBe(SCOTCH)
    expect(screen.queryByRole('button', { name: /Show me/ })).toBeNull()

    playMove('Qf6')
    expect((await screen.findAllByText('Qf6 fixes it, saving ~221 cp.')).length).toBeGreaterThan(0)
    expect(play).toHaveBeenLastCalledWith('right')
    expect(drawnArrows()).toEqual([])
    expect(markedSquares()).toEqual([])
    // The only mistake is done: the summary, with the ways on from here.
    expect(screen.getByRole('img', { name: '0 of 1 fixes found without a miss' })).toBeTruthy()
    expect(screen.getByText('0 / 1')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Practice again/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Next mistake/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Play it out vs Stockfish/ }))
    expect(mockPlayOut).toHaveBeenCalledWith({
      fen: `${SCOTCH} 0 1`,
      lastUci: 'd1d4',
      origin: 'Playbook fix: Neutralizing the Scotch Game (Black)',
    })

    // Back to the playbook, with the board's lesson rules dropped.
    fireEvent.click(screen.getAllByRole('button', { name: /Back to Playbooks/ })[0])
    expect(await screen.findByText('Repeated mistakes from your games')).toBeTruthy()
    expect(useAppStore.getState().drillSolving).toBe(false)
  })

  it('takes back another wrong move, then shows the move on request', async () => {
    renderGuide()
    fireEvent.click(await screen.findByRole('button', { name: /Drill your mistakes/ }))
    expect(await screen.findByText('Find the stronger move.', { exact: false })).toBeTruthy()

    playMove('d6')
    expect(
      (await screen.findAllByText('Not d6. Try another move, or use Hint / Show me.')).length,
    ).toBeGreaterThan(0)
    await boardOn(`${SCOTCH} 0 1`)
    // Not the old mistake: nothing is marked, and the answer stays hidden.
    expect(markedSquares()).toEqual([])
    expect(drawnArrows()).toEqual([])

    // A hint points at the kind of move without giving it.
    fireEvent.click(screen.getByRole('button', { name: 'Hint' }))
    expect(screen.getByText('A queen move.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Show me/ }))
    expect((await screen.findAllByText('Play Qf6 instead.')).length).toBeGreaterThan(0)
    expect(drawnArrows()).toEqual(['d8f6'])
    expect(screen.queryByRole('button', { name: 'Hint' })).toBeNull()

    playMove('Qf6')
    expect((await screen.findAllByText('Qf6 fixes it, saving ~221 cp.')).length).toBeGreaterThan(0)
  })

  it('starts on the mistake chosen and walks the rest of the queue', async () => {
    serve(twoFixGuide)
    renderGuide()
    expect(await screen.findByRole('button', { name: 'Drill the Nf6 mistake' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Inspect' })).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Drill the f6 mistake' }))

    // The chosen mistake first, then the others in the card's order.
    expect(await screen.findByText('Kings Pawn Opening')).toBeTruthy()
    expect(mistakeLine()).toEqual(['You played f6 9x, avg -150 cp.'])
    expect(screen.getByText('1 / 2 fixes', { exact: false })).toBeTruthy()
    expect(useAppStore.getState().currentFen).toBe(`${AFTER_E4} 0 1`)
    const dots = () =>
      [...screen.getByRole('list', { name: 'Your repeated mistakes' }).children].map((dot) =>
        dot.getAttribute('data-state'),
      )
    expect(dots()).toEqual(['current', 'todo'])

    playMove('e5')
    expect((await screen.findAllByText('e5 fixes it, saving ~150 cp.')).length).toBeGreaterThan(0)
    expect(dots()).toEqual(['right', 'todo'])
    fireEvent.click(screen.getByRole('button', { name: /Next mistake/ }))

    expect(await screen.findByText('Scotch Game')).toBeTruthy()
    expect(screen.getByText('2 / 2 fixes', { exact: false })).toBeTruthy()
    expect(useAppStore.getState().currentFen).toBe(`${SCOTCH} 0 1`)
    expect(dots()).toEqual(['right', 'current'])
    playMove('Qf6')
    expect(await screen.findByText('2 / 2')).toBeTruthy()
    expect(screen.getByRole('img', { name: '2 of 2 fixes found without a miss' })).toBeTruthy()

    // Practice again starts the same queue over.
    fireEvent.click(screen.getByRole('button', { name: /Practice again/ }))
    expect(await screen.findByText('Kings Pawn Opening')).toBeTruthy()
    expect(screen.getByText('1 / 2 fixes', { exact: false })).toBeTruthy()
    expect(dots()).toEqual(['current', 'todo'])
    expect(useAppStore.getState().currentFen).toBe(`${AFTER_E4} 0 1`)
  })
})
