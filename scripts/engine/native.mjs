/**
 * A native Stockfish 19 process behind the interface the wasm module has.
 *
 * The wasm build is the browser's engine, and Node can run it, but wasm stops
 * at 128-bit SIMD: on this box it searches ~370k nodes a second where the same
 * source compiled for the CPU (AVX-512, profile-guided) searches ~910k. A
 * crawl is limited by heat, so nodes per joule is positions per hour.
 *
 * "The same source" is the whole condition, and it is checked rather than
 * trusted. The wasm build is official Stockfish at the `sf_19` tag plus a
 * patch that only changes the glue (how lines get in and out, how the network
 * is loaded); `build-native.sh` builds that tag. A single-threaded search from
 * an empty hash is deterministic, so two builds of the same search visit
 * exactly the same number of nodes: `IDENTITY` pins that number for one
 * position, every native engine has to reproduce it before it is given work,
 * and a test holds the wasm build to the same number. A binary that is some
 * other Stockfish, some other network or a miscompile does not get past it.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PINNED_NNUE } from './nnue.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** What the `sf_19` tag reports as `id name`; a development build names its date. */
export const NATIVE_ENGINE_NAME = 'Stockfish 19'

/**
 * One position, searched on one thread from an empty 16MB hash. The node count
 * is a fingerprint of the search and the network together.
 */
export const IDENTITY = Object.freeze({
  fen: 'r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P1B2/2P1PN2/PP1NBPPP/R2Q1RK1 b - - 5 8',
  depth: 14,
  hash: 16,
  nodes: 36394,
  bestMove: 'f6h5',
})

/** Where a binary is looked for: STOCKFISH_BIN, else the host build's output. */
export function nativeBinaryPath(env = process.env) {
  const candidate = env.STOCKFISH_BIN || path.join(HERE, 'bin', 'stockfish-19')
  return existsSync(candidate) ? candidate : null
}

/** Read the lines a fingerprint search printed. */
export function readFingerprint(lines) {
  let nodes = null
  let bestMove = null
  for (const line of lines) {
    if (line.startsWith('info depth')) {
      const found = /\bnodes (\d+)/.exec(line)
      if (found) nodes = Number(found[1])
    } else if (line.startsWith('bestmove')) {
      bestMove = line.split(' ')[1] ?? null
    }
  }
  return { nodes, bestMove }
}

/** Why these `uci` lines are not the pinned engine, or null when they are. */
export function identityProblem(uciLines, fingerprint, expected = IDENTITY) {
  const name = uciLines.find((line) => line.startsWith('id name '))?.slice('id name '.length)
  if (name !== NATIVE_ENGINE_NAME) return `it calls itself "${name ?? 'nothing'}", not "${NATIVE_ENGINE_NAME}"`
  const net = /^option name EvalFile type string default (\S+)/m.exec(uciLines.join('\n'))?.[1]
  if (net !== PINNED_NNUE) return `its network is ${net ?? 'unknown'}, not ${PINNED_NNUE}`
  if (fingerprint.nodes !== expected.nodes || fingerprint.bestMove !== expected.bestMove) {
    return `it searched ${fingerprint.nodes} nodes for ${fingerprint.bestMove} where the pinned build ` +
      `searches ${expected.nodes} for ${expected.bestMove}`
  }
  return null
}

/**
 * Start the binary and expose it like the wasm module: `uci(command)` in,
 * `listen(line)` out, `onError(message)` when the process is gone.
 */
export function spawnNative(binary) {
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'] })
  const transport = {
    listen: () => {},
    onError: () => {},
    dead: false,
    uci(command) {
      if (transport.dead) throw new Error('the Stockfish process has exited')
      child.stdin.write(`${command}\n`)
    },
    kill() {
      transport.dead = true
      child.kill('SIGKILL')
    },
  }
  let pending = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    pending += chunk
    let end = pending.indexOf('\n')
    while (end !== -1) {
      const line = pending.slice(0, end).trimEnd()
      pending = pending.slice(end + 1)
      if (line) transport.listen(line)
      end = pending.indexOf('\n')
    }
  })
  const gone = (reason) => {
    if (transport.dead) return
    transport.dead = true
    transport.onError(reason)
  }
  child.on('error', (error) => gone(error.message))
  child.on('exit', (code, signal) => gone(`process exited (${signal ?? `code ${code}`})`))
  // A write to a process that has died must not take the crawler with it.
  child.stdin.on('error', () => {})
  return transport
}

/** Send commands, then collect lines until one starts with `until`. */
function exchange(transport, commands, until, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lines = []
    const done = (error) => {
      clearTimeout(timer)
      transport.listen = () => {}
      transport.onError = () => {}
      if (error) reject(error)
      else resolve(lines)
    }
    const timer = setTimeout(() => done(new Error(`no "${until}" within ${timeoutMs}ms`)), timeoutMs)
    transport.onError = (message) => done(new Error(message))
    transport.listen = (line) => {
      lines.push(line)
      if (line.startsWith(until)) done()
    }
    try {
      for (const command of commands) transport.uci(command)
    } catch (error) {
      done(error)
    }
  })
}

/**
 * Run the fingerprint search on anything that speaks `uci` / `listen`, the
 * wasm module included, and leave the engine with an empty hash afterwards.
 */
export async function searchFingerprint(transport, { timeoutMs = 15_000, expected = IDENTITY } = {}) {
  await exchange(transport, [
    'setoption name Threads value 1',
    `setoption name Hash value ${expected.hash}`,
    'isready',
  ], 'readyok', timeoutMs)
  const lines = await exchange(transport, [
    'ucinewgame',
    `position fen ${expected.fen}`,
    `go depth ${expected.depth}`,
  ], 'bestmove', timeoutMs)
  // The fingerprint search must not leave anything behind for the first real
  // one; the caller's Hash size reallocates the table as well.
  await exchange(transport, ['ucinewgame', 'isready'], 'readyok', timeoutMs)
  return readFingerprint(lines)
}

/**
 * Start a native engine and prove it is the pinned build before returning it.
 * Rejects (and kills the process) when it is not.
 */
export async function openNative(binary, { timeoutMs = 15_000, expected = IDENTITY } = {}) {
  const transport = spawnNative(binary)
  try {
    const uciLines = await exchange(transport, ['uci'], 'uciok', timeoutMs)
    const fingerprint = await searchFingerprint(transport, { timeoutMs, expected })
    const problem = identityProblem(uciLines, fingerprint, expected)
    if (problem) throw new Error(`${binary} is not the pinned Stockfish 19: ${problem}`)
    return transport
  } catch (error) {
    transport.kill()
    throw error
  }
}
