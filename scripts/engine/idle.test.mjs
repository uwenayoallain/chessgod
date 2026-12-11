import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createIdleWait, waitUnlessNews } from './idle.mjs'

test('an unchanged empty queue is asked less and less often, up to a ceiling', () => {
  const idle = createIdleWait({ baseMs: 60_000, maxMs: 1_800_000 })
  const waits = Array.from({ length: 7 }, () => idle.next('99/100'))
  assert.deepEqual(waits, [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000])
})

test('new games or new coverage start the wait over', () => {
  const idle = createIdleWait({ baseMs: 60_000, maxMs: 1_800_000 })
  idle.next('99/100')
  idle.next('99/100')
  assert.equal(idle.next('99/120'), 60_000)
  idle.next('99/120')
  idle.reset()
  assert.equal(idle.next('99/120'), 60_000)
})

/** A clock the test moves by sleeping, so thirty minutes take no time. */
function fakeClock() {
  let at = 0
  const sleeps = []
  return {
    now: () => at,
    sleep: async (ms) => { sleeps.push(ms); at += ms },
    sleeps,
  }
}

test('an import ends the idle wait at the next poll instead of after it', async () => {
  const clock = fakeClock()
  const readings = ['a', 'a', 'b']
  const news = await waitUnlessNews({
    waitMs: 1_800_000, pollMs: 20_000, baseline: 'a',
    readSignal: async () => readings.shift(), sleep: clock.sleep, now: clock.now,
  })
  assert.equal(news, true)
  assert.equal(clock.now(), 60_000)
})

test('a wait with no news runs its whole length and no longer', async () => {
  const clock = fakeClock()
  let asked = 0
  const news = await waitUnlessNews({
    waitMs: 50_000, pollMs: 20_000, baseline: 'a',
    readSignal: async () => { asked += 1; return 'a' }, sleep: clock.sleep, now: clock.now,
  })
  assert.equal(news, false)
  assert.deepEqual(clock.sleeps, [20_000, 20_000, 10_000])
  // The reading at the deadline is skipped: the queue is about to be asked anyway.
  assert.equal(asked, 2)
})

test('an import that landed before the wait began still counts as news', async () => {
  const clock = fakeClock()
  // The queue answered under "a"; the import moved the signal before the first poll.
  const news = await waitUnlessNews({
    waitMs: 1_800_000, pollMs: 20_000, baseline: 'a',
    readSignal: async () => 'b', sleep: clock.sleep, now: clock.now,
  })
  assert.equal(news, true)
  assert.equal(clock.now(), 20_000)
})

test('with no baseline the first reading becomes one rather than reading as news', async () => {
  const clock = fakeClock()
  const readings = ['a', 'a', 'b']
  const news = await waitUnlessNews({
    waitMs: 1_800_000, pollMs: 20_000,
    readSignal: async () => readings.shift(), sleep: clock.sleep, now: clock.now,
  })
  assert.equal(news, true)
  assert.equal(clock.now(), 60_000)
})

test('a backend that cannot answer is not news, and the wait goes on', async () => {
  const clock = fakeClock()
  const readings = [new Error('fetch failed'), null, 'a', new Error('fetch failed'), 'a']
  const news = await waitUnlessNews({
    waitMs: 110_000, pollMs: 20_000, baseline: 'a',
    readSignal: async () => {
      const next = readings.shift()
      if (next instanceof Error) throw next
      return next
    },
    sleep: clock.sleep, now: clock.now,
  })
  assert.equal(news, false)
  assert.equal(clock.now(), 110_000)
})

test('a crawler told to stop leaves the wait without asking again', async () => {
  const clock = fakeClock()
  let stopping = false
  let asked = 0
  const news = await waitUnlessNews({
    waitMs: 1_800_000, pollMs: 20_000, baseline: 'a',
    readSignal: async () => { asked += 1; stopping = true; return 'a' },
    sleep: clock.sleep, now: clock.now, stopped: () => stopping,
  })
  assert.equal(news, false)
  assert.equal(asked, 1)
})
