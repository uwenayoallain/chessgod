import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vite-plus/test'

import { isContentNamed, isKeptFile } from '../scripts/content-named'

const root = mkdtempSync(join(tmpdir(), 'content-named-'))
mkdirSync(join(root, 'assets'))
mkdirSync(join(root, 'stockfish'))
writeFileSync(join(root, 'assets', 'index-Dc4w3GbL.js'), '')
writeFileSync(join(root, 'stockfish', 'nn-1a298aa575a0.nnue'), '')
writeFileSync(join(root, 'stockfish', 'sf_19.js'), '')
writeFileSync(join(root, 'index.html'), '')
afterAll(() => rmSync(root, { recursive: true, force: true }))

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

it('keeps a content-named answer only when the file is there', () => {
  expect(isKeptFile(root, '/assets/index-Dc4w3GbL.js')).toBe(true)
  expect(isKeptFile(root, '/stockfish/nn-1a298aa575a0.nnue?retry=1')).toBe(true)
  // A name with no file is answered with the app's HTML, whose revalidation
  // is a 304 that looks like any other.
  expect(isKeptFile(root, '/assets/index-CqoQ0zHa.js')).toBe(false)
  expect(isKeptFile(root, '/stockfish/nn-000000000000.nnue')).toBe(false)
  expect(isKeptFile(root, '/assets/')).toBe(false)
})

it('never keeps a file outside the names that change with their bytes', () => {
  expect(isKeptFile(root, '/stockfish/sf_19.js')).toBe(false)
  expect(isKeptFile(root, '/index.html')).toBe(false)
  expect(isKeptFile(root, '/assets/../index.html')).toBe(false)
  expect(isKeptFile(root, '/assets/%2e%2e/index.html')).toBe(false)
  expect(isKeptFile(root, '/assets/%E0%A4%A')).toBe(false)
  expect(isKeptFile(root, undefined)).toBe(false)
})
