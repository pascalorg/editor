import { expect, test } from 'bun:test'
import { resumedBuildBudget } from './build-share'

test('a build keeps its share of a busy main thread, and yields quickly on an idle one', () => {
  expect(resumedBuildBudget(0)).toBe(8)
  expect(resumedBuildBudget(100)).toBeCloseTo(40)
  expect(resumedBuildBudget(5000)).toBe(48)
})
