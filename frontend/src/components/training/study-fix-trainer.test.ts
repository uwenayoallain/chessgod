import { afterEach, expect, it, vi } from 'vite-plus/test'

import { spokenPawns, spokenTimes } from './study-fix-trainer'

afterEach(() => vi.restoreAllMocks())

it('says a small loss as a little, and the rest in half pawns', () => {
  expect(spokenPawns(0)).toBe('a little')
  expect(spokenPawns(24)).toBe('a little')
  expect(spokenPawns(-20)).toBe('a little')
  expect(spokenPawns(25)).toBe('about half a pawn')
  expect(spokenPawns(100)).toBe('about a pawn')
  expect(spokenPawns(150)).toBe('about 1.5 pawns')
  expect(spokenPawns(-220)).toBe('about 2 pawns')
})

it('writes numbers for the English voice whatever the browser language', () => {
  // A German browser formats 1.5 as "1,5" when no locale is given.
  vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (
    this: number,
    locales?: Intl.LocalesArgument,
    options?: Intl.NumberFormatOptions,
  ) {
    return new Intl.NumberFormat(locales ?? 'de-DE', options).format(this)
  })
  expect(spokenPawns(150)).toBe('about 1.5 pawns')
  expect(spokenTimes(1200)).toBe('1,200 times')
})
