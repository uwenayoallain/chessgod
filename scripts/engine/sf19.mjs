/**
 * Headless driver for Stockfish 19: the browser's build, or the same search
 * compiled for this CPU.
 *
 * Used by offline measurements and the resource-limited crawler. Both follow
 * the browser's pinned-build, verified-network and exact-score contract. Which
 * build answers is a question of speed only: a native binary is used when one
 * is present and reproduces the pinned search (`native.mjs`), and the wasm
 * build otherwise, in its relaxed-SIMD variant where this Node supports it.
 * Every one of them visits the same nodes and reports the same scores.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PINNED_NNUE, verifyNnueBytes } from './nnue.mjs'
import { engineTimeouts } from './timeouts.mjs'
import { readyEngine } from './ready.mjs'
import { nativeBinaryPath, openNative } from './native.mjs'

const ASSET_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../frontend/public/stockfish',
)

// A module using one relaxed-SIMD instruction (wasm-feature-detect's probe).
const RELAXED_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0,
  65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11,
])

/**
 * Which wasm build to load. The relaxed-SIMD one uses the CPU's own
 * multiply-add for the network's dot products (20% more nodes a second,
 * measured) and is the same search: the instruction is only loosely specified
 * for inputs the network never produces.
 */
export function wasmVariant({ dir = ASSET_DIR, supported = WebAssembly.validate(RELAXED_SIMD_PROBE) } = {}) {
  const relaxed = 'sf_19_relaxed-simd'
  if (supported && existsSync(path.join(dir, `${relaxed}.js`)) && existsSync(path.join(dir, `${relaxed}.wasm`))) {
    return relaxed
  }
  return 'sf_19'
}

async function openWasm() {
  const variant = wasmVariant()
  const { default: Sf } = await import(path.join(ASSET_DIR, `${variant}.js`))
  const engine = await Sf({
    wasmBinary: readFileSync(path.join(ASSET_DIR, `${variant}.wasm`)),
    locateFile: (file) => path.join(ASSET_DIR, file),
    print: () => {},
    printErr: () => {},
  })

  const netName = engine.getRecommendedNnue(0)
  if (netName !== PINNED_NNUE) throw new Error(`Unexpected Stockfish 19 network: ${netName}`)
  // Buffer already implements Uint8Array: avoid another full model-sized copy.
  const netBytes = verifyNnueBytes(netName, readFileSync(path.join(ASSET_DIR, netName)))
  engine.setNnueBuffer(netBytes, 0)
  return { engine, kind: variant === 'sf_19' ? 'wasm' : 'wasm-relaxed-simd' }
}

// A native binary that failed its proof is not asked again by every engine of
// a pool; the reason is reported once.
let nativeRefused = null

/**
 * Open the fastest engine allowed. `STOCKFISH_ENGINE` is `auto` (native when
 * a proven binary is there, else wasm), `native` (fail rather than fall back)
 * or `wasm`.
 */
async function openEngine(choice) {
  if (choice !== 'auto' && choice !== 'native' && choice !== 'wasm') {
    throw new Error(`STOCKFISH_ENGINE must be auto, native or wasm, not "${choice}"`)
  }
  if (choice !== 'wasm') {
    const binary = nativeBinaryPath()
    if (choice === 'native' && !binary) {
      throw new Error('STOCKFISH_ENGINE=native but no binary was found (set STOCKFISH_BIN or run `make engine-native`)')
    }
    if (binary && (choice === 'native' || !nativeRefused)) {
      try {
        return { engine: await openNative(binary), kind: 'native' }
      } catch (error) {
        if (choice === 'native') throw error
        nativeRefused = error
        console.error(`native Stockfish not used, falling back to wasm: ${error.message}`)
      }
    }
  }
  return openWasm()
}

/** Parse the score from a UCI `info` line, in centipawns from White's side. */
export function parseInfoLine(line, sideToMove) {
  if (/\b(?:lowerbound|upperbound)\b/.test(line)) return null
  const depth = /\bdepth (\d+)/.exec(line)
  const cp = /\bscore cp (-?\d+)/.exec(line)
  const mate = /\bscore mate (-?\d+)/.exec(line)
  const pv = /\bpv (.+)$/.exec(line)
  const multipv = /\bmultipv (\d+)/.exec(line)
  if (!depth || (!cp && !mate)) return null
  // Stockfish reports from the side to move; the database stores White's view.
  const perspective = sideToMove === 'b' ? -1 : 1
  return {
    depth: Number(depth[1]),
    evalCp: cp ? Number(cp[1]) * perspective : null,
    evalMate: mate ? Number(mate[1]) * perspective : null,
    bestMoveUci: pv ? pv[1].split(' ')[0] : null,
    pvUci: pv ? pv[1] : null,
    multipv: multipv ? Number(multipv[1]) : 1,
  }
}

export function finishSearch(best, move, depth) {
  if (move === '(none)' || move === '0000') {
    return { depth, evalCp: null, evalMate: null, bestMoveUci: null, pvUci: null, terminal: true }
  }
  // A legal bestmove with no exact PV is an incomplete search, not evidence
  // of checkmate/stalemate. Never silently classify it as a terminal board.
  if (!best?.bestMoveUci || !best.pvUci) {
    throw new Error('search finished without an exact scored principal variation')
  }
  // A later bound-only line may change the final choice without providing an
  // exact score for it. Do not promote the older scored move to rank-one data.
  if (move !== best.bestMoveUci || move !== best.pvUci.split(/\s+/)[0]) {
    throw new Error('final bestmove does not match the exact scored principal variation')
  }
  return { ...best, terminal: false }
}

export async function createEngine({
  threads = 1,
  hash = 256,
  kind: choice = process.env.STOCKFISH_ENGINE ?? 'auto',
} = {}) {
  const { search: SEARCH_TIMEOUT_MS, grace: STOP_GRACE_MS } = engineTimeouts()
  const { engine, kind } = await openEngine(choice)

  await readyEngine(engine, { threads, hash })

  let onLine = () => {}
  engine.listen = (line) => onLine(line)
  // Set while a search is running: ends it as a failure of the engine itself.
  let failSearch = null
  engine.onError = (message) => {
    const error = Object.assign(new Error(`Stockfish: ${message}`), { fatal: true })
    if (kind !== 'native') throw error
    // The process is gone. Nothing more will arrive from it, so the search in
    // hand fails now rather than at its timeout, and the engine is never
    // handed another.
    poisoned = true
    failSearch?.(error)
  }

  // Abandoning a search does not stop the engine. Reject on a timer and the
  // search keeps running, so its `bestmove` lands in the *next* search's
  // handler and that position is stored with another position's evaluation —
  // silently, because the numbers are real, just attached to the wrong board.
  // Seen in the wild: one timeout at depth 34 poisoned every later search on
  // that engine until the server's own validator started rejecting the batch.
  // So: ask the engine to stop, wait for the `bestmove` that proves it has,
  // and tag every search so a straggler from an older one is ignored.
  let generation = 0
  let searching = false
  let poisoned = false
  // Ends the search in hand without an answer (see `stop`); null when idle.
  let cancelSearch = null

  /**
   * Search one position and resolve with the deepest info line seen.
   *
   * With `multiPV` above one, `lines` holds every ranked line of the last
   * depth the engine completed for all of them, so the candidates are
   * compared inside one search — what a repertoire choice needs.
   */
  function analyse(fen, depth, { multiPV = 1 } = {}) {
    if (poisoned) return Promise.reject(Object.assign(
      new Error('engine did not stop; cannot safely reuse it'), { fatal: true },
    ))
    if (searching) return Promise.reject(new Error('engine already has an active search'))
    searching = true
    const sideToMove = fen.split(' ')[1] ?? 'w'
    const mine = ++generation
    return new Promise((resolve, reject) => {
      let best = null
      const ranked = new Map()
      let timedOut = false
      let cancelled = false
      const softTimer = setTimeout(() => {
        timedOut = true
        engine.uci('stop')
      }, SEARCH_TIMEOUT_MS)
      // UCI output has no search ID. A generation tag on our listener cannot
      // identify late output once a new listener is installed: never reuse a
      // worker that did not acknowledge stop.
      let hardTimer = setTimeout(() => {
        clearTimeout(softTimer)
        poisoned = true
        searching = false
        cancelSearch = null
        failSearch = null
        onLine = () => {}
        reject(Object.assign(new Error(`engine did not stop after ${SEARCH_TIMEOUT_MS}ms at depth ${depth}`), { fatal: true }))
      }, SEARCH_TIMEOUT_MS + STOP_GRACE_MS)
      failSearch = (error) => {
        clearTimeout(softTimer)
        clearTimeout(hardTimer)
        searching = false
        cancelSearch = null
        failSearch = null
        onLine = () => {}
        reject(error)
      }
      cancelSearch = () => {
        if (cancelled) return
        cancelled = true
        clearTimeout(softTimer)
        engine.uci('stop')
        // Shutting down: wait for the acknowledgement only as long as a stop
        // normally takes, and never reuse an engine that did not give it.
        clearTimeout(hardTimer)
        hardTimer = setTimeout(() => {
          poisoned = true
          searching = false
          cancelSearch = null
          failSearch = null
          onLine = () => {}
          reject(Object.assign(new Error('search cancelled; engine did not acknowledge stop'), { cancelled: true }))
        }, STOP_GRACE_MS)
      }

      onLine = (line) => {
        // A straggler from a search we already gave up on.
        if (mine !== generation) return
        if (line.startsWith('info depth')) {
          const info = parseInfoLine(line, sideToMove)
          if (!info) return
          const previous = ranked.get(info.multipv)
          if (!previous || info.depth >= previous.depth) ranked.set(info.multipv, info)
          // Keep the deepest completed line; Stockfish can finish past the ask.
          if (info.multipv === 1 && (!best || info.depth >= best.depth)) best = info
          return
        }
        if (line.startsWith('bestmove')) {
          clearTimeout(softTimer)
          clearTimeout(hardTimer)
          searching = false
          cancelSearch = null
          failSearch = null
          onLine = () => {}
          if (cancelled) {
            // Stopped on request, short of its depth: not an answer to store.
            reject(Object.assign(new Error(`search cancelled at depth ${best?.depth ?? 0}`), { cancelled: true }))
            return
          }
          if (timedOut) {
            // The engine has drained and is idle again, so the next search on
            // it starts clean. This one simply has no trustworthy answer.
            reject(new Error(`timeout at depth ${depth}`))
            return
          }
          const move = line.split(' ')[1]
          try {
            const result = finishSearch(best, move, depth)
            // Only lines searched as deep as the best one belong to its search.
            result.lines = result.terminal
              ? []
              : [...ranked.values()]
                  .filter((info) => info.depth === result.depth && info.pvUci)
                  .sort((a, b) => a.multipv - b.multipv)
            resolve(result)
          } catch (error) {
            reject(error)
          }
        }
      }
      try {
        engine.uci(`setoption name MultiPV value ${multiPV}`)
        engine.uci(`position fen ${fen}`)
        engine.uci(`go depth ${depth}`)
      } catch (error) {
        poisoned = true
        failSearch(Object.assign(error, { fatal: true }))
      }
    })
  }

  /**
   * End the search in hand, if any. Its promise rejects with `cancelled`
   * rather than resolving with a shallower answer than was asked for, so a
   * search stopped for shutdown is never stored as if it had finished.
   */
  function stop() {
    cancelSearch?.()
  }

  /**
   * Stop and retire this engine. A native process is killed, which gives its
   * memory back at once. The wasm build exposes no shutdown and `quit` aborts
   * the module, so a closed wasm engine is simply never searched again; its
   * memory goes with the process.
   */
  function close() {
    stop()
    poisoned = true
    if (kind === 'native') {
      failSearch?.(Object.assign(new Error('engine closed'), { cancelled: true }))
      engine.kill()
    }
  }

  return { analyse, stop, close, netName: PINNED_NNUE, kind }
}
