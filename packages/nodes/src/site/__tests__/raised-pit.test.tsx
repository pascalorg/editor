import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { AnyNode } from '@pascal-app/core'
import { Object3D, Vector3 } from 'three'
import { PoolNode } from '../../../../../node_modules/@pascal-app/plugin-pool/src/core/schema'
import { syncPoolGroundOpenings } from '../../../../../node_modules/@pascal-app/plugin-pool/src/design/opening-sync'
import {
  drawnGround,
  floorUnder,
  type GroundKind,
  house,
  live,
  lot,
  mountDrawnScene,
  openGround,
  type Point,
  published,
  rect,
  resetGround,
  setScene,
} from './own-ground.fixture'

// A pit opens the ground where its floor lies under it, and there alone, however high its building
// stands. The ground that is drawn, and both walks, say the same of it. (The exported ground is asked
// in ifc-converter's `export-ground-openings.test.ts`, the walk in a pool in the app's `pool-walk`.)

beforeEach(openGround)
afterEach(resetGround)

const PIT = rect(4, 6, 7, 9)
const CENTRE: Point = [5.5, 7.5]
const FLOOR = -1.2
const POOL: Point = [2, 2]
const LAWN: Point = [-14, -14]

/** A building at a height and turned, with its pit and the opening the pool plugin keeps for a pool. */
function raised(y: number, degrees: number) {
  const pose = {
    position: [-6, y, -5] as [number, number, number],
    rotation: [0, (degrees * Math.PI) / 180, 0] as [number, number, number],
  }
  const frame = new Object3D()
  frame.position.fromArray(pose.position)
  frame.rotation.set(...pose.rotation)
  frame.updateMatrixWorld(true)
  const placed = ([x, z]: Point): Point => {
    const at = frame.localToWorld(new Vector3(x, 0, z))
    return [at.x, at.z]
  }
  const building = house('a', pose, {
    slabs: [{ polygon: PIT, recessed: true, elevation: FLOOR }],
  })
  const pool = PoolNode.parse({
    id: 'pool_a',
    parentId: 'level_a0',
    shape: 'custom',
    polygon: rect(-1, -1, 1, 1),
    position: [POOL[0], 0, POOL[1]],
    depth: 1.35,
  }) as unknown as AnyNode
  const byId = Object.fromEntries([...building, pool].map((node) => [node.id, node]))
  const helpers = syncPoolGroundOpenings(byId as never).create as AnyNode[]
  expect(helpers).toHaveLength(1)
  return { nodes: [...building, pool, ...helpers], placed }
}

const walks = [
  ['live', live],
  ['published', published],
] as const

describe.each([0, 45, 90])('a building turned %d°', (degrees) => {
  describe.each(['flat', 'tiled'] as GroundKind[])('on %s ground', (kind) => {
    test('0.45 m up opens the drawn ground over its pit and its pool, and only there', async () => {
      const { nodes, placed } = raised(0.45, degrees)
      const scene = setScene(...lot('a', kind), ...nodes)
      expect(await drawnGround(scene.site_a!, [placed(CENTRE), placed(POOL), LAWN])).toEqual([
        false,
        false,
        true,
      ])
    })

    test.each(walks)(
      'and is walked there on the floor of the pit, lawn at 0: %s',
      async (_, build) => {
        const { nodes, placed } = raised(0.45, degrees)
        const world = await build(await mountDrawnScene(setScene(...lot('a', kind), ...nodes)))
        expect(floorUnder(world, placed(CENTRE))).toBeCloseTo(0.45 + FLOOR, 4)
        for (const place of [LAWN, placed([5.5, 3]), [14, 14] as Point, [60, 0] as Point])
          expect(floorUnder(world, place)).toBeCloseTo(0, 4)
        world.dispose()
      },
    )

    test('2 m up leaves the drawn ground whole', async () => {
      const { nodes, placed } = raised(2, degrees)
      const scene = setScene(...lot('a', kind), ...nodes)
      expect(await drawnGround(scene.site_a!, [placed(CENTRE), placed(POOL), LAWN])).toEqual([
        true,
        true,
        true,
      ])
    })

    test.each(walks)('and the one walked on under both: %s', async (_, build) => {
      const { nodes, placed } = raised(2, degrees)
      const world = await build(await mountDrawnScene(setScene(...lot('a', kind), ...nodes)))
      expect(floorUnder(world, placed(CENTRE))).toBeCloseTo(2 + FLOOR, 4)
      for (const place of [placed(CENTRE), placed(POOL), LAWN])
        expect(floorUnder(world, place, 0.25)).toBeCloseTo(0, 4)
      world.dispose()
    })
  })

  describe.each(['sculpted', 'tiled'] as GroundKind[])('on %s ground over it', (kind) => {
    test('2 m up opens ground that stands at 3 m', async () => {
      const { nodes, placed } = raised(2, degrees)
      const scene = setScene(...lot('a', kind, 3), ...nodes)
      expect(await drawnGround(scene.site_a!, [placed(CENTRE), placed(POOL), LAWN])).toEqual([
        false,
        false,
        true,
      ])
    })

    test.each(walks)('and is walked on its floor there: %s', async (_, build) => {
      const { nodes, placed } = raised(2, degrees)
      const world = await build(await mountDrawnScene(setScene(...lot('a', kind, 3), ...nodes)))
      expect(floorUnder(world, placed(CENTRE))).toBeCloseTo(2 + FLOOR, 4)
      expect(floorUnder(world, LAWN)).toBeCloseTo(3, 2)
      world.dispose()
    })
  })
})

describe.each(['sculpted', 'tiled'] as GroundKind[])('a slope through a floor: %s', (kind) => {
  // The ground rises from 0 to 3.2 m across the lot, and passes the floor, at 0.8 m, at x = -8.
  const slope = () =>
    setScene(
      ...lot('a', kind, (x) => (x + 16) / 10),
      ...house(
        'a',
        { position: [0, 2, 0] },
        {
          slabs: [{ polygon: rect(-10, -2, -6, 2), recessed: true, elevation: FLOOR }],
        },
      ),
    )

  test('is drawn open where it stands over the floor, and whole under it', async () => {
    const places: Point[] = [
      [-9.5, 0.1],
      [-8.2, 0.1],
      [-7.8, 0.1],
      [-6.5, 0.1],
    ]
    expect(await drawnGround(slope().site_a!, places)).toEqual([true, true, false, false])
  })

  test.each(walks)('and is walked so: %s', async (_, build) => {
    const world = await build(await mountDrawnScene(slope()))
    for (const x of [-9.5, -8.2, -7.8, -6.5])
      expect(floorUnder(world, [x, 0.1])).toBeCloseTo(0.8, 4)
    expect(floorUnder(world, [-9.5, 0.1], 0.7)).toBeCloseTo(0.65, 2)
    world.dispose()
  })
})

describe('the ground of a published scene is the ground walked on here', () => {
  test.each(['sculpted', 'tiled'] as GroundKind[])(
    'where it lies lower than the house: %s',
    async (kind) => {
      const nodes = setScene(
        ...lot('a', kind, -1),
        ...house('a', {}, { slabs: [{ polygon: PIT, elevation: 0.05 }] }),
      )
      for (const [, build] of walks) {
        const world = await build(await mountDrawnScene(nodes))
        expect(floorUnder(world, LAWN)).toBeCloseTo(-1, 2)
        expect(floorUnder(world, CENTRE)).toBeCloseTo(0.05, 4)
        world.dispose()
      }
    },
  )

  test.each(['flat', 'sculpted', 'tiled'] as GroundKind[])('over a basement: %s', async (kind) => {
    const ring = rect(2, 2, 7, 7)
    const nodes = setScene(
      ...lot('a', kind),
      ...house(
        'a',
        {},
        { level: -1, y: -3, slabs: [{ polygon: ring, elevation: 0.05 }] },
        {
          level: 0,
          y: 0,
          slabs: [{ polygon: ring, elevation: 0.05, holes: [rect(2.3, 2.3, 6.7, 6.7)] }],
        },
      ),
    )
    for (const [, build] of walks) {
      const world = await build(await mountDrawnScene(nodes))
      expect(floorUnder(world, [4.5, 4.5])).toBeCloseTo(-2.95, 4)
      expect(floorUnder(world, LAWN)).toBeCloseTo(0, 4)
      world.dispose()
    }
  })

  test('under a house that stands over it and has no floor of its own yet', async () => {
    const nodes = setScene(
      ...lot('a', 'flat'),
      ...house('a', { position: [0, 0.45, 0] }, { slabs: [] }),
    )
    for (const [, build] of walks) {
      const world = await build(await mountDrawnScene(nodes))
      expect(floorUnder(world, [1, 1])).toBeCloseTo(0.45, 4)
      expect(floorUnder(world, [1, 1], 0.3)).toBeCloseTo(0, 4)
      expect(floorUnder(world, [40, 40])).toBeCloseTo(0, 4)
      world.dispose()
    }
  })
})
