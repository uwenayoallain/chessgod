// Full Stockfish 19 rather than the smallnet build: analysis quality matters
// more than saving a few seconds on the one-time engine load.
const STOCKFISH_MODULE_PATH = '/stockfish/sf_19.js'
// The same search with one instruction changed: the network's dot products use
// the CPU's own multiply-add (wasm relaxed SIMD). Measured over ten library
// positions at depth 22: 450k nodes a second against 373k, and the same
// 15,997,271 nodes, moves and scores. The instruction is loosely specified
// only for inputs over 127, and the network's activations are clipped to 127.
const STOCKFISH_RELAXED_MODULE_PATH = '/stockfish/sf_19_relaxed-simd.js'
const STOCKFISH_ASSET_BASE_PATH = '/stockfish/'

// A module holding one relaxed-SIMD instruction (wasm-feature-detect's probe).
const RELAXED_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 65, 1, 253, 15,
  65, 2, 253, 15, 253, 128, 2, 11,
])

type Validate = (bytes: Uint8Array<ArrayBuffer>) => boolean

export function supportsRelaxedSimd(
  validate: Validate | null | undefined = globalThis.WebAssembly?.validate,
) {
  try {
    return validate?.(RELAXED_SIMD_PROBE) === true
  } catch {
    return false
  }
}

/**
 * The engine builds to try, fastest first. Plain sf_19 is always last, so a
 * browser that accepts the probe and still cannot start the relaxed build
 * loads the one every browser here can run.
 */
export function getStockfishModuleUrls(origin: string, relaxedSimd = supportsRelaxedSimd()) {
  const paths = relaxedSimd
    ? [STOCKFISH_RELAXED_MODULE_PATH, STOCKFISH_MODULE_PATH]
    : [STOCKFISH_MODULE_PATH]
  return paths.map((path) => new URL(path, origin).href)
}

export function getStockfishNnueUrl(origin: string, filename: string) {
  return new URL(`${STOCKFISH_ASSET_BASE_PATH}${filename}`, origin).href
}
