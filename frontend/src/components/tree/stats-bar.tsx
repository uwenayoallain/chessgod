type StatsBarProps = {
  whiteWins: number
  draws: number
  blackWins: number
}

/** Whole percents for the label, so a screen reader hears what the bar shows. */
function share(value: number, total: number) {
  return `${Math.round((value / total) * 100)}%`
}

export function StatsBar({ whiteWins, draws, blackWins }: StatsBarProps) {
  const total = Math.max(whiteWins + draws + blackWins, 1)
  // Segments share the track by flex weight, so the 2px gaps between them
  // never push the bar past its width; an empty segment is not drawn at all,
  // or its gap would read as a sliver.
  const segments = [
    ['win', whiteWins],
    ['draw', draws],
    ['loss', blackWins],
  ] as const

  return (
    <div
      aria-label={`White ${share(whiteWins, total)}, draws ${share(draws, total)}, Black ${share(blackWins, total)}`}
      className="stats-bar"
      role="img"
    >
      {segments.map(([kind, value]) =>
        value > 0 ? (
          <div
            className={`stats-bar__segment--${kind}`}
            key={kind}
            style={{ flex: `${value} 1 0` }}
          />
        ) : null,
      )}
    </div>
  )
}
