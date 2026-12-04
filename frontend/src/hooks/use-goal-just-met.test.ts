// @vitest-environment jsdom

import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

import { resetGoalMemory, useGoalJustMet } from './use-goal-just-met'

describe('useGoalJustMet', () => {
  beforeEach(() => resetGoalMemory())
  afterEach(() => cleanup())

  it('stays still when the goal was already met on arrival', () => {
    const { result } = renderHook(() => useGoalJustMet(true))
    expect(result.current).toBe(false)
  })

  it('lands once when the goal is met during the session', () => {
    const { result, rerender } = renderHook(({ met }) => useGoalJustMet(met), {
      initialProps: { met: false },
    })
    expect(result.current).toBe(false)
    rerender({ met: true })
    expect(result.current).toBe(true)
  })

  it('does not replay on the next visit to the card', () => {
    const first = renderHook(({ met }) => useGoalJustMet(met), { initialProps: { met: false } })
    first.rerender({ met: true })
    first.unmount()

    const { result } = renderHook(() => useGoalJustMet(true))
    expect(result.current).toBe(false)
  })

  it('lands when the goal was met while the card was away', () => {
    renderHook(() => useGoalJustMet(false)).unmount()
    const { result } = renderHook(() => useGoalJustMet(true))
    expect(result.current).toBe(true)
  })
})
