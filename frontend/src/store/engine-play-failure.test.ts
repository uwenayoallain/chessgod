import { afterEach, expect, it, vi } from 'vite-plus/test'

import { EngineFailure, PLAY_STOP_GRACE_MS, PLAY_TIMEOUT_MS } from '@/lib/stockfish/engine'
import type { EngineWorkerCommand, EngineWorkerEvent } from '@/lib/stockfish/protocol'
import { useEngineStore } from './engine-store'

class FakeWorker {
  static instance: FakeWorker
  terminated = false
  onmessage: ((event: { data: EngineWorkerEvent }) => void) | null = null
  onerror: ((event: { message: string; preventDefault: () => void }) => void) | null = null
  commands: EngineWorkerCommand[] = []
  constructor() {
    FakeWorker.instance = this
  }
  postMessage(command: EngineWorkerCommand) {
    this.commands.push(command)
  }
  terminate() {
    this.terminated = true
  }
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

  // The queue is no longer held by a search that will never finish, and it
  // carries on on a fresh worker rather than the one that failed.
  await vi.advanceTimersByTimeAsync(200)
  expect(worker.terminated).toBe(true)
  const fresh = FakeWorker.instance
  expect(fresh).not.toBe(worker)
  expect(fresh.searches().at(-1)).toMatchObject({ fen: BOARD_FEN })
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

  // A worker that did not even answer the stop is hung: the queue carries on
  // on a fresh one.
  await vi.advanceTimersByTimeAsync(200)
  expect(worker.terminated).toBe(true)
  expect(FakeWorker.instance).not.toBe(worker)
  expect(FakeWorker.instance.searches().at(-1)).toMatchObject({ fen: BOARD_FEN })
})

it("tries the opponent's next search on a fresh worker after one gave up", async () => {
  setup()
  const first = useEngineStore.getState().playMove(PLAY_FEN, { depth: 2, multiPV: 2 })
  await vi.advanceTimersByTimeAsync(0)
  const dead = FakeWorker.instance
  await vi.advanceTimersByTimeAsync(PLAY_TIMEOUT_MS + PLAY_STOP_GRACE_MS)
  await expect(first).resolves.toBeNull()

  // "Take back and try again": the retry must not wait on the dead worker.
  const second = useEngineStore.getState().playMove(PLAY_FEN, { depth: 2, multiPV: 2 })
  await vi.advanceTimersByTimeAsync(0)
  const fresh = FakeWorker.instance
  expect(fresh).not.toBe(dead)
  const search = fresh.searches().at(-1)!
  expect(search).toMatchObject({ fen: PLAY_FEN })
  const searchId = (search as { searchId: number }).searchId
  fresh.emit({
    type: 'line',
    searchId,
    line: 'info depth 2 seldepth 2 multipv 1 score cp 20 nodes 40 nps 4000 time 10 pv e7e5',
  })
  fresh.emit({ type: 'line', searchId, line: 'bestmove e7e5' })
  const lines = await second
  expect(lines?.[0]?.pv[0]).toBe('e7e5')
  expect(dead.searches()).toHaveLength(1)
})
