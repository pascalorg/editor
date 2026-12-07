// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import { getAdjacentWallIds, WallNode } from '@pascal-app/core'
import {
  clearLevelMiterCache,
  getCachedLevelMiters,
  getMiterAdjacentWallIds,
  sameMiterInputs,
} from './level-miter-cache'

function wall(overrides: Record<string, unknown> = {}) {
  return WallNode.parse({ start: [0, 0], end: [4, 0], height: 2.5, thickness: 0.2, ...overrides })
}

describe('level miter cache', () => {
  test('reuses the solution when the wall data is unchanged', () => {
    clearLevelMiterCache()
    const walls = [wall({ id: 'wall_a' })]
    const first = getCachedLevelMiters('level_1', walls)
    // A progressive rebuild passes a freshly mapped array every frame, so
    // identity cannot be the hit condition — equal field values must be.
    expect(getCachedLevelMiters('level_1', [...walls])).toBe(first)
  })

  test('recomputes when a wall moves', () => {
    clearLevelMiterCache()
    const before = getCachedLevelMiters('level_1', [wall({ id: 'wall_a' })])
    const after = getCachedLevelMiters('level_1', [wall({ id: 'wall_a', end: [6, 0] })])
    expect(after).not.toBe(before)
    expect(after.junctions).not.toBe(before.junctions)
  })

  test('keys by level, so two levels do not share a solution', () => {
    clearLevelMiterCache()
    const walls = [wall({ id: 'wall_a' })]
    expect(getCachedLevelMiters('level_2', walls)).not.toBe(getCachedLevelMiters('level_1', walls))
  })

  test('clearing drops entries so a remount cannot serve a previous project', () => {
    clearLevelMiterCache()
    const walls = [wall({ id: 'wall_a' })]
    const first = getCachedLevelMiters('level_1', walls)
    clearLevelMiterCache()
    expect(getCachedLevelMiters('level_1', walls)).not.toBe(first)
  })

  describe('input comparison', () => {
    test('accepts identical field values across distinct objects', () => {
      expect(sameMiterInputs([wall({ id: 'wall_a' })], [wall({ id: 'wall_a' })])).toBe(true)
    })

    test.each([
      ['id', { id: 'wall_b' }],
      ['start', { start: [1, 0] }],
      ['end', { end: [5, 0] }],
      ['thickness', { thickness: 0.4 }],
      ['curveOffset', { curveOffset: 0.5 }],
      ['justification', { justification: 'a' }],
      ['frontSide', { frontSide: 'exterior' }],
      ['backSide', { backSide: 'exterior' }],
    ])('rejects a change to %s', (_field, change) => {
      expect(sameMiterInputs([wall({ id: 'wall_a' })], [wall({ id: 'wall_a', ...change })])).toBe(
        false,
      )
    })

    test('rejects a differing wall count', () => {
      expect(
        sameMiterInputs([wall({ id: 'wall_a' })], [wall({ id: 'wall_a' }), wall({ id: 'wall_b' })]),
      ).toBe(false)
    })
  })
})

test('cached junction neighbours match corner and both directions of T-junction adjacency', () => {
  const walls = [
    wall({ id: 'wall_a', start: [0, 0], end: [8, 0] }),
    wall({ id: 'wall_b', start: [4, 0], end: [4, 4] }),
    wall({ id: 'wall_c', start: [8, 0], end: [8, 4] }),
    wall({ id: 'wall_d', start: [20, 0], end: [20, 4] }),
  ]
  const data = getCachedLevelMiters('level_adjacency', walls)
  for (const dirty of [
    new Set([walls[0]!.id]),
    new Set([walls[1]!.id]),
    new Set(walls.map((w) => w.id)),
  ]) {
    expect([...getMiterAdjacentWallIds(data, dirty)].sort()).toEqual(
      [...getAdjacentWallIds(walls, dirty)].sort(),
    )
  }
})

test('progressive adjacency queries never rescan unrelated storey junctions', () => {
  const walls = Array.from({ length: 6000 }, (_, i) =>
    wall({ id: `wall_scale${i}`, start: [i * 4, 0], end: [(i + 1) * 4, 0] }),
  )
  const data = getCachedLevelMiters('level_scale', walls)
  const dirty = new Set([walls[3000]!.id])
  const expected = [walls[2999]!.id, walls[3001]!.id].sort()
  expect([...getMiterAdjacentWallIds(data, dirty)].sort()).toEqual(expected)
  const values = data.junctions.values
  data.junctions.values = () => {
    throw new Error('Repeated storey scan')
  }
  try {
    for (let i = 0; i < 100; i++)
      expect([...getMiterAdjacentWallIds(data, dirty)].sort()).toEqual(expected)
  } finally {
    data.junctions.values = values
  }
})

test('the latest equal wall array is retained and hits without reading its entries', () => {
  const first = [wall({ id: 'wall_identity' })]
  const data = getCachedLevelMiters('level_identity', first)
  let reads = 0
  const latest = new Proxy([...first], {
    get(target, key, receiver) {
      reads++
      return Reflect.get(target, key, receiver)
    },
  })
  expect(getCachedLevelMiters('level_identity', latest)).toBe(data)
  reads = 0
  expect(getCachedLevelMiters('level_identity', latest)).toBe(data)
  expect(reads).toBe(0)
})
