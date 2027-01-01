import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { AnyNode } from '@pascal-app/core'
import { Object3D, Vector3 } from 'three'
import { PoolNode } from '../../../../../node_modules/@pascal-app/plugin-pool/src/core/schema'
import { syncPoolGroundOpenings } from '../../../../../node_modules/@pascal-app/plugin-pool/src/design/opening-sync'
import { PoolSpilloverNode } from '../../../../../node_modules/@pascal-app/plugin-pool/src/spillover/core/schema'
import {
  drawnGround,
  floorUnder,
  type GroundKind,
  house,
  live,
  lot,
  mountScene,
  openGround,
  type Point,
  published,
  rect,
  resetGround,
  setScene,
} from './own-ground.fixture'

// One pit, one place: the ground that is drawn, and the one that is walked on here and in the
// published scene, all open where the pit's building puts it. (The exported ground is asked the same
// in ifc-converter's `export-ground-openings.test.ts`.)

beforeEach(openGround)
afterEach(resetGround)

const FLOOR = -1.2
const poses = [
  ['moved', 0],
  ['moved and turned 45°', 45],
  ['moved and turned a quarter', 90],
].map(([what, degrees]) => {
  const pose = {
    position: [-6, 0, -5] as [number, number, number],
    rotation: [0, (Number(degrees) * Math.PI) / 180, 0] as [number, number, number],
  }
  const frame = new Object3D()
  frame.position.fromArray(pose.position)
  frame.rotation.set(...pose.rotation)
  frame.updateMatrixWorld(true)
  /** A place in the plan of the building, where the scene graph puts it. */
  const placed = ([x, z]: Point): Point => {
    const at = frame.localToWorld(new Vector3(x, 0, z))
    return [at.x, at.z]
  }
  return [String(what), pose, placed] as const
})

const PIT = rect(4, 6, 7, 9)
const CENTRE: Point = [5.5, 7.5]
/** Just inside each corner of a square of 3 m, and just outside it. */
const corners = ([x, z]: Point, reach: number): Point[] =>
  rect(x - reach, z - reach, x + reach, z + reach)

describe.each(poses)('in a building %s', (_, pose, placed) => {
  const pit = () =>
    house('a', pose, { slabs: [{ polygon: PIT, recessed: true, elevation: FLOOR }] })

  test.each(['flat', 'sculpted', 'tiled'] as GroundKind[])(
    'a pit opens the drawn ground where it lies: %s',
    async (kind) => {
      const nodes = setScene(...lot('a', kind), ...pit())
      const inside = corners(CENTRE, 1.45).map(placed)
      const outside = corners(CENTRE, 1.55).map(placed)
      const ground = await drawnGround(nodes.site_a!, [
        placed(CENTRE),
        ...inside,
        ...outside,
        CENTRE,
      ])
      expect(ground).toEqual([...Array(5).fill(false), ...Array(5).fill(true)])
    },
  )

  test.each([
    ['live', live],
    ['published', published],
  ] as const)('and is walked on its floor there: %s', async (_, build) => {
    const world = await build(mountScene(setScene(...lot('a', 'flat'), ...pit())))
    try {
      for (const place of [CENTRE, ...corners(CENTRE, 1.4)])
        expect(floorUnder(world, placed(place))).toBeCloseTo(FLOOR, 4)
      for (const place of [...corners(CENTRE, 1.6).map(placed), CENTRE])
        expect(floorUnder(world, place)).toBeCloseTo(0, 4)
    } finally {
      world.dispose()
    }
  })

  test.each(['flat', 'tiled'] as GroundKind[])(
    'what the pool plugin keeps open is opened where its pool lies: %s',
    async (kind) => {
      // Two basins of 3 m and the channel over the 2 m between them.
      const basins: [string, Point][] = [
        ['pool_a', [2, 5]],
        ['pool_b', [7, 5]],
      ]
      const pools = basins.map(([id, [x, z]]) =>
        PoolNode.parse({
          id,
          parentId: 'level_a0',
          shape: 'custom',
          polygon: rect(-1.5, -1.5, 1.5, 1.5),
          position: [x, 0, z],
        }),
      )
      const channel = PoolSpilloverNode.parse({
        id: 'pool-spillover_a',
        parentId: 'level_a0',
        sourcePoolId: 'pool_a',
        targetPoolId: 'pool_b',
        position: [4.5, 0, 5],
        length: 2,
        width: 1,
      })
      const scene = [...lot('a', kind), ...house('a', pose, { slabs: [] })]
      const dug = [...pools, channel] as unknown as AnyNode[]
      const all = Object.fromEntries([...scene, ...dug].map((node) => [node.id, node]))
      const helpers = syncPoolGroundOpenings(all as never).create
      expect(helpers).toHaveLength(3)

      const nodes = setScene(...scene, ...helpers)
      const open: Point[] = [...basins.flatMap(([, at]) => corners(at, 1.45)), [4.5, 5]]
      const solid: Point[] = [
        [4.5, 6.2],
        [2, 7],
        [7, 3],
      ]
      const ground = await drawnGround(nodes.site_a!, [...open, ...solid].map(placed))
      expect(ground).toEqual([...open.map(() => false), ...solid.map(() => true)])
    },
  )
})

test('a pit in a building raised over the ground leaves the ground under it whole', async () => {
  const raised = house(
    'a',
    { position: [0, 2, 0] },
    { slabs: [{ polygon: PIT, recessed: true, elevation: FLOOR }] },
  )
  mountScene(setScene(...lot('a', 'flat'), ...raised))
  const world = await live()
  expect(floorUnder(world, CENTRE)).toBeCloseTo(2 + FLOOR, 4)
  expect(floorUnder(world, CENTRE, 0.5)).toBeCloseTo(0, 4)
  world.dispose()
})
