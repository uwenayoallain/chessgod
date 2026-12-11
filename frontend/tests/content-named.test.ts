import { expect, it } from 'vite-plus/test'

import { isContentNamed } from '../scripts/content-named'

it('keeps hashed chunks and the hash-named network for good', () => {
  expect(isContentNamed('/assets/index-Dc4w3GbL.js')).toBe(true)
  expect(isContentNamed('/stockfish/nn-1a298aa575a0.nnue')).toBe(true)
  expect(isContentNamed('/stockfish/nn-1a298aa575a0.nnue?retry=1')).toBe(true)
})

it('never keeps a file whose name can outlive its bytes', () => {
  // The engine's glue and binary keep their names across package releases.
  expect(isContentNamed('/stockfish/sf_19.js')).toBe(false)
  expect(isContentNamed('/stockfish/sf_19_relaxed-simd.wasm')).toBe(false)
  expect(isContentNamed('/stockfish/nn-latest.nnue')).toBe(false)
  expect(isContentNamed('/stockfish/nn-1a298aa575a0.nnue.part')).toBe(false)
  expect(isContentNamed('/index.html')).toBe(false)
  expect(isContentNamed('/')).toBe(false)
  expect(isContentNamed(undefined)).toBe(false)
})
