import { describe, expect, test } from 'bun:test'
import { groundLatticeStep } from './site-ground-grid'

describe('groundLatticeStep', () => {
  test('is a whole number of both cells and sections', () => {
    for (const [cell, section] of [
      [0.5, 1],
      [0.25, 1],
      [0.3, 1],
      [0.75, 1],
      [2, 1],
      [0.1, 1],
    ] as const) {
      const step = groundLatticeStep(cell, section)
      expect(step).not.toBeNull()
      const s = step as number
      expect(Math.abs(s / cell - Math.round(s / cell))).toBeLessThan(1e-6)
      expect(Math.abs(s / section - Math.round(s / section))).toBeLessThan(1e-6)
    }
  })

  test('is the shortest such step', () => {
    expect(groundLatticeStep(0.5, 1)).toBeCloseTo(1, 9)
    expect(groundLatticeStep(0.3, 1)).toBeCloseTo(3, 9)
    expect(groundLatticeStep(0.75, 1)).toBeCloseTo(3, 9)
    expect(groundLatticeStep(2, 1)).toBeCloseTo(2, 9)
  })

  test('is null for spacings that share no step', () => {
    expect(groundLatticeStep(0, 1)).toBeNull()
    expect(groundLatticeStep(Math.SQRT2 / 10, 1)).toBeNull()
  })
})
