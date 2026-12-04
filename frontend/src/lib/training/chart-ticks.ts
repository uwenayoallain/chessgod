/**
 * Date ticks for the training charts, whose curves run in order of games
 * rather than time: the dates are what say whether a span is a week or a year.
 */

/** "12 Oct", with the year once the span crosses one. */
export function tickLabel(iso: string, withYear: boolean) {
  // A bare date parses as UTC midnight, which is the day before west of it.
  const date = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso)
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(withYear ? { year: '2-digit' } : {}),
  })
}

/** Which points carry a date tick: first, last, and about every quarter between. */
export function tickIndexes(count: number): number[] {
  if (count < 2) return [0]
  const ticks = new Set([0, count - 1])
  const slots = count >= 16 ? 3 : count >= 6 ? 1 : 0
  for (let slot = 1; slot <= slots; slot += 1) {
    ticks.add(Math.round(((count - 1) * slot) / (slots + 1)))
  }
  return [...ticks].sort((a, b) => a - b)
}

/** Where a tick's text hangs from its point: the ends inward, the rest centred. */
export function tickAnchor(index: number, count: number): 'start' | 'middle' | 'end' {
  return index === 0 ? 'start' : index === count - 1 ? 'end' : 'middle'
}
