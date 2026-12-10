/**
 * A native binary is trusted only after it reproduces the pinned search.
 *
 * The crawler stores what its engine reports under the browser engine's name,
 * so "some Stockfish on the PATH" is not good enough: another version, another
 * network or a broken build would write plausible numbers that are not the
 * contract's. These tests drive a stand-in process, so they need no real
 * binary. Run with `node --test`.
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { IDENTITY, identityProblem, nativeBinaryPath, openNative, readFingerprint } from './native.mjs'
import { PINNED_NNUE } from './nnue.mjs'
import { createEngine } from './sf19.mjs'

const UCI_LINES = [
  'id name Stockfish 19',
  'id author the Stockfish developers (see AUTHORS file)',
  `option name EvalFile type string default ${PINNED_NNUE}`,
  'uciok',
]
const PINNED = { nodes: IDENTITY.nodes, bestMove: IDENTITY.bestMove }

test('the fingerprint is the last node count and the move of the search', () => {
  assert.deepEqual(readFingerprint([
    'info string Using 1 thread',
    'info depth 13 seldepth 18 multipv 1 score cp -20 nodes 21000 nps 800000 pv f6h5',
    'info depth 14 seldepth 20 multipv 1 score cp -22 nodes 36394 nps 800000 pv f6h5 f4e5',
    'bestmove f6h5 ponder f4e5',
  ]), { nodes: 36394, bestMove: 'f6h5' })
  assert.deepEqual(readFingerprint([]), { nodes: null, bestMove: null })
})

test('the pinned build is accepted', () => {
  assert.equal(identityProblem(UCI_LINES, PINNED), null)
})

test('another version, another network or another search is refused, with the reason', () => {
  const dev = ['id name Stockfish dev-20261101-abcdef12', ...UCI_LINES.slice(1)]
  assert.match(identityProblem(dev, PINNED), /calls itself "Stockfish dev-20261101-abcdef12"/)
  const otherNet = [UCI_LINES[0], 'option name EvalFile type string default nn-000000000000.nnue']
  assert.match(identityProblem(otherNet, PINNED), /network is nn-000000000000\.nnue/)
  assert.match(identityProblem(UCI_LINES, { ...PINNED, nodes: PINNED.nodes + 1 }), /searched 36395 nodes/)
  assert.match(identityProblem(UCI_LINES, { ...PINNED, bestMove: 'e8g8' }), /for e8g8/)
  assert.match(identityProblem([], PINNED), /calls itself "nothing"/)
})

test('a binary is looked for at STOCKFISH_BIN and is absent when the file is', () => {
  assert.equal(nativeBinaryPath({ STOCKFISH_BIN: process.execPath }), process.execPath)
  assert.equal(nativeBinaryPath({ STOCKFISH_BIN: '/nowhere/stockfish-19' }), null)
})

// A process that speaks enough UCI to be asked the fingerprint question.
function standIn({ nodes = IDENTITY.nodes, name = 'Stockfish 19', diesOnSearch = 0 } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chessgod-engine-'))
  const file = path.join(dir, 'stand-in.mjs')
  writeFileSync(file, `#!${process.execPath}
import readline from 'node:readline'
const say = (line) => process.stdout.write(line + '\\n')
let searches = 0
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === 'uci') {
    say('id name ${name}')
    say('option name EvalFile type string default ${PINNED_NNUE}')
    say('uciok')
  } else if (line === 'isready') say('readyok')
  else if (line.startsWith('go')) {
    searches += 1
    if (searches === ${diesOnSearch}) process.exit(3)
    say('info depth ${IDENTITY.depth} multipv 1 score cp -22 nodes ${nodes} pv ${IDENTITY.bestMove}')
    say('bestmove ${IDENTITY.bestMove}')
  }
})
`)
  chmodSync(file, 0o755)
  return file
}

test('a process that reproduces the pinned search is opened', async () => {
  const engine = await openNative(standIn())
  engine.kill()
})

test('a process that searches something else is refused and not left running', async () => {
  await assert.rejects(
    () => openNative(standIn({ nodes: IDENTITY.nodes - 7 })),
    /is not the pinned Stockfish 19: it searched 36387 nodes/,
  )
  await assert.rejects(
    () => openNative(standIn({ name: 'Stockfish 18' })),
    /calls itself "Stockfish 18"/,
  )
})

test('a file that cannot be run is refused quickly, not waited on', async () => {
  const started = Date.now()
  await assert.rejects(() => openNative('/nowhere/stockfish-19'), /ENOENT/)
  assert.ok(Date.now() - started < 5_000)
})

test('an engine that dies mid-search fails that search at once and is never reused', async () => {
  const previous = process.env.STOCKFISH_BIN
  process.env.STOCKFISH_BIN = standIn({ diesOnSearch: 2 })
  try {
    const engine = await createEngine({ threads: 1, hash: 16, kind: 'native' })
    assert.equal(engine.kind, 'native')
    const started = Date.now()
    await assert.rejects(
      () => engine.analyse(IDENTITY.fen, 22),
      (error) => error.fatal === true && /process exited \(code 3\)/.test(error.message),
    )
    assert.ok(Date.now() - started < 5_000, 'did not wait for the search timeout')
    await assert.rejects(() => engine.analyse(IDENTITY.fen, 22), (error) => error.fatal === true)
  } finally {
    if (previous === undefined) delete process.env.STOCKFISH_BIN
    else process.env.STOCKFISH_BIN = previous
  }
})

test('asked for the native engine with none installed, the driver says so', async () => {
  const previous = process.env.STOCKFISH_BIN
  process.env.STOCKFISH_BIN = '/nowhere/stockfish-19'
  try {
    await assert.rejects(() => createEngine({ kind: 'native' }), /no binary was found/)
  } finally {
    if (previous === undefined) delete process.env.STOCKFISH_BIN
    else process.env.STOCKFISH_BIN = previous
  }
})
