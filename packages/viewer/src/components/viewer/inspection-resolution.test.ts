import { expect, test } from 'bun:test'
import { inspectionDpr } from './inspection-resolution'

test('uses native Retina pixels for small panes and limits additional full-view cost', () => {
  expect(inspectionDpr(1.25, 648, 1074)).toBe(2)
  expect(inspectionDpr(1.5, 0, 0)).toBe(1.5)
  expect(inspectionDpr(1.25, 1296, 1074) ** 2 * 1296 * 1074).toBeCloseTo(3_000_000)
  expect(inspectionDpr(1.5, 2400, 1600)).toBe(1.5)
})
