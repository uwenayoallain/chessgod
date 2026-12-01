#!/usr/bin/env node
/**
 * Batch Stockfish 19 WASM evaluator for built-in study course auditing.
 *
 * Reads a JSON object `{ fens: string[], depth?: number, workers?: number }`
 * from stdin and writes `{ depth, results: { [fen]: eval } }` to stdout.
 */

import { writeFileSync } from 'node:fs'
import { createEngine } from './sf19.mjs'

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

async function main() {
  const raw = await readStdin()
  const payload = JSON.parse(raw || '{}')
  const fens = Array.isArray(payload.fens) ? [...new Set(payload.fens)] : []
  const depth = Number(payload.depth) || 15
  const workerCount = Math.max(1, Math.min(Number(payload.workers) || 4, fens.length || 1))

  if (fens.length === 0) {
    process.stdout.write(JSON.stringify({ depth, results: {} }))
    return
  }

  const engines = await Promise.all(
    Array.from({ length: workerCount }, () => createEngine({ threads: 1, hash: 64 })),
  )

  const results = {}
  let cursor = 0
  let completed = 0

  async function runWorker(engine) {
    while (true) {
      const idx = cursor++
      if (idx >= fens.length) break
      const fen = fens[idx]
      try {
        const res = await engine.analyse(fen, depth, { multiPV: 1 })
        results[fen] = {
          depth: res.depth,
          evalCp: res.evalCp,
          evalMate: res.evalMate,
          bestMoveUci: res.bestMoveUci,
          pvUci: res.pvUci,
          terminal: res.terminal,
        }
      } catch (err) {
        results[fen] = { error: String(err?.message || err) }
      }
      completed++
      if (completed % 100 === 0 || completed === fens.length) {
        process.stderr.write(`[sf19-audit] ${completed}/${fens.length} positions\n`)
      }
    }
  }

  try {
    await Promise.all(engines.map((engine) => runWorker(engine)))
  } finally {
    for (const engine of engines) engine.close()
  }

  const outJson = JSON.stringify({ depth, results })
  if (payload.outputPath) {
    writeFileSync(payload.outputPath, outJson, 'utf8')
    process.exit(0)
  }
  await new Promise((resolve) => {
    if (process.stdout.write(outJson)) {
      resolve()
    } else {
      process.stdout.once('drain', resolve)
    }
  })
  // Stockfish wasm threads can keep the event loop alive briefly after close().
  process.exit(0)
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`)
  process.exit(1)
})
