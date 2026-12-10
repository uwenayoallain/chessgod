/**
 * Hold a native Stockfish binary to the pinned search before it is installed.
 *
 *   node scripts/engine/verify-native.mjs <binary>
 *
 * Exits 1 with the reason when the binary is not Stockfish 19 with the pinned
 * network searching exactly what the browser's wasm build searches.
 */

import { IDENTITY, openNative } from './native.mjs'

const binary = process.argv[2]
if (!binary) {
  console.error('usage: node verify-native.mjs <binary>')
  process.exit(2)
}

try {
  const engine = await openNative(binary)
  engine.kill()
  console.log(`${binary}: Stockfish 19, pinned network, ${IDENTITY.nodes} nodes at depth ${IDENTITY.depth} as pinned`)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
