import { expect, test } from 'bun:test'
import { surroundShown } from './site-surround'

test.each([
  ['at grade', undefined, false, 'at-grade', true],
  ['a floor partly under the hill', undefined, true, 'partly-below-grade', true],
  ['a basement seen through the hole', undefined, true, 'below-grade', false],
  ['a host that says below grade and no more', undefined, true, 'at-grade', false],
  ['the author keeps the ground off', false, false, 'at-grade', false],
  ['the ground stands in for the author’s', false, true, 'partly-below-grade', false],
] as const)('the land past the lot, %s', (_, showGround, belowGrade, gradeStanding, shown) => {
  expect(surroundShown({ showGround }, { belowGrade, gradeStanding })).toBe(shown)
})
