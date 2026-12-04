import { useQuery } from '@tanstack/react-query'

import { StatTile } from '@/components/training/stat-tile'
import { PanelError } from '@/components/ui/panel-error'
import { PanelSkeleton } from '@/components/ui/panel-skeleton'
import { api } from '@/lib/api'
import { formatGameDate } from '@/lib/format-date'
import { tickAnchor, tickIndexes, tickLabel } from '@/lib/training/chart-ticks'
import {
  delta,
  describeProgress,
  describeSinceTraining,
  percent,
  rollingBigErrors,
} from '@/lib/training/progress-report'
import type { TrainingProgress } from '@/lib/training/types'
import { plural } from '@/lib/plural'

const WIDTH = 320
const HEIGHT = 72
const PAD = 6

/**
 * Big mistakes a game, as a ten-game rolling mean, oldest on the left. One
 * series, one axis; each game is a hover target that names it. The text sits
 * in HTML beside the SVG rather than inside it: the SVG scales with the
 * column, and in the 295px sidebar its 8.5px labels rendered at under 8px.
 */
function Trend({ progress }: { progress: TrainingProgress }) {
  const points = rollingBigErrors(progress.games)
  if (points.length < 2) return null
  const max = Math.max(...points.map((point) => point.value), 1)
  const x = (index: number) => PAD + (index / (points.length - 1)) * (WIDTH - PAD * 2)
  const floor = HEIGHT - PAD
  const y = (value: number) => floor - (value / max) * (floor - PAD)
  const path = points
    .map(
      (point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`,
    )
    .join(' ')
  const last = points[points.length - 1]
  const trainingIndex = progress.training_since
    ? points.findIndex((point) => point.game.played_at >= progress.training_since!)
    : -1
  const step = (WIDTH - PAD * 2) / (points.length - 1)
  const first = points[0].game.played_at
  const withYear = first.slice(0, 4) !== last.game.played_at.slice(0, 4)
  const ticks = tickIndexes(points.length)
  const left = (index: number) => `${(x(index) / WIDTH) * 100}%`
  const top = (value: number) => `${(y(value) / HEIGHT) * 100}%`
  const markerRight = trainingIndex > 0 && x(trainingIndex) > WIDTH * 0.7
  return (
    <figure className="progress-trend">
      <div className="progress-trend__plot">
        {/* Two hairlines, 0 and the highest average, give the curve a scale. */}
        <div aria-hidden="true" className="progress-trend__axis">
          <span style={{ top: top(max) }}>{max.toFixed(1)}</span>
          <span style={{ top: top(0) }}>0</span>
        </div>
        <div className="progress-trend__chart">
          <svg
            aria-label={`Big mistakes a game over your last ${points.length} measured games, as a ten-game average. Now ${last.value.toFixed(1)}.`}
            role="img"
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          >
            <line
              className="progress-trend__gridline"
              x1={PAD}
              x2={WIDTH - PAD}
              y1={y(max)}
              y2={y(max)}
            />
            <line
              className="progress-trend__base"
              x1={PAD}
              x2={WIDTH - PAD}
              y1={floor}
              y2={floor}
            />
            {trainingIndex > 0 ? (
              <line
                className="progress-trend__marker"
                x1={x(trainingIndex)}
                x2={x(trainingIndex)}
                y1={PAD}
                y2={floor}
              />
            ) : null}
            <path className="progress-trend__line" d={path} />
            <circle
              className="progress-trend__dot"
              cx={x(points.length - 1)}
              cy={y(last.value)}
              r={4}
            />
            {points.map((point, index) => (
              <rect
                className="progress-trend__hit"
                height={HEIGHT}
                key={point.game.game_id}
                width={step}
                x={x(index) - step / 2}
                y={0}
              >
                <title>
                  {`${formatGameDate(point.game.played_at)} · ${plural(point.game.big_errors, 'big mistake')} (${point.game.result}) · average ${point.value.toFixed(1)}`}
                </title>
              </rect>
            ))}
          </svg>
          {trainingIndex > 0 ? (
            <span
              aria-hidden="true"
              className="progress-trend__marker-label"
              data-anchor={markerRight ? 'end' : 'start'}
              style={{ left: left(trainingIndex) }}
            >
              Training began {tickLabel(progress.training_since!, withYear)}
            </span>
          ) : null}
        </div>
        {/* When each game was played: the curve is games in order, not time,
            so the dates say whether this is a week or a year. */}
        <div aria-hidden="true" className="progress-trend__ticks">
          {ticks.map((index) => (
            <span
              data-anchor={tickAnchor(index, points.length)}
              key={index}
              style={{ left: left(index) }}
            >
              {tickLabel(points[index].game.played_at, withYear)}
            </span>
          ))}
        </div>
      </div>
      <figcaption className="muted progress-trend__caption">
        <span>
          Big mistakes a game, 10-game average · {tickLabel(first, withYear)} to{' '}
          {tickLabel(last.game.played_at, withYear)}
        </span>
        <strong>{last.value.toFixed(1)} now</strong>
      </figcaption>
    </figure>
  )
}

/** Whether the training is working, measured on the player's latest games. */
export function ProgressCard({ username }: { username: string }) {
  const progress = useQuery({
    queryKey: ['training-progress', username],
    queryFn: async ({ signal }) =>
      (await api.get<TrainingProgress>('/api/training/progress', { params: { username }, signal }))
        .data,
    staleTime: 10 * 60 * 1000,
  })
  if (progress.isLoading) return <PanelSkeleton label="Measuring your recent games" rows={4} />
  // A refetch that fails in the background keeps the numbers already shown.
  if (progress.error && !progress.data) {
    return (
      <PanelError
        error={progress.error}
        onRetry={() => void progress.refetch()}
        what="your progress"
      />
    )
  }
  if (!progress.data) return <PanelSkeleton label="Measuring your recent games" rows={4} />
  const data = progress.data
  const { headline, detail } = describeProgress(data)
  const since = describeSinceTraining(data)
  const recent = data.recent
  const previous = data.previous
  return (
    <div className="progress-card train-card">
      <p className="train-card__headline">{headline}</p>
      {detail ? <p className="train-card__detail">{detail}</p> : null}
      {recent ? (
        <div className="train-tiles">
          <StatTile
            change={delta(recent.big_errors, previous?.big_errors, { lowerIsBetter: true })}
            label="Big mistakes a game"
            value={recent.big_errors.toFixed(1)}
          />
          <StatTile
            change={delta(recent.forcing_errors, previous?.forcing_errors, { lowerIsBetter: true })}
            label="Captures & checks missed"
            value={recent.forcing_errors.toFixed(1)}
          />
          <StatTile
            // No Black games in the window is "not measured", never 0%: a null
            // turned into 0 drew a change against a share nobody had.
            change={delta(
              recent.worse_after_opening.black != null
                ? recent.worse_after_opening.black * 100
                : null,
              previous?.worse_after_opening.black != null
                ? previous.worse_after_opening.black * 100
                : null,
              // A change in a share is in percentage points, and says so.
              { lowerIsBetter: true, digits: 0, unit: ' pts' },
            )}
            label="Black: worse after move 10"
            value={percent(recent.worse_after_opening.black)}
          />
          <StatTile
            change={delta(recent.rating_to, recent.rating_from, {
              lowerIsBetter: false,
              digits: 0,
            })}
            label="Rating over these games"
            value={recent.rating_to?.toLocaleString() ?? '-'}
          />
        </div>
      ) : null}
      <Trend progress={data} />
      {since ? <p className="train-card__detail">{since}</p> : null}
      <p className="train-card__note">
        {recent && previous
          ? `Your last ${recent.games} games against the ${previous.games} before. `
          : ''}
        A big mistake costs a tenth of the game or more. Only mostly analyzed games count (
        {data.games.length} of your last {data.checked_games}).
      </p>
    </div>
  )
}
