import { describe, expect, it } from 'vite-plus/test'

import { getStockfishModuleUrls, getStockfishNnueUrl, supportsRelaxedSimd } from './asset-url'

describe('getStockfishModuleUrls', () => {
  it('offers only the plain build where relaxed SIMD is missing', () => {
    expect(getStockfishModuleUrls('http://localhost:5173', false)).toEqual([
      'http://localhost:5173/stockfish/sf_19.js',
    ])
  })

  it('tries the relaxed-SIMD build first and keeps the plain one behind it', () => {
    expect(getStockfishModuleUrls('http://localhost:5173', true)).toEqual([
      'http://localhost:5173/stockfish/sf_19_relaxed-simd.js',
      'http://localhost:5173/stockfish/sf_19.js',
    ])
  })
})

describe('supportsRelaxedSimd', () => {
  it('asks the browser to validate a module that uses the instruction', () => {
    const seen: Uint8Array[] = []
    const validate = (bytes: Uint8Array) => {
      seen.push(bytes)
      return true
    }
    expect(supportsRelaxedSimd(validate)).toBe(true)
    // "\0asm", version 1.
    expect(Array.from(seen[0].slice(0, 8))).toEqual([0, 97, 115, 109, 1, 0, 0, 0])
  })

  it('reads a refusal, a throw or no WebAssembly at all as unsupported', () => {
    expect(supportsRelaxedSimd(() => false)).toBe(false)
    expect(
      supportsRelaxedSimd(() => {
        throw new Error('CSP')
      }),
    ).toBe(false)
    expect(supportsRelaxedSimd(null as never)).toBe(false)
  })
})

describe('getStockfishNnueUrl', () => {
  it('builds an absolute public URL for the requested nnue file', () => {
    expect(getStockfishNnueUrl('http://localhost:5173', 'nn-1a298aa575a0.nnue')).toBe(
      'http://localhost:5173/stockfish/nn-1a298aa575a0.nnue',
    )
  })
})
