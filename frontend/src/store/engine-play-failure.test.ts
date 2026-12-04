import { afterEach, expect, it, vi } from 'vite-plus/test'

import { EngineFailure, PLAY_STOP_GRACE_MS, PLAY_TIMEOUT_MS } from '@/lib/stockfish/engine'
import type { EngineWorkerCommand, EngineWorkerEvent } from '@/lib/stockfish/protocol'
import { useEngineStore } from './engine-store'

class FakeWorker {
  static instance: FakeWorker
  onmessage: ((event: { data: EngineWorkerEvent }) => void) | null = null
  onerror: ((event: { message: string; preventDefault: () => void }) => void) | null = null
  commands: EngineWorkerCommand[] = []
  constructor() {
    FakeWorker.instance = this
  }
  postMessage(command: EngineWorkerCommand) {
    this.commands.push(command)
  }
  terminate() {}
  emit(data: EngineWorkerEvent) {
    this.onmessage?.({ data })
  }
  searches() {
    return this.commands.filter((command) => command.type === 'analyze')
  }
}

const PLAY_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
const BOARD_FEN = 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1'

function setup() {
  vi.useFakeTimers()
  vi.stubGlobal('Worker', FakeWorker)
  vi.stubGlobal('window', { setTimeout, clearTimeout })
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  useEngineStore.setState({ enabled: true, analysisByFen: {} })
}

afterEach(async () => {
  if (useEngineStore.getState().enabled) await useEngineStore.getState().toggle()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('a worker error during the opponent search settles it and hands the engine back to the queue', async () => {
  setup()
  const playing = useEngineStore.getState().playMove(PLAY_FEN, { depth: 2, multiPV: 2 })
  const settled = playing.then(
    () => 'resolved',
    (error: unknown) => error,
  )
  await vi.advanceTimersByTimeAsync(0)
  const worker = FakeWorker.instance
  expect(worker.searches()).toHaveLength(1)

  // A board search asked for meanwhile waits for the opponent's search.
  await useEngineStore.getState().analyzePosition(BOARD_FEN, { depth: 20, deep: true })
  await vi.advanceTimersByTimeAsync(200)
  expect(worker.searches()).toHaveLength(1)

  worker.emit({ type: 'error', message: 'Engine not initialized.' })
  expect(await settled).toBeInstanceOf(EngineFailure)

  // The queue is no longer held by a search that will never finish.
  await vi.advanceTimersByTimeAsync(200)
  const searches = worker.searches()
  expect(searches.length).toBeGreaterThan(1)
  expect(searches.at(-1)).toMatchObject({ fen: BOARD_FEN })
})

it('a worker that never answers is given up on, and the queue carries on', async () => {
  setup()
  const playing = useEngineStore.getState().playMove(PLAY_FEN, { depth: 2, multiPV: 2 })
  await vi.advanceTimersByTimeAsync(0)
  const worker = FakeWorker.instance
  await useEngineStore.getState().analyzePosition(BOARD_FEN, { depth: 20, deep: true })

  await vi.advanceTimersByTimeAsync(PLAY_TIMEOUT_MS)
  // Told to stop first, so a live engine can still answer with what it reached.
  expect(worker.commands.at(-1)).toEqual({ type: 'stop' })
  await vi.advanceTimersByTimeAsync(PLAY_STOP_GRACE_MS)
  await expect(playing).resolves.toBeNull()

  await vi.advanceTimersByTimeAsync(200)
  expect(worker.searches().at(-1)).toMatchObject({ fen: BOARD_FEN })
})
