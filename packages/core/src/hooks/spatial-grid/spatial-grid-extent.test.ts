import { expect, test } from 'bun:test'
import { SpatialGrid } from './spatial-grid'

const origin: [number, number, number] = [0, 0, 0]
test('neighborhood-scale bounds keep exact collisions without allocating every tile', () => {
  const grid = new SpatialGrid({ cellSize: 0.5 })
  // A modest 200x200 cell fixture exhibits the previous dense allocation safely.
  grid.insert('site', origin, [100, 2, 100], origin)
  expect((grid as unknown as { cells: Map<string, unknown> }).cells.size).toBeLessThan(4097)
  expect(grid.queryRadius(10, 0, 1)).toEqual(['site'])
  expect(grid.queryRadius(80, 0, 1)).toEqual([])
  expect(grid.canPlace(origin, [1, 1, 1], origin).conflictIds).toEqual(['site'])
  expect(grid.canPlace(origin, [1, 1, 1], origin, ['site']).valid).toBe(true)
  grid.update('site', [80, 0, 0], [1, 1, 1], origin)
  expect(grid.canPlace(origin, [1, 1, 1], origin).valid).toBe(true)
  expect(grid.canPlace(origin, [3200, 2, 3200], origin).conflictIds).toEqual(['site'])
  grid.remove('site')
  expect(grid.queryRadius(0, 0, 3200)).toEqual([])
})
