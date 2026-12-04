import { describe, expect, it } from 'vite-plus/test'

import { plural, pluralWord } from '@/lib/plural'

describe('plural', () => {
  it('uses the singular for exactly one', () => {
    expect(plural(1, 'game')).toBe('1 game')
    expect(plural(1, 'big mistake')).toBe('1 big mistake')
  })

  it('uses the plural for zero and for many, with the count formatted', () => {
    expect(plural(0, 'game')).toBe('0 games')
    expect(plural(1284, 'game')).toBe('1,284 games')
  })

  it('takes an irregular plural', () => {
    expect(plural(2, 'match', 'matches')).toBe('2 matches')
    expect(plural(1, 'match', 'matches')).toBe('1 match')
  })

  it('gives the noun alone', () => {
    expect(pluralWord(1, 'move')).toBe('move')
    expect(pluralWord(3, 'move')).toBe('moves')
  })
})
