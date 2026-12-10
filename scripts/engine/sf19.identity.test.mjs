/**
 * Every build the driver can load searches the same tree.
 *
 * The crawler and the browser write to one table under one engine name, so a
 * faster build is only acceptable if it is the same search. A single-threaded
 * search from an empty hash is deterministic: the browser's wasm build, its
 * relaxed-SIMD variant and the native binary must each visit exactly the
 * pinned number of nodes, and return the same line for a position searched
 * through the driver. The native half runs when a binary is installed
 * (`make engine-native`, or STOCKFISH_BIN).
 *
 * Drives the real engines, so it is slower than the pure tests. Run with
 * `node --test`.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

import { IDENTITY, nativeBinaryPath, openNative, searchFingerprint } from './native.mjs'
import { PINNED_NNUE } from './nnue.mjs'
import { createEngine, wasmVariant } from './sf19.mjs'

const ASSET_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend/public/stockfish')
const PINNED = { nodes: IDENTITY.nodes, bestMove: IDENTITY.bestMove }
const MIDDLEGAME = 'r2q1rk1/pp1bbppp/2n1pn2/3p4/3P1B2/2NBPN2/PP3PPP/R2Q1RK1 w - - 4 10'

// Let the runner report the last result before the wasm threads are dropped.
after(() => { setTimeout(() => process.exit(process.exitCode ?? 0), 50) })

async function wasmFingerprint(variant) {
  const { default: Sf } = await import(path.join(ASSET_DIR, `${variant}.js`))
  const engine = await Sf({
    wasmBinary: readFileSync(path.join(ASSET_DIR, `${variant}.wasm`)),
    locateFile: (file) => path.join(ASSET_DIR, file),
    print: () => {},
    printErr: () => {},
  })
  engine.setNnueBuffer(readFileSync(path.join(ASSET_DIR, PINNED_NNUE)), 0)
  engine.uci('uci')
  return searchFingerprint(engine)
}

test('the browser wasm build searches the pinned tree', async () => {
  assert.deepEqual(await wasmFingerprint('sf_19'), PINNED)
})

const relaxed = existsSync(path.join(ASSET_DIR, 'sf_19_relaxed-simd.wasm'))
test('the relaxed-SIMD wasm build searches the same tree', { skip: !relaxed }, async () => {
  assert.equal(wasmVariant(), 'sf_19_relaxed-simd')
  assert.deepEqual(await wasmFingerprint('sf_19_relaxed-simd'), PINNED)
})

test('without relaxed SIMD, or without its files, the plain build is chosen', () => {
  assert.equal(wasmVariant({ supported: false }), 'sf_19')
  assert.equal(wasmVariant({ dir: '/nowhere', supported: true }), 'sf_19')
})

const binary = nativeBinaryPath()
test('the native build searches the same tree', { skip: !binary }, async () => {
  const engine = await openNative(binary)
  engine.kill()
})

test('native and wasm return the same line through the driver', { skip: !binary }, async () => {
  const native = await createEngine({ threads: 1, hash: 32, kind: 'native' })
  const wasm = await createEngine({ threads: 1, hash: 32, kind: 'wasm' })
  assert.equal(native.kind, 'native')
  assert.notEqual(wasm.kind, 'native')
  try {
    const [a, b] = await Promise.all([native.analyse(MIDDLEGAME, 16), wasm.analyse(MIDDLEGAME, 16)])
    assert.deepEqual(a, b)
    const [many, same] = await Promise.all([
      native.analyse(MIDDLEGAME, 12, { multiPV: 3 }),
      wasm.analyse(MIDDLEGAME, 12, { multiPV: 3 }),
    ])
    assert.equal(many.lines.length, 3)
    assert.deepEqual(many, same)
  } finally {
    native.close()
    wasm.close()
  }
})

test('an unknown engine choice is an error, not a silent default', async () => {
  await assert.rejects(() => createEngine({ kind: 'fastest' }), /must be auto, native or wasm/)
})
