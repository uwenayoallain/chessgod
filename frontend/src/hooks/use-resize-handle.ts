import { useRef, type RefObject } from 'react'

/** Keyboard step for a resize handle, and the larger one with Shift. */
export const RESIZE_STEP = 16
export const RESIZE_STEP_LARGE = 64

/**
 * A column's resize handle for mouse, touch, pen and keyboard.
 *
 * While dragging, the width is written straight to a CSS variable on the
 * container, so the workspace is not re-rendered on every pointer move; React
 * state is set once, when the pointer lets go. The column sits to the right of
 * its handle, so moving the handle left widens it.
 */
export function useResizeHandle({
  container,
  cssVar,
  value,
  min,
  max,
  label,
  disabled = false,
  onCommit,
}: {
  container: RefObject<HTMLElement | null>
  cssVar: string
  value: number
  min: number
  max: number
  label: string
  disabled?: boolean
  onCommit: (width: number) => void
}) {
  const drag = useRef<{ startX: number; startWidth: number; width: number } | null>(null)
  const clamp = (width: number) => Math.round(Math.min(max, Math.max(min, width)))

  function write(width: number) {
    container.current?.style.setProperty(cssVar, `${width}px`)
  }

  function finish(target: HTMLElement) {
    const state = drag.current
    if (!state) return
    drag.current = null
    delete target.dataset.dragging
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    if (state.width !== value) onCommit(state.width)
  }

  return {
    role: 'separator' as const,
    tabIndex: disabled ? -1 : 0,
    'aria-label': label,
    'aria-orientation': 'vertical' as const,
    'aria-valuemin': min,
    'aria-valuemax': max,
    'aria-valuenow': clamp(value),
    'aria-disabled': disabled || undefined,
    onPointerDown(event: React.PointerEvent<HTMLElement>) {
      if (disabled || (event.pointerType === 'mouse' && event.button !== 0)) return
      event.preventDefault()
      event.currentTarget.setPointerCapture?.(event.pointerId)
      event.currentTarget.dataset.dragging = ''
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      drag.current = { startX: event.clientX, startWidth: clamp(value), width: clamp(value) }
    },
    onPointerMove(event: React.PointerEvent<HTMLElement>) {
      const state = drag.current
      if (!state) return
      const width = clamp(state.startWidth - (event.clientX - state.startX))
      if (width === state.width) return
      state.width = width
      write(width)
    },
    onPointerUp(event: React.PointerEvent<HTMLElement>) {
      finish(event.currentTarget)
    },
    onPointerCancel(event: React.PointerEvent<HTMLElement>) {
      finish(event.currentTarget)
    },
    onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
      if (disabled) return
      const step = event.shiftKey ? RESIZE_STEP_LARGE : RESIZE_STEP
      const next =
        event.key === 'ArrowLeft'
          ? value + step
          : event.key === 'ArrowRight'
            ? value - step
            : event.key === 'Home'
              ? min
              : event.key === 'End'
                ? max
                : null
      if (next == null) return
      // Home here is the handle's, not the board's "back to the start".
      event.preventDefault()
      event.stopPropagation()
      const width = clamp(next)
      if (width !== value) onCommit(width)
    },
  }
}
