// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { useTrainingStore } from '@/store/training-store'

import { Celebrations, PROMOTION_EXIT_MS, TOAST_EXIT_MS } from './training-widgets'

// A goal toast lives four seconds.
const GOAL_LIFETIME_MS = 4000

function toast() {
  return document.querySelector('.celebration')
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('Celebrations', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useTrainingStore.setState({
      celebrations: [{ id: 1, kind: 'goal', title: 'Goal met' }],
      promotion: null,
    })
  })

  afterEach(() => {
    cleanup()
    setHidden(false)
    vi.useRealTimers()
  })

  it('plays the exit before Dismiss removes the toast', () => {
    render(<Celebrations />)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(toast()?.hasAttribute('data-leaving')).toBe(true)
    expect(useTrainingStore.getState().celebrations).toHaveLength(1)

    act(() => {
      vi.advanceTimersByTime(TOAST_EXIT_MS)
    })
    expect(useTrainingStore.getState().celebrations).toHaveLength(0)
  })

  it('keeps its time while the pointer rests on it', () => {
    render(<Celebrations />)
    fireEvent.pointerEnter(toast()!)
    act(() => {
      vi.advanceTimersByTime(GOAL_LIFETIME_MS * 2)
    })
    expect(toast()?.hasAttribute('data-leaving')).toBe(false)

    fireEvent.pointerLeave(toast()!)
    act(() => {
      vi.advanceTimersByTime(GOAL_LIFETIME_MS - TOAST_EXIT_MS)
    })
    expect(toast()?.hasAttribute('data-leaving')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(TOAST_EXIT_MS)
    })
    expect(useTrainingStore.getState().celebrations).toHaveLength(0)
  })

  it('keeps its time while the tab is hidden', () => {
    render(<Celebrations />)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    act(() => setHidden(true))
    act(() => {
      vi.advanceTimersByTime(GOAL_LIFETIME_MS * 2)
    })
    expect(useTrainingStore.getState().celebrations).toHaveLength(1)

    act(() => setHidden(false))
    // The second it already spent is not given back.
    act(() => {
      vi.advanceTimersByTime(GOAL_LIFETIME_MS - 1000 - TOAST_EXIT_MS - 1)
    })
    expect(toast()?.hasAttribute('data-leaving')).toBe(false)
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(toast()?.hasAttribute('data-leaving')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(TOAST_EXIT_MS)
    })
    expect(useTrainingStore.getState().celebrations).toHaveLength(0)
  })

  it('fades a promotion before clearing it', () => {
    useTrainingStore.setState({ promotion: { from: 'Pawn', to: 'Knight', level: 3 } })
    render(<Celebrations />)
    fireEvent.keyDown(window, { key: 'Escape' })

    expect(document.querySelector('.promotion')?.hasAttribute('data-closing')).toBe(true)
    expect(useTrainingStore.getState().promotion).not.toBeNull()

    act(() => {
      vi.advanceTimersByTime(PROMOTION_EXIT_MS)
    })
    expect(useTrainingStore.getState().promotion).toBeNull()
  })
})
