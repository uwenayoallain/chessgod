/**
 * Wins / draws / losses for the player, in that order. Distinct from
 * `StatsBar`, which reports how a position scores for White and Black and is
 * therefore coloured like the pieces rather than like a result.
 */
export function ResultBar({
  wins,
  draws,
  losses,
}: {
  wins: number
  draws: number
  losses: number
}) {
  // Flex weights rather than widths, so the 2px gaps between segments fit
  // inside the track; an empty segment is skipped so it leaves no gap.
  const segments = [
    ['win', wins],
    ['draw', draws],
    ['loss', losses],
  ] as const

  return (
    <div
      aria-label={`${wins.toLocaleString()} wins, ${draws.toLocaleString()} draws, ${losses.toLocaleString()} losses`}
      className="result-bar"
      role="img"
    >
      {segments.map(([kind, value]) =>
        value > 0 ? <span data-result={kind} key={kind} style={{ flex: `${value} 1 0` }} /> : null,
      )}
    </div>
  )
}
