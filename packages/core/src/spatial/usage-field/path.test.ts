import { expect, test } from 'bun:test'
import { shortestRoute } from './path'

const grid = { W: 5, H: 4, x0: 0, z0: 0, h: 1 }

test('route reconstruction preserves the winning parent when an expanded cell improves', () => {
  // Cell 13 can be reached for √2 + 1 + √2 or √2 + √2 + 1.
  // The sum through 7 is slightly smaller, even though 12 was visited first.
  const pass = new Uint8Array(20).fill(1)
  pass[2] = pass[10] = 0
  expect(shortestRoute(grid, pass, 0, 19)).toEqual([0, 6, 7, 13, 19])
})

test('a route can start and end at zero, but cannot cut a blocked corner', () => {
  const pass = new Uint8Array(20).fill(1)
  expect(shortestRoute(grid, pass, 0, 0)).toEqual([0])
  expect(shortestRoute(grid, pass, 6, 0)).toEqual([6, 0])
  pass[1] = pass[5] = 0
  expect(shortestRoute(grid, pass, 0, 6)).toBeNull()
  expect(shortestRoute(grid, pass, 6, 0)).toBeNull()
  expect(shortestRoute(grid, pass, 1, 1)).toBeNull()
})
