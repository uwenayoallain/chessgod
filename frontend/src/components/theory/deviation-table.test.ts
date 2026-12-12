import { expect, it } from 'vite-plus/test'

import { moveOfPly } from './deviation-table'

it('names a move by its number, not by the ply it was played on', () => {
  // 1.e4 e5 2.Nf3 Nc6 3.Bc4 is ply 5 and move 3.
  expect(moveOfPly(1)).toBe(1)
  expect(moveOfPly(2)).toBe(1)
  expect(moveOfPly(5)).toBe(3)
  expect(moveOfPly(6)).toBe(3)
  expect(moveOfPly(0)).toBe(1)
})
