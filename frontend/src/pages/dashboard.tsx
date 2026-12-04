import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, GraduationCap } from 'lucide-react'

import { BoardRail } from '@/components/board/board-rail'
import { Medal } from '@/components/training/trophies'
import type { EmblemName } from '@/lib/training/emblem-art'
import { ChessBoard } from '@/components/board/chess-board'
import { WorkspaceTabs } from '@/components/board/workspace-tabs'
import { ImportProgress } from '@/components/import/import-progress'
import { UsernameForm } from '@/components/import/username-form'
import { Button } from '@/components/ui/button'
import { revealSection } from '@/components/ui/collapsible-section'
import { ExplorePanel } from '@/components/workspace/explore-panel'
import { ReviewPanel } from '@/components/workspace/review-panel'
import { useResizeHandle } from '@/hooks/use-resize-handle'
import { useBoardWorkspace } from '@/hooks/use-board-workspace'
import { useAutoAnalysis } from '@/hooks/use-engine'
import { useEngineEvalSync } from '@/hooks/use-engine-eval-sync'
import { useImportSummary } from '@/hooks/use-import-summary'
import type { WorkspaceGame } from '@/hooks/use-workspace-data'
import { useGameReview } from '@/hooks/use-game-line'
import { useSparringController, useSparringRecorder, useStartSparring } from '@/hooks/use-sparring'
import { useStableCallback } from '@/hooks/use-stable-callback'
import { useSyncOnReturn } from '@/hooks/use-sync-on-return'
import { isServerUnreachable } from '@/lib/api-errors'
import { getAppAccessState } from '@/lib/app-access'
import {
  getDashboardLayoutStorage,
  readDashboardLayout,
  writeDashboardLayout,
  RAIL_MAX,
  RAIL_MIN,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
} from '@/lib/dashboard-layout'
import { useRetryStore } from '@/components/analysis/retry-mistakes'
import { OPEN_EXPLORE_EVENT } from '@/lib/explore-position'
import { useAppStore } from '@/store/app-store'
import { useIsSparring } from '@/store/spar-store'
import { useReviewBoard, useReviewBoardDemand } from '@/store/review-board'
import { Celebrations, OPEN_TODAY_EVENT } from '@/components/training/training-widgets'

export default function Dashboard() {
  const username = useAppStore((state) => state.username)
  const status = useAppStore((state) => state.importStatus)
  const {
    data: summary,
    isLoading: isSummaryLoading,
    error: summaryError,
    refetch,
    isRefetching,
  } = useImportSummary(username, status)
  // While an import is running or has just failed, the landing screen has to
  // keep showing the form, its progress and its error — flipping to "checking
  // your library" unmounts the form and loses the message the user needs.
  const isMidImport = status === 'running' || status === 'error'
  const access = getAppAccessState({
    username,
    isLoading: isSummaryLoading && !summary && !isMidImport,
    totalGames: summary?.total_games ?? null,
    unreachable: isServerUnreachable(summaryError),
  })

  if (access.state === 'unreachable') {
    return <Unreachable isRetrying={isRefetching} onRetry={() => void refetch()} />
  }

  if (access.state !== 'ready') {
    return <Landing isLoading={access.state === 'loading'} />
  }

  return <Workspace username={username!} />
}

/**
 * The API could not be reached. Deliberately not the import form: the games
 * are still stored, and offering to import them again reads as data loss.
 */
function Unreachable({ isRetrying, onRetry }: { isRetrying: boolean; onRetry: () => void }) {
  const clearUsername = useAppStore((state) => state.clearUsername)

  return (
    <div className="page landing">
      <div className="landing__inner">
        <img alt="ChessGod" className="landing__mark" height={512} src="/logo.webp" width={512} />
        <p className="landing__lede">
          Can&rsquo;t reach the ChessGod server. Your games are safe. Check the backend is running,
          then try again.
        </p>
        <div className="landing__actions">
          <Button disabled={isRetrying} onClick={onRetry} type="button" variant="primary">
            {isRetrying ? 'Trying\u2026' : 'Try again'}
          </Button>
          <Button onClick={clearUsername} type="button" variant="ghost">
            Use a different account
          </Button>
        </div>
      </div>
    </div>
  )
}

const LANDING_PROMISES: { emblem: EmblemName; title: string; detail: string }[] = [
  {
    emblem: 'eye',
    title: 'Spot your blunders',
    detail: 'Positions from your own games where one move cost you.',
  },
  {
    emblem: 'shield',
    title: 'Fix your openings',
    detail: 'A repertoire built from what you already play. Only the moves that cost you change.',
  },
  {
    emblem: 'crown',
    title: 'Pawn to King',
    detail: 'Quests, streaks and promotions for ten minutes a day.',
  },
]

/** First screen. One job: get a Chess.com username into the box. */
function Landing({ isLoading }: { isLoading: boolean }) {
  const importStatus = useAppStore((state) => state.importStatus)

  return (
    <div className="page landing">
      <div className="landing__inner">
        <img alt="ChessGod" className="landing__mark" height={512} src="/logo.webp" width={512} />

        {isLoading ? (
          <div className="landing__loading">Checking your library…</div>
        ) : (
          <>
            <p className="landing__lede">
              Import your Chess.com games. ChessGod turns your own mistakes into ten minutes of
              training a day.
            </p>

            <UsernameForm />

            {importStatus === 'running' ? <ImportProgress /> : null}

            {/* What the games become, in the training's own medals. */}
            <ul aria-label="What you get" className="landing__promise">
              {LANDING_PROMISES.map((item) => (
                <li key={item.emblem}>
                  <Medal earned emblem={item.emblem} label={item.title} progress={1} size={52} />
                  <strong>{item.title}</strong>
                  <span className="muted">{item.detail}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * Saves a finished engine game and sends its reviewed mistakes to drills.
 * A component of its own, drawing nothing: it reads the game's grades, which
 * change several times a second while a review runs, and read from the
 * workspace root they re-rendered the board, the rail and both tabs each time.
 */
function SparringRecorder() {
  const { line, annotations } = useGameReview()
  useSparringRecorder(annotations, line)
  return null
}

/**
 * Everything the workspace runs rather than draws: the board's own search,
 * saving evaluations, the opponent in a game against the engine, and fetching
 * new games on return. Each follows the position or the engine, so they live
 * in a component that renders nothing instead of in the root, where every
 * step through a game would redraw the whole workspace.
 */
function WorkspaceBackground({
  engineVisible,
  username,
}: {
  engineVisible: boolean
  username: string
}) {
  // Auto-analysis only runs while a page that reads the board is showing.
  // Nor while a sparring game is in progress: the evaluation is the answer.
  const sparring = useIsSparring()
  // Nor while a position is being asked (a retried mistake): the search is its answer.
  const drillSolving = useAppStore((state) => state.drillSolving)
  useAutoAnalysis(engineVisible && !sparring && !drillSolving)
  // Persist browser engine evals no matter which section produced them.
  useEngineEvalSync()
  // Owned here, not by the panel, so a game keeps moving whichever tab or
  // section is showing.
  useSparringController()
  // Games played on Chess.com since the last look arrive on coming back.
  useSyncOnReturn(username)
  return <SparringRecorder />
}

// The rail's own state is the store's; from here it only needs to hear about a
// different label or handler.
const Rail = memo(BoardRail)

function Workspace({ username }: { username: string }) {
  const colorFilter = useAppStore((state) => state.colorFilter)
  const timeClassFilter = useAppStore((state) => state.timeClassFilter)
  const status = useAppStore((state) => state.importStatus)

  const workspace = useBoardWorkspace({ username, color: colorFilter, timeClass: timeClassFilter })
  // The workspace hook hands back new functions on every render. The panels
  // below are memoised, so they get one identity that always calls the latest.
  const clearLoadedContext = useStableCallback(workspace.clearLoadedContext)
  const loadGame = useStableCallback(workspace.loadGame)
  const loadOpening = useStableCallback(workspace.loadOpening)
  const [initialLayout] = useState(() => readDashboardLayout(getDashboardLayoutStorage()))
  const [activeTab, setActiveTab] = useState(initialLayout.activeTab)
  // Off until Explore reports which page is showing; only its Engine page turns it on.
  const [engineOpen, setEngineOpen] = useState(false)
  // The header's training chip opens Review at the Today card.
  useEffect(() => {
    function openToday() {
      setActiveTab('review')
      // The panel mounts on the next render, so the reveal goes out after it:
      // revealSection switches the Review view and page to Today and scrolls.
      // Scrolling for .today-card directly only worked when Review was already
      // open on the Today page.
      window.setTimeout(() => revealSection('review-today'), 60)
    }
    // Any trainer's "Explore this position": the Explore tab at a section.
    function openExplore(event: Event) {
      const section = (event as CustomEvent<{ section?: string }>).detail?.section
      setActiveTab('explore')
      window.setTimeout(() => revealSection(section ?? 'explore-engine'), 60)
    }
    window.addEventListener(OPEN_TODAY_EVENT, openToday)
    window.addEventListener(OPEN_EXPLORE_EVENT, openExplore)
    return () => {
      window.removeEventListener(OPEN_TODAY_EVENT, openToday)
      window.removeEventListener(OPEN_EXPLORE_EVENT, openExplore)
    }
  }, [])
  const { playOut } = useStartSparring(username, clearLoadedContext)
  const playOutLatest = useStableCallback(playOut)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(initialLayout.sidebarCollapsed)
  const [sidebarWidth, setSidebarWidth] = useState(initialLayout.sidebarWidth)
  const [railWidth, setRailWidth] = useState(initialLayout.railWidth)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const boardShellRef = useRef<HTMLDivElement>(null)

  // On a phone, Review folds the board away until something drives it (CSS
  // reads data-board only in the stacked layout). When it comes back for a
  // trainer, scroll to it: the question is asked on the board.
  const reviewBoardOpen = useReviewBoard((state) => state.open)
  useReviewBoardDemand(activeTab === 'review')
  useEffect(() => {
    if (!reviewBoardOpen || activeTab !== 'review') return
    if (!window.matchMedia?.('(max-width: 900px)').matches) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    // The board itself, not the engine strip above it, lands just under the
    // sticky tab bar: on a phone every row counts, and the question is asked
    // under the board. Measured here because the tab bar sits inside the
    // scroller, which scrollIntoView does not allow for.
    const scroller = workspaceRef.current
    const target =
      boardShellRef.current?.querySelector<HTMLElement>('.board-frame') ?? boardShellRef.current
    if (!scroller || !target) return
    const tabs = scroller.querySelector<HTMLElement>('.workspace-sidebar__tabs')
    const top =
      scroller.scrollTop +
      target.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top -
      (tabs?.offsetHeight ?? 0)
    scroller.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' })
    // Only the moment it opens: a move played on an open board must not
    // pull the reader back up from the text under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewBoardOpen])

  useEffect(() => {
    writeDashboardLayout(getDashboardLayoutStorage(), {
      activeTab,
      railWidth,
      sidebarCollapsed,
      sidebarWidth,
    })
  }, [activeTab, railWidth, sidebarCollapsed, sidebarWidth])

  // Pointer events cover mouse, touch and pen alike; the width is written to
  // the CSS variable while dragging and committed to state on release, so a
  // drag no longer re-renders the whole workspace on every move.
  const railHandle = useResizeHandle({
    container: workspaceRef,
    cssVar: '--rail-width',
    value: Math.max(RAIL_MIN, railWidth),
    min: RAIL_MIN,
    max: RAIL_MAX,
    label: 'Resize the move list',
    onCommit: setRailWidth,
  })
  const sidebarHandle = useResizeHandle({
    container: workspaceRef,
    cssVar: '--sidebar-width',
    value: Math.max(SIDEBAR_MIN, sidebarWidth),
    min: SIDEBAR_MIN,
    max: SIDEBAR_MAX,
    label: 'Resize the sidebar',
    disabled: sidebarCollapsed,
    onCommit: setSidebarWidth,
  })

  const loadedContextLabel = workspace.activeGame
    ? 'Clear game'
    : workspace.selectedOpening
      ? 'Clear opening'
      : 'Clear board'
  // One way out of any state: a fresh board at the start position. Clearing
  // the line bumps the tree epoch, which ends a game against the engine and
  // tells every trainer its line is gone; the retry, arrows and hint ring are
  // the pieces that live beside the tree, so they go here.
  const resetBoard = useCallback(() => {
    clearLoadedContext()
    useRetryStore.getState().end()
    const store = useAppStore.getState()
    store.setTrainerArrows([])
    store.setHintSquare(null)
  }, [clearLoadedContext])

  const openExplore = useCallback((section: string) => {
    setActiveTab('explore')
    // The tab mounts its sections on the next render.
    window.setTimeout(() => revealSection(section), 60)
  }, [])
  const openGame = useCallback(
    (game: WorkspaceGame) => {
      setActiveTab('explore')
      loadGame(game)
      window.setTimeout(() => revealSection('explore-game-review'), 60)
    },
    [loadGame],
  )
  const playOutOnExplore = useCallback(
    (position: { fen: string; lastUci: string | null; origin?: string }) => {
      // The game's controls and move list live on Explore.
      setActiveTab('explore')
      playOutLatest(position)
    },
    [playOutLatest],
  )
  const toggleSidebar = useCallback(() => setSidebarCollapsed((prev) => !prev), [])

  const { activeGame, selectedGameId, selectedOpening } = workspace
  const previewLoading = workspace.trainingLine.isLoading
  const previewError = workspace.trainingLine.error
  // Built once per change that a tab can show. Both panels are memoised and
  // every prop here is stable, so the root re-rendering (the workspace hook
  // still follows the position) stops at this line instead of redrawing them.
  const tabs = useMemo(
    () => [
      {
        id: 'explore' as const,
        label: 'Explore',
        icon: <BookOpen size={15} />,
        content: (
          <ExplorePanel
            activeGame={activeGame}
            color={colorFilter}
            onClearContext={clearLoadedContext}
            onEngineOpenChange={setEngineOpen}
            onLoadGame={loadGame}
            onLoadOpening={loadOpening}
            previewError={previewError}
            previewLoading={previewLoading}
            selectedGameId={selectedGameId}
            selectedOpening={selectedOpening}
            timeClass={timeClassFilter}
            username={username}
          />
        ),
      },
      {
        id: 'review' as const,
        label: 'Review',
        icon: <GraduationCap size={16} />,
        content: (
          <ReviewPanel
            color={colorFilter}
            importStatus={status}
            onBeginDrill={clearLoadedContext}
            onOpenExplore={openExplore}
            onOpenGame={openGame}
            onPlayOut={playOutOnExplore}
            timeClass={timeClassFilter}
            username={username}
          />
        ),
      },
    ],
    [
      activeGame,
      clearLoadedContext,
      colorFilter,
      loadGame,
      loadOpening,
      openExplore,
      openGame,
      playOutOnExplore,
      previewError,
      previewLoading,
      selectedGameId,
      selectedOpening,
      status,
      timeClassFilter,
      username,
    ],
  )

  const effectiveSidebarWidth = sidebarCollapsed
    ? '108px'
    : `${Math.max(SIDEBAR_MIN, sidebarWidth)}px`
  const effectiveRailWidth = Math.max(RAIL_MIN, railWidth)

  return (
    <div className="page">
      <WorkspaceBackground
        engineVisible={activeTab === 'explore' && engineOpen}
        username={username}
      />
      <Celebrations />
      <div
        className="workspace"
        data-active-tab={activeTab}
        data-board={reviewBoardOpen ? 'shown' : 'hidden'}
        ref={workspaceRef}
        style={
          {
            '--sidebar-width': effectiveSidebarWidth,
            '--rail-width': `${effectiveRailWidth}px`,
          } as React.CSSProperties
        }
      >
        <div className="workspace__board-shell" id="workspace-board" ref={boardShellRef}>
          <div className="workspace__board-panel">
            <ChessBoard
              activeGame={activeGame}
              selectedOpening={selectedOpening}
              onClearContext={clearLoadedContext}
              username={username}
            />
          </div>
          <div className="resize-handle" {...railHandle} />
          <Rail
            loadedContextLabel={loadedContextLabel}
            onClearLoadedContext={resetBoard}
            showColorFilter
            showTimeClassFilter
          />
        </div>
        <div className="resize-handle" {...sidebarHandle} />
        <WorkspaceTabs
          activeTab={activeTab}
          collapsed={sidebarCollapsed}
          onChange={setActiveTab}
          onToggleCollapse={toggleSidebar}
          tabs={tabs}
        />
      </div>
      <ImportProgress />
    </div>
  )
}
