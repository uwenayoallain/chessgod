import { Cpu, Pause, X } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { PanelError } from '@/components/ui/panel-error'
import { useAnalysisProgress } from '@/hooks/use-analysis-progress'
import { useImprovementPlan } from '@/hooks/use-improvement'
import { describeEngineActivity, type EngineActivity } from '@/lib/analysis/engine-activity'
import { describePhaseSkew, summarizePhaseCoverage } from '@/lib/analysis/phase-coverage'
import { formatDuration } from '@/lib/analysis/progress-rate'
import { GAME_REVIEW_DEPTH } from '@/lib/analysis/review-depth'
import { api } from '@/lib/api'
import {
  readAutopilotPreference,
  writeAutopilotPreference,
} from '@/components/theory/autopilot-preference'
import { getReplayTimedOutFens, isReplayTimedOutFen, useEngineStore } from '@/store/engine-store'

type CoverageResponse = {
  candidate_count: number
  analyzed_count: number
  missing_count: number
  min_depth: number
  review_depth: number
  min_user_rating: number
  selected_decision_pairs_by_phase?: Record<string, number>
}

type UnanalyzedFenResponse = CoverageResponse & {
  fens: string[]
  fen_depths?: Record<string, number>
}

const AUTOPILOT_BATCH_LIMIT = 24
const AUTOPILOT_INTERVAL_MS = 30_000
// Two quiet cycles is a minute: long enough for a pending upload to land,
// short enough that a browser with nothing to contribute stops pretending.
const MAX_IDLE_BATCHES = 2
// A failed request for work is tried again, but not at once and not for ever:
// the wait before the second and third attempts, then the crawl switches
// itself off. Retried the instant it failed, three attempts took a few
// milliseconds and the panel went from "Analyzing" to stopped in one frame.
export const RETRY_BACKOFF_MS = [5_000, 20_000]
const MAX_FAILURES = RETRY_BACKOFF_MS.length + 1
// Drawn at full height before the counts arrive, so the block does not grow
// into the page once they do.
/**
 * Whole percent of the library analysed, rounded down until it is all done:
 * rounding to nearest read "100%" with hundreds of positions still left.
 */
export function coverageShare(analyzed?: number | null, candidates?: number | null): number {
  if (!candidates || analyzed == null) return 0
  if (analyzed >= candidates) return 100
  return Math.floor((analyzed / candidates) * 100)
}

const PENDING_PHASE_ROWS = [
  { phase: 'opening', label: 'Opening', analyzed: 0, share: 0 },
  { phase: 'middlegame', label: 'Middlegame', analyzed: 0, share: 0 },
  { phase: 'endgame', label: 'Endgame', analyzed: 0, share: 0 },
]

export function formatSelectedPairCounts(counts?: Record<string, number>): string | null {
  if (!counts) return null
  const phases = ['endgame', 'middlegame', 'opening']
  const parts = phases
    .filter((phase) => (counts[phase] ?? 0) > 0)
    .map((phase) => `${counts[phase]} ${phase}`)
  const total = phases.reduce((sum, phase) => sum + (counts[phase] ?? 0), 0)
  if (total === 0) return null
  return `Next up: ${parts.join(', ')} position${total === 1 ? '' : 's'}.`
}

/** The background crawler's last store, polled so a stall shows within a minute. */
function useEngineActivity() {
  return useQuery({
    queryKey: ['analysis-activity'],
    queryFn: async ({ signal }) =>
      (await api.get<EngineActivity>('/api/analysis/activity', { signal })).data,
    staleTime: 30_000,
    refetchInterval: 60_000,
  })
}

export function EngineAnalyzeBatch({
  color,
  timeClass,
  username,
}: {
  color: 'white' | 'black' | 'both'
  timeClass: string | null
  username: string
}) {
  const [coverage, setCoverage] = useState<CoverageResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [browserAnalysisEnabled, setBrowserAnalysisEnabled] = useState(readAutopilotPreference)
  const [browserAnalysisFailures, setBrowserAnalysisFailures] = useState(0)
  // The server lists work this browser cannot take on: positions it has
  // already searched this session but not yet uploaded, or ones an older
  // import never recorded as finished games. Asking again is free but endless,
  // so allow the upload a couple of cycles to land and then stop and say so.
  const [idleBatches, setIdleBatches] = useState(0)
  const queueReplayAnalysis = useEngineStore((state) => state.queueReplayAnalysis)
  const completed = useEngineStore((state) => state.replayQueueCompleted)
  const total = useEngineStore((state) => state.replayQueueTotal)
  const active = useEngineStore((state) => state.replayQueueActive)
  // Cancel is offered for the crawl's own work. While a single game is being
  // reviewed the queue is active too, and that review is not this panel's to end.
  const crawlRunning = useEngineStore(
    (state) => state.replayQueueActive && state.replayQueueKind !== 'game',
  )
  const progressLabel = active
    ? `Analyzing ${Math.min(completed + 1, total)} of ${total}`
    : total > 0
      ? `${completed} of ${total} analyzed this run`
      : null
  const stalled = idleBatches >= MAX_IDLE_BATCHES
  // Between a failed request and the next attempt. Not "Analyzing": nothing is.
  const retryWaitMs =
    browserAnalysisEnabled && browserAnalysisFailures > 0
      ? RETRY_BACKOFF_MS[browserAnalysisFailures - 1]
      : null
  const analysisStatus = stalled
    ? 'Paused while finished analysis uploads. Start again in a minute.'
    : retryWaitMs != null
      ? `Could not get the next positions. Trying again in ${Math.round(retryWaitMs / 1000)} seconds.`
      : browserAnalysisEnabled || active
        ? 'Analyzing…'
        : coverage?.missing_count === 0
          ? 'All positions analyzed.'
          : null
  const coveragePercent = coverageShare(coverage?.analyzed_count, coverage?.candidate_count)
  const nextBatchLabel = formatSelectedPairCounts(coverage?.selected_decision_pairs_by_phase)
  const progress = useAnalysisProgress()
  // Same query key as the trainer's unfiltered plan, so this is a cache read
  // rather than a second trip for numbers the server already computed.
  const plan = useImprovementPlan({ username, color, timeClass })
  const activity = useEngineActivity()
  const decisions = plan.data?.summary
  const phaseCoverage = decisions ? summarizePhaseCoverage(decisions.analyzed_by_phase) : null
  const phaseSkew = phaseCoverage ? describePhaseSkew(phaseCoverage) : null
  // Project this run's measured rate onto everything still outstanding. It is
  // a big, unwelcome number, and that is the point: it is what decides whether
  // to crawl the library or just review the games you care about.
  const remaining = coverage?.missing_count ?? 0
  const libraryEta =
    progress.perMinute && progress.perMinute > 0 && remaining > 0
      ? formatDuration((remaining / progress.perMinute) * 60)
      : null
  const remainingLabel =
    remaining > 0
      ? `${remaining.toLocaleString()} positions left to analyze${libraryEta ? `, about ${libraryEta} at this rate` : ''}.`
      : '\u00a0'

  async function queueNextImportedGameBatch(signal: AbortSignal) {
    const response = await api.post<UnanalyzedFenResponse>(
      '/api/games/unanalyzed-fens',
      {
        exclude_fens: getReplayTimedOutFens(),
      },
      {
        signal,
        params: {
          username,
          color,
          time_class: timeClass ?? undefined,
          min_depth: GAME_REVIEW_DEPTH,
          limit: AUTOPILOT_BATCH_LIMIT,
        },
      },
    )
    if (signal.aborted) return { queuedCount: 0, offered: 0 }
    setCoverage(response.data)
    setError(null)
    // Skip FENs that timed out this session — re-queuing positions the device
    // can't analyze in time creates an infinite loop across batches.
    const fensToAnalyze = response.data.fens.filter((fen) => !isReplayTimedOutFen(fen))
    // What the engine actually took, not what was asked for. A position already
    // cached at this depth, or one that is already checkmate, is not work —
    // counting it as queued makes the batch look productive forever.
    const queuedCount = await queueReplayAnalysis(fensToAnalyze, {
      depth: GAME_REVIEW_DEPTH,
      depthByFen: response.data.fen_depths,
      background: true,
    })
    return { queuedCount, offered: fensToAnalyze.length }
  }

  useEffect(() => {
    writeAutopilotPreference(browserAnalysisEnabled)
  }, [browserAnalysisEnabled])

  useEffect(() => {
    const controller = new AbortController()
    setCoverage(null)
    void api
      .get<CoverageResponse>('/api/games/coverage', {
        signal: controller.signal,
        params: {
          username,
          color,
          time_class: timeClass ?? undefined,
          min_depth: GAME_REVIEW_DEPTH,
        },
      })
      .then((response) => {
        // A batch may have already supplied counts and a phase breakdown.
        if (!controller.signal.aborted) setCoverage((current) => current ?? response.data)
      })
      .catch(() => {
        // Coverage is supporting context; the start action reports actionable
        // failures if analysis itself cannot run.
      })
    return () => controller.abort()
  }, [color, timeClass, username])

  useEffect(() => {
    if (!browserAnalysisEnabled) return
    if (idleBatches >= MAX_IDLE_BATCHES) {
      setBrowserAnalysisEnabled(false)
      return
    }

    const controller = new AbortController()
    let running = false
    const tick = () => {
      if (running) return
      if (active) return
      // A hidden tab takes no new batch: the one in hand finishes, and the
      // next waits until somebody can see the page again.
      if (typeof document !== 'undefined' && document.hidden) return

      running = true
      void queueNextImportedGameBatch(controller.signal)
        .then(({ queuedCount, offered }) => {
          if (controller.signal.aborted) return
          setBrowserAnalysisFailures(0)
          if (queuedCount > 0) {
            setIdleBatches(0)
            return
          }
          if (offered === 0) {
            // Nothing left to do at all.
            setBrowserAnalysisEnabled(false)
            setIdleBatches(0)
            return
          }
          setIdleBatches((count) => count + 1)
        })
        .catch(() => {
          if (controller.signal.aborted) return
          const failures = browserAnalysisFailures + 1
          setBrowserAnalysisFailures(failures)
          if (failures < MAX_FAILURES) return
          // The last attempt: the crawl is switched off in the same update
          // that reports it, so the panel never says "Analyzing" beside
          // "stopped", and the button offers to start it again.
          setBrowserAnalysisEnabled(false)
          setError('Analysis stopped after three failed attempts. Start it again to retry.')
        })
        .finally(() => {
          running = false
        })
    }

    let intervalId: number | undefined
    const start = () => {
      tick()
      intervalId = window.setInterval(tick, AUTOPILOT_INTERVAL_MS)
    }
    // After a failure the next attempt waits out its backoff. This effect runs
    // again as soon as the failure is counted, so starting at once here is
    // what retried a failing request immediately.
    const waitMs = browserAnalysisFailures > 0 ? RETRY_BACKOFF_MS[browserAnalysisFailures - 1] : 0
    const startId = waitMs > 0 ? window.setTimeout(start, waitMs) : undefined
    if (waitMs <= 0) start()
    return () => {
      controller.abort()
      if (startId !== undefined) window.clearTimeout(startId)
      if (intervalId !== undefined) window.clearInterval(intervalId)
    }
  }, [
    active,
    browserAnalysisEnabled,
    browserAnalysisFailures,
    color,
    idleBatches,
    queueReplayAnalysis,
    timeClass,
    username,
  ])

  // Stop the crawl outright: no further batch, and the positions it queued are
  // dropped. Only the crawl. The engine's own `stop` also ended a single-game
  // review running on its pool, and left the crawl switched on, so the next
  // tick queued the same batch again and "Cancel" did nothing anyone could see.
  function cancelCrawl() {
    setBrowserAnalysisEnabled(false)
    setBrowserAnalysisFailures(0)
    setIdleBatches(0)
    setError(null)
    useEngineStore.getState().stopLibraryCrawl()
  }

  const activityLine = activity.data ? describeEngineActivity(activity.data) : null

  return (
    <div className="analysis-batch">
      {/* Reserved line: the status lands with the request and must not push
          the meter down when it does. */}
      <p className="engine-activity" data-tone={activityLine?.tone}>
        {activityLine?.text ?? '\u00a0'}
      </p>
      {/* Always drawn: the meter used to appear with its data and push the
          Analyze button 107px down just as it became pressable. */}
      {coverage?.candidate_count != null && coverage.analyzed_count != null ? (
        <div className="coverage-meter">
          <div className="coverage-meter__head">
            <span className="coverage-meter__value">{coveragePercent}%</span>
            <span className="coverage-meter__caption">
              <strong>
                {coverage.analyzed_count.toLocaleString()} of{' '}
                {coverage.candidate_count.toLocaleString()}
              </strong>{' '}
              positions analyzed, from games you played at rating {coverage.min_user_rating ?? 1000}{' '}
              and up.
            </span>
          </div>
          <div
            aria-label="Imported game analysis coverage"
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={coveragePercent}
            className="coverage-meter__track"
            role="progressbar"
          >
            {/* A run that has barely started still deserves a visible sliver. */}
            <i
              style={{
                transform: `scaleX(${(coveragePercent > 0 ? Math.max(coveragePercent, 1.5) : 0) / 100})`,
              }}
            />
          </div>
          <p className="coverage-meter__next">
            <span>{remainingLabel}</span>
            <br />
            <span>{nextBatchLabel ?? '\u00a0'}</span>
          </p>
        </div>
      ) : (
        <div aria-busy="true" className="coverage-meter coverage-meter--pending">
          <div className="coverage-meter__head">
            <span className="coverage-meter__value skeleton" />
            <span className="coverage-meter__caption">Counting analyzed positions…</span>
          </div>
          <div className="coverage-meter__track" />
          <p className="coverage-meter__next">
            {'\u00a0'}
            <br />
            {'\u00a0'}
          </p>
        </div>
      )}
      {plan.error ? (
        <PanelError error={plan.error} onRetry={() => void plan.refetch()} what="phase coverage" />
      ) : (
        <div aria-busy={phaseCoverage ? undefined : true} className="phase-coverage">
          <h4 className="phase-coverage__title">
            Analyzed decisions by phase
            <span className="phase-coverage__total">
              {decisions
                ? `${decisions.analyzed_decisions.toLocaleString()} of ${decisions.total_decisions.toLocaleString()}`
                : null}
            </span>
          </h4>
          {/* The rows are drawn before the numbers arrive so the block stands
              at its final height from the start and the buttons below it never
              move. Labels are the content; the counts fill in. */}
          {/* One grid for every row, so all three tracks start and end at the
              same x and the bars compare by length alone. */}
          <ul className="phase-coverage__rows">
            <li aria-hidden="true" className="phase-coverage__row phase-coverage__row--head">
              <span />
              <span>Share of analyzed decisions</span>
              <span className="phase-coverage__count">Count</span>
              <span className="phase-coverage__share">%</span>
            </li>
            {(phaseCoverage?.rows ?? PENDING_PHASE_ROWS).map((row) => (
              <li className="phase-coverage__row" key={row.phase}>
                <span className="phase-coverage__label">{row.label}</span>
                <span className="phase-coverage__bar">
                  {/* Any analysis at all deserves a visible mark; the count
                      beside it carries the real precision. */}
                  <i style={{ width: `${row.share > 0 ? Math.max(row.share * 100, 1.5) : 0}%` }} />
                </span>
                <span className="phase-coverage__count">
                  {phaseCoverage ? row.analyzed.toLocaleString() : null}
                </span>
                <span
                  className="phase-coverage__share"
                  title={phaseCoverage ? 'Share of all analyzed decisions' : undefined}
                >
                  {phaseCoverage ? `${Math.round(row.share * 100)}%` : null}
                </span>
              </li>
            ))}
          </ul>
          {/* Reserved either way, so balancing out a phase does not pull the
              panel below it upward. */}
          <p className="phase-coverage__note">{phaseSkew}</p>
        </div>
      )}
      <div className="analysis-batch__actions">
        <Button
          onClick={() => {
            setBrowserAnalysisFailures(0)
            setIdleBatches(0)
            // A new start is a new attempt: the last run's failure is history.
            setError(null)
            setBrowserAnalysisEnabled((enabled) => !enabled)
          }}
          type="button"
          variant={browserAnalysisEnabled ? 'default' : 'primary'}
        >
          {browserAnalysisEnabled ? <Pause size={14} /> : <Cpu size={14} />}
          <span>{browserAnalysisEnabled ? 'Pause analysis' : 'Analyze my games'}</span>
        </Button>
        {crawlRunning ? (
          <Button onClick={cancelCrawl} type="button" variant="ghost">
            <X size={14} />
            <span>Cancel</span>
          </Button>
        ) : null}
      </div>
      {active && progressLabel ? (
        <div className="analysis-batch__status">{progressLabel}</div>
      ) : analysisStatus ? (
        <div className="analysis-batch__status">{analysisStatus}</div>
      ) : null}
      {error ? <div className="callout callout--error">{error}</div> : null}
    </div>
  )
}
