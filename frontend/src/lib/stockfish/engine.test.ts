import { afterEach, expect, it, vi } from 'vite-plus/test'

import { StockfishEngine } from './engine'
import type { EngineWorkerCommand, EngineWorkerEvent } from './protocol'

class FakeWorker {
  static instance: FakeWorker
  onmessage: ((event: { data: EngineWorkerEvent }) => void) | null = null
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
  latestSearch() {
    const command = this.commands.filter((item) => item.type === 'analyze').at(-1)
    if (!command) throw new Error('No search')
    return command.searchId
  }
}

afterEach(() => vi.unstubAllGlobals())

it.each(['0000', '(none)'])('normalizes the terminal UCI move %s', (move) => {
  vi.stubGlobal('Worker', FakeWorker)
  const onBestMove = vi.fn()
  const engine = new StockfishEngine({
    onInfo: vi.fn(),
    onBestMove,
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn(),
  })
  engine.analyze('terminal')
  const worker = FakeWorker.instance
  worker.emit({ type: 'line', line: `bestmove ${move}`, searchId: worker.latestSearch() })
  expect(onBestMove).toHaveBeenCalledExactlyOnceWith(null)
})

it('rejects late results even when their moves are legal in the newly requested position', () => {
  vi.stubGlobal('Worker', FakeWorker)
  const callbacks = {
    onInfo: vi.fn(),
    onBestMove: vi.fn(),
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn(),
  }
  const engine = new StockfishEngine(callbacks)
  engine.analyze('position-a')
  const worker = FakeWorker.instance
  const first = worker.latestSearch()
  engine.analyze('position-b')
  const second = worker.latestSearch()
  const line = 'info depth 22 score cp 30 pv e2e4'
  worker.emit({ type: 'line', line, searchId: first })
  worker.emit({ type: 'line', line: 'bestmove e2e4', searchId: first })
  expect(callbacks.onInfo).not.toHaveBeenCalled()
  expect(callbacks.onBestMove).not.toHaveBeenCalled()
  worker.emit({ type: 'line', line, searchId: second })
  expect(callbacks.onInfo).toHaveBeenCalledTimes(1)
  engine.stop()
  worker.emit({ type: 'line', line: 'bestmove e2e4', searchId: second })
  expect(callbacks.onBestMove).not.toHaveBeenCalled()
  engine.analyze('position-b')
  expect(worker.latestSearch()).not.toBe(second)
  worker.emit({ type: 'line', line: 'bestmove d2d4', searchId: worker.latestSearch() })
  expect(callbacks.onBestMove).toHaveBeenCalledExactlyOnceWith('d2d4')
})

it('does not create an expensive worker merely to stop an idle engine', () => {
  const Worker = vi.fn()
  vi.stubGlobal('Worker', Worker)
  new StockfishEngine({
    onInfo: vi.fn(),
    onBestMove: vi.fn(),
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn(),
  }).stop()
  expect(Worker).not.toHaveBeenCalled()
})

it('hands a sparring search’s lines to the caller, never to analysis', async () => {
  vi.stubGlobal('Worker', FakeWorker)
  const callbacks = {
    onInfo: vi.fn(),
    onBestMove: vi.fn(),
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn(),
  }
  const engine = new StockfishEngine(callbacks)
  const lines = engine.play('sparring', { depth: 4, multiPV: 3 })
  const worker = FakeWorker.instance
  const command = worker.commands.at(-1)
  if (command?.type !== 'analyze') throw new Error('Expected a search')
  expect(command).toMatchObject({ fen: 'sparring', depth: 4, multiPV: 3 })
  const id = command.searchId
  worker.emit({ type: 'line', line: 'info depth 3 multipv 1 score cp 10 pv g8f6', searchId: id })
  worker.emit({
    type: 'line',
    line: 'info depth 4 multipv 1 score cp 30 pv g8f6 b1c3',
    searchId: id,
  })
  worker.emit({ type: 'line', line: 'info depth 4 multipv 2 score cp -45 pv e7e5', searchId: id })
  worker.emit({ type: 'line', line: 'bestmove g8f6', searchId: id })
  const result = await lines
  // The final line per candidate, in rank order.
  expect(result?.map((line) => [line.multipv, line.depth, line.score.value, line.pv[0]])).toEqual([
    [1, 4, 30, 'g8f6'],
    [2, 4, -45, 'e7e5'],
  ])
  // A shallow search is not an evaluation and must never be cached or uploaded.
  expect(callbacks.onInfo).not.toHaveBeenCalled()
  expect(callbacks.onBestMove).not.toHaveBeenCalled()
})

it('settles a superseded sparring search with nothing', async () => {
  vi.stubGlobal('Worker', FakeWorker)
  const engine = new StockfishEngine({
    onInfo: vi.fn(),
    onBestMove: vi.fn(),
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn(),
  })
  const stopped = engine.play('a', { depth: 4, multiPV: 8 })
  engine.stop()
  await expect(stopped).resolves.toBeNull()
  const superseded = engine.play('b', { depth: 4, multiPV: 8 })
  engine.analyze('c')
  await expect(superseded).resolves.toBeNull()
})

it('reports a worker that cannot be created through onError and settles init', async () => {
  vi.stubGlobal('Worker', undefined)
  const onError = vi.fn()
  const engine = new StockfishEngine({
    onInfo: vi.fn(),
    onBestMove: vi.fn(),
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError,
  })
  await expect(engine.init({ hash: 16, threads: 1 })).resolves.toBeUndefined()
  expect(onError).toHaveBeenCalledOnce()
  expect(onError.mock.calls[0][0]).toMatch(/Worker/)

  // A later init tries again rather than replaying the failure.
  vi.stubGlobal('Worker', FakeWorker)
  await engine.init({ hash: 16, threads: 1 })
  expect(FakeWorker.instance.commands.at(-1)).toMatchObject({ type: 'init', hash: 16, threads: 1 })
  expect(onError).toHaveBeenCalledOnce()
})

it('returns only the lines of the deepest depth a search reached', async () => {
  vi.stubGlobal('Worker', FakeWorker)
  const engine = new StockfishEngine({
    onInfo: vi.fn(),
    onBestMove: vi.fn(),
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn(),
  })
  const lines = engine.play('sparring', { depth: 6, multiPV: 3, movetime: 500 })
  const worker = FakeWorker.instance
  const command = worker.commands.at(-1)
  if (command?.type !== 'analyze') throw new Error('Expected a search')
  expect(command).toMatchObject({ depth: 6, multiPV: 3, movetime: 500 })
  const id = command.searchId
  // Stopped mid-iteration: rank 1 reached depth 6, ranks 2 and 3 did not.
  for (const line of [
    'info depth 5 multipv 1 score cp 20 pv g8f6',
    'info depth 5 multipv 2 score cp 15 pv e7e5',
    'info depth 5 multipv 3 score cp 90 pv d7d5',
    'info depth 6 multipv 1 score cp 25 pv g8f6',
  ]) {
    worker.emit({ type: 'line', line, searchId: id })
  }
  worker.emit({ type: 'line', line: 'bestmove g8f6', searchId: id })
  // A depth-5 score beside a depth-6 one is not a fair comparison.
  expect((await lines)?.map((line) => [line.multipv, line.depth])).toEqual([[1, 6]])
})

it('finishes a search early with what it reached, where stop gives up on it', async () => {
  vi.stubGlobal('Worker', FakeWorker)
  const engine = new StockfishEngine({
    onInfo: vi.fn(),
    onBestMove: vi.fn(),
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn(),
  })
  expect(engine.finish()).toBe(false)
  const lines = engine.play('review', { depth: 20, multiPV: 1 })
  const worker = FakeWorker.instance
  const id = worker.latestSearch()
  worker.emit({ type: 'line', line: 'info depth 19 score cp 40 pv e2e4 e7e5', searchId: id })
  expect(engine.finish()).toBe(true)
  expect(worker.commands.at(-1)).toEqual({ type: 'stop' })
  worker.emit({ type: 'line', line: 'bestmove e2e4', searchId: id })
  expect((await lines)?.map((line) => [line.depth, line.pv[0]])).toEqual([[19, 'e2e4']])
})

it('rejects a play search when the worker itself fails', async () => {
  vi.stubGlobal('Worker', FakeWorker)
  const onError = vi.fn()
  const engine = new StockfishEngine({
    onInfo: vi.fn(),
    onBestMove: vi.fn(),
    onReady: vi.fn(),
    onStatus: vi.fn(),
    onError,
  })
  const playing = engine.play('position', { depth: 2, multiPV: 2 })
  const worker = FakeWorker.instance as FakeWorker & {
    onerror: (event: { message: string; preventDefault: () => void }) => void
  }
  worker.onerror({ message: 'crashed', preventDefault: () => {} })
  await expect(playing).rejects.toThrow('crashed')
  expect(onError).toHaveBeenCalledWith('crashed')
})
