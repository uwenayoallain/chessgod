// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { useResizeHandle } from './use-resize-handle'

afterEach(() => cleanup())

function Harness({
  onCommit,
  renders,
}: {
  onCommit: (width: number) => void
  renders: () => void
}) {
  const container = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(400)
  renders()
  const handle = useResizeHandle({
    container,
    cssVar: '--sidebar-width',
    value: width,
    min: 320,
    max: 900,
    label: 'Resize the sidebar',
    onCommit: (next) => {
      onCommit(next)
      setWidth(next)
    },
  })
  return (
    <div data-testid="container" ref={container}>
      <div {...handle} />
    </div>
  )
}

it('steps with the arrow keys and reports its width', () => {
  const onCommit = vi.fn()
  render(<Harness onCommit={onCommit} renders={() => {}} />)
  const handle = screen.getByRole('separator', { name: 'Resize the sidebar' })
  expect(handle.getAttribute('aria-valuenow')).toBe('400')

  // The sidebar is right of its handle: moving the handle left widens it.
  fireEvent.keyDown(handle, { key: 'ArrowLeft' })
  expect(onCommit).toHaveBeenLastCalledWith(416)
  expect(handle.getAttribute('aria-valuenow')).toBe('416')
  fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
  expect(onCommit).toHaveBeenLastCalledWith(352)
  fireEvent.keyDown(handle, { key: 'Home' })
  expect(onCommit).toHaveBeenLastCalledWith(320)
  // Already at the minimum: nothing to commit.
  fireEvent.keyDown(handle, { key: 'ArrowRight' })
  expect(onCommit).toHaveBeenCalledTimes(3)
})

it('writes the CSS variable while dragging and commits once on release', () => {
  const onCommit = vi.fn()
  const renders = vi.fn()
  render(<Harness onCommit={onCommit} renders={renders} />)
  const handle = screen.getByRole('separator')
  const container = screen.getByTestId('container')
  const before = renders.mock.calls.length

  fireEvent.pointerDown(handle, { button: 0, clientX: 500, pointerId: 1, pointerType: 'touch' })
  fireEvent.pointerMove(handle, { clientX: 450, pointerId: 1, pointerType: 'touch' })
  fireEvent.pointerMove(handle, { clientX: 300, pointerId: 1, pointerType: 'touch' })
  expect(container.style.getPropertyValue('--sidebar-width')).toBe('600px')
  // No React render per move: the drag lives in the DOM until release.
  expect(renders.mock.calls.length).toBe(before)
  expect(onCommit).not.toHaveBeenCalled()

  fireEvent.pointerUp(handle, { clientX: 300, pointerId: 1, pointerType: 'touch' })
  expect(onCommit).toHaveBeenCalledTimes(1)
  expect(onCommit).toHaveBeenCalledWith(600)
})

it("keeps its keys from the board's document shortcuts", () => {
  const onDocument = vi.fn()
  document.addEventListener('keydown', onDocument)
  try {
    render(<Harness onCommit={() => {}} renders={() => {}} />)
    const handle = screen.getByRole('separator', { name: 'Resize the sidebar' })
    fireEvent.keyDown(handle, { key: 'Home' })
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(onDocument).not.toHaveBeenCalled()
    // A key the handle does not use still reaches the page.
    fireEvent.keyDown(handle, { key: 'f' })
    expect(onDocument).toHaveBeenCalledOnce()
  } finally {
    document.removeEventListener('keydown', onDocument)
  }
})
