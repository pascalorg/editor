import { expect, test } from 'bun:test'
import { easedLift, serviceLift, stepExplosion } from './assembly-motion'

test('explosion has distinct service elevations and no lift for building or site', () => {
  const bands = ['Pipework', 'Electrical', 'Fire protection', 'HVAC'].map(serviceLift)
  expect(new Set(bands).size).toBe(4)
  expect(Math.min(...bands)).toBeGreaterThan(0)
  expect(serviceLift('Plumbing')).toBe(bands[0]!)
  expect(serviceLift('Walls') + serviceLift('Streets')).toBe(0)
})

test('retains progress after idle, reverses without a jump and lands exactly', () => {
  const first = stepExplosion(0, true, 20, false)
  expect(easedLift(first)).toBeGreaterThan(0)
  expect(easedLift(first)).toBeLessThan(0.05)
  let t = first
  for (let i = 0; i < 20; i++) t = stepExplosion(t, true, 1 / 60, false)
  for (let i = 0; i < 20; i++) t = stepExplosion(t, false, 1 / 60, false)
  expect(t).toBeCloseTo(first, 10)
  for (let i = 0; i < 60; i++) t = stepExplosion(t, true, 1 / 60, false)
  expect(easedLift(t)).toBe(1)
  for (let i = 0; i < 60; i++) t = stepExplosion(t, false, 1 / 60, false)
  expect(easedLift(t)).toBe(0)
  expect(stepExplosion(0, true, 0, true)).toBe(1)
  expect(stepExplosion(1, false, 0, true)).toBe(0)
})
