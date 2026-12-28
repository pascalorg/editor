import { afterEach, beforeEach, expect, test } from 'bun:test'
import { z } from 'zod'
import type { AnyNode } from '../schema/types'
import { carriedPlace, placedPoints, placeOf } from './node-place'
import { nodeRegistry, registerNode } from './registry'

let restore: () => void
beforeEach(() => {
  restore = nodeRegistry._snapshot()
})
afterEach(() => restore())

const right = ([x, z]: [number, number]): [number, number] => [x + 10, z]
/** A quarter turn about the origin, as the group turns: x to z. */
const quarter = ([x, z]: [number, number]): [number, number] => [-z, x]

test('a kind is carried by the points it declares, and its directions only turn', () => {
  registerNode({
    kind: 'place-test:walkway',
    schemaVersion: 1,
    schema: z.any(),
    category: 'site',
    defaults: () => ({}),
    capabilities: {
      place: {
        points: ['vertices[].point', 'edges[].controls[]'],
        vectors: ['facing'],
        yaw: 'heading',
      },
    },
  } as never)
  const walkway = {
    id: 'place-test:walkway_a',
    type: 'place-test:walkway',
    width: 1,
    facing: [1, 0],
    heading: 0.5,
    vertices: [
      { id: 'a', point: [0, 0] },
      { id: 'b', point: [4, 1] },
    ],
    edges: [
      {
        from: 'a',
        to: 'b',
        controls: [
          [1, 0],
          [3, 1],
        ],
      },
      { from: 'b', to: 'a' },
    ],
  } as unknown as AnyNode
  const before = structuredClone(walkway)
  expect(placedPoints(walkway)).toEqual([
    [0, 0],
    [4, 1],
    [1, 0],
    [3, 1],
  ])
  expect(carriedPlace(walkway, right) as object).toEqual({
    facing: [1, 0],
    vertices: [
      { id: 'a', point: [10, 0] },
      { id: 'b', point: [14, 1] },
    ],
    edges: [
      {
        from: 'a',
        to: 'b',
        controls: [
          [11, 0],
          [13, 1],
        ],
      },
      { from: 'b', to: 'a' },
    ],
  })
  const turned = carriedPlace(walkway, quarter, (yaw) => yaw - Math.PI / 2) as Record<string, any>
  expect(turned.facing[0]).toBeCloseTo(0)
  expect(turned.facing[1]).toBe(1)
  expect(turned.heading).toBe(0.5 - Math.PI / 2)
  expect(turned.vertices[1].point).toEqual([-1, 4])
  expect(walkway).toEqual(before)
})

test('one that declares nothing has the usual fields, or no place', () => {
  const at = (fields: object) => ({ id: 'x', type: 'place-test:none', ...fields }) as never
  // An outline beside a position is drawn round it.
  const set = at({ position: [1, 2, 3], rotation: [0, 1, 0], outline: [[0, 0]] })
  expect(carriedPlace(set, right) as object).toEqual({ position: [11, 2, 3] })
  expect(carriedPlace(at({ path: [[0, 1, 2]] }), right) as object).toEqual({ path: [[10, 1, 2]] })
  expect(placeOf(at({ width: 2 }))).toBeUndefined()
  expect(carriedPlace(at({ width: 2 }), right)).toEqual({})
})
