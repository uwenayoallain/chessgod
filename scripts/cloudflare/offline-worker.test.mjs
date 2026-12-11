import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import worker from './offline-worker.js'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

/** Runs the Worker against a stand-in origin and reports what it asked for. */
async function through(request, origin) {
  const calls = []
  globalThis.fetch = async (forwarded, init) => {
    calls.push({ forwarded, init })
    return origin()
  }
  const response = await worker.fetch(request)
  return { response, calls }
}

const page = (url) => new Request(url, { headers: { accept: 'text/html,application/xhtml+xml' } })

test('the engine network is the one thing asked to be kept at the edge', async () => {
  const { response, calls } = await through(
    new Request('https://chess.uwe.rw/stockfish/nn-1a298aa575a0.nnue'),
    () => new Response('net', { headers: { 'cache-control': 'public, max-age=31536000, immutable' } }),
  )
  assert.equal(await response.text(), 'net')
  assert.deepEqual(calls[0].init, { cf: { cacheEverything: true } })
})

test('everything else passes through exactly as it did', async () => {
  for (const path of [
    '/', '/api/health', '/assets/index-Dc4w3GbL.js', '/stockfish/sf_19.wasm',
    '/stockfish/sf_19_relaxed-simd.js', '/stockfish/nn-latest.nnue',
    '/stockfish/nn-1a298aa575a0.nnue.part', '/api/stockfish/nn-1a298aa575a0.nnue',
  ]) {
    const request = new Request(`https://chess.uwe.rw${path}`)
    const { calls } = await through(request, () => new Response('ok'))
    assert.equal(calls[0].forwarded, request, path)
    assert.equal(calls[0].init, undefined, path)
  }
})

test('a write to the network path is never a cache lookup', async () => {
  const { calls } = await through(
    new Request('https://chess.uwe.rw/stockfish/nn-1a298aa575a0.nnue', { method: 'POST', body: 'x' }),
    () => new Response('no', { status: 405 }),
  )
  assert.equal(calls[0].init, undefined)
})

test('a page request met by a tunnel error gets the offline page', async () => {
  const { response } = await through(page('https://chess.uwe.rw/'), () => new Response('1033', { status: 530 }))
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.match(await response.text(), /ChessGod is off the board/)
})

test('an asset or API request keeps its real status while the tunnel is down', async () => {
  for (const url of ['https://chess.uwe.rw/api/health', 'https://chess.uwe.rw/stockfish/nn-1a298aa575a0.nnue']) {
    const { response } = await through(new Request(url), () => new Response('1033', { status: 530 }))
    assert.equal(response.status, 530, url)
  }
})

test('a page request whose fetch throws gets the offline page, anything else rethrows', async () => {
  const down = () => { throw new Error('tunnel gone') }
  const { response } = await through(page('https://chess.uwe.rw/'), down)
  assert.equal(response.status, 503)
  await assert.rejects(through(new Request('https://chess.uwe.rw/api/health'), down), /tunnel gone/)
})
