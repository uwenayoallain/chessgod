import { useEffect, useState } from 'react'

// The last value of goal_met_today seen this session. It outlives the Today
// card, which unmounts every time the player leaves Review.
let lastSeen: boolean | null = null

/** Tests start each case from a fresh session. */
export function resetGoalMemory() {
  lastSeen = null
}

/**
 * True when today's goal was seen unmet earlier in this session and is met
 * now: the one time the week rank's pawn should land. Opening Review on a
 * day already met shows the pawn standing still.
 */
export function useGoalJustMet(met: boolean): boolean {
  const [fresh, setFresh] = useState(false)
  useEffect(() => {
    const justMet = met && lastSeen === false
    lastSeen = met
    if (justMet) setFresh(true)
    else if (!met) setFresh(false)
  }, [met])
  return fresh
}
