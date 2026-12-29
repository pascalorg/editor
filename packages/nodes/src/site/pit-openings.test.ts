import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  FloorOpeningNode,
  LevelNode,
  SiteNode,
  SlabNode,
} from '@pascal-app/core'
import { groundPitOpeningRings } from './pit-openings'

const rect = (x0: number, x1: number, z0: number, z1: number): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const extent = (ring: [number, number][]) => ({
  x: [Math.min(...ring.map(([x]) => x)), Math.max(...ring.map(([x]) => x))],
  z: [Math.min(...ring.map(([, z]) => z)), Math.max(...ring.map(([, z]) => z))],
})

function houseOverBasement(basementChildren: AnyNode[]): Record<AnyNodeId, AnyNode> {
  const slab = (id: string, parentId: string, holes: [number, number][][] = []) =>
    SlabNode.parse({ id, parentId, polygon: rect(0, 10, 0, 8), elevation: 0.05, holes })
  const nodes = [
    SiteNode.parse({ id: 'site_a', children: ['building_a'] }),
    BuildingNode.parse({
      id: 'building_a',
      parentId: 'site_a',
      position: [10, 0, 20],
      children: ['level_b', 'level_g'],
    }),
    LevelNode.parse({
      id: 'level_b',
      parentId: 'building_a',
      level: -1,
      baseElevation: -3,
      height: 3,
      children: ['slab_b', ...basementChildren.map((node) => node.id)],
    }),
    LevelNode.parse({
      id: 'level_g',
      parentId: 'building_a',
      level: 0,
      height: 3,
      children: ['slab_g'],
    }),
    slab('slab_b', 'level_b', [rect(6, 8, 1, 3)]),
    slab('slab_g', 'level_g', [rect(1, 2, 6, 7)]),
    ...basementChildren,
  ]
  return Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>
}

test('the pit floor opens under the shafts and slab holes of the level below grade, in the plan of the site', () => {
  const nodes = houseOverBasement([
    FloorOpeningNode.parse({
      id: 'floor-opening_shaft',
      parentId: 'level_b',
      polygon: rect(1, 4, 1, 4),
      drawnOn: 'floor',
    }),
    FloorOpeningNode.parse({
      id: 'floor-opening_ceiling',
      parentId: 'level_b',
      polygon: rect(1, 2, 5, 6),
      drawnOn: 'ceiling',
    }),
  ])
  const rings = groundPitOpeningRings(nodes, 'level_b').map(extent)
  expect(rings).toHaveLength(2)
  expect(rings).toContainEqual({ x: [11, 14], z: [21, 24] })
  expect(rings).toContainEqual({ x: [16, 18], z: [21, 23] })
  // With no level shown every level below grade counts; the one at grade opens nothing.
  expect(groundPitOpeningRings(nodes)).toHaveLength(2)
  expect(groundPitOpeningRings(nodes, 'level_g')).toEqual([])
})
