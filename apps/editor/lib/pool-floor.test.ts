import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, SlabNode } from '@pascal-app/core'
import { ownedPitFloorY } from '@pascal-app/nodes'
import { PoolNode } from '../../../node_modules/@pascal-app/plugin-pool/src/core/schema'
import { PoolSharedJointNode } from '../../../node_modules/@pascal-app/plugin-pool/src/shared-joint/core/schema'
import { PoolSpilloverNode } from '../../../node_modules/@pascal-app/plugin-pool/src/spillover/core/schema'

// The records are made by the schemas of the plugin: the names of its fields are not ours to keep.

const building = BuildingNode.parse({ id: 'building_a', position: [3, 2, 1] })
const level = LevelNode.parse({ id: 'level_a', parentId: building.id, level: 0 })
const at = { parentId: level.id, position: [1, 0.25, 1] as [number, number, number] }
const between = { sourcePoolId: 'pool_a', targetPoolId: 'pool_b' }

const pool = (data: object) => PoolNode.parse({ id: 'pool_x', ...at, ...data })
const joint = (data: object) =>
  PoolSharedJointNode.parse({
    id: 'pool-shared-joint_x',
    ...at,
    poolIds: ['pool_a', 'pool_b'],
    ...data,
  })
const spillover = (data: object) =>
  PoolSpilloverNode.parse({ id: 'pool-spillover_x', ...at, ...between, ...data })

const CASES: [name: string, owner: { id: string }, prefix: string, under: number][] = [
  ['a flat basin', pool({ depth: 1.35 }), '', 1.35],
  ['a basin with a raised deck', pool({ depth: 1.35, finishedDeckElevation: 0.1 }), '', 1.25],
  [
    'a sloped basin, at its deep end',
    pool({ floorProfile: 'shallow-to-deep', depth: 9, shallowDepth: 1.1, deepDepth: 2.4 }),
    '',
    2.4,
  ],
  ['a shared joint', joint({ commonFloorDepth: 1.8 }), 'pool-connection:', 1.8],
  ['a spillover, over its bed', spillover({ lipThickness: 0.1 }), 'pool-connection:', 0.05],
]

const floorOf = (owner: { id: string } | null, name: string) => {
  const slab = SlabNode.parse({
    parentId: level.id,
    recessed: true,
    elevation: -0.02,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ],
    metadata: { poolGroundOpeningFor: name },
  })
  const nodes = [building, level, slab, ...(owner ? [owner] : [])]
  const byId = Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<string, AnyNode>
  return ownedPitFloorY(byId, slab)
}

test.each(CASES)('the floor of %s, in the world', (_, owner, prefix, under) => {
  // The building stands 2 m up, and the basin 0.25 m over its level.
  expect(floorOf(owner, prefix + owner.id)).toBeCloseTo(2.25 - under, 9)
})

test('a slab that stands for what the scene does not hold has no such floor', () => {
  expect(floorOf(null, 'pool_gone')).toBeNull()
})
