import { describe, expect, test } from 'bun:test'
import { BuildingNode, LevelNode, SiteNode, WallNode, ZoneNode } from '../schema'
import type { AnyNode } from '../schema/types'
import { ancestorAt, childrenAt, nodeAt, nodesOfKind } from './node-lookup'

const site = SiteNode.parse({ id: 'site_a' })
const building = BuildingNode.parse({
  id: 'building_a',
  parentId: site.id,
  children: ['level_b', 'level_gone', 'level_a', 'elevator_a'],
})
const upper = LevelNode.parse({ id: 'level_b', parentId: building.id, level: 1 })
const ground = LevelNode.parse({ id: 'level_a', parentId: building.id, level: 0 })
const wall = WallNode.parse({ id: 'wall_a', parentId: ground.id, start: [0, 0], end: [1, 0] })
const room = ZoneNode.parse({
  id: 'zone_a',
  parentId: ground.id,
  name: 'Room',
  polygon: [
    [0, 0],
    [1, 0],
    [1, 1],
  ],
})
const nodes: Record<string, AnyNode> = Object.fromEntries(
  [site, building, upper, ground, wall, room].map((node) => [node.id, node as AnyNode]),
)

describe('looking nodes up', () => {
  test('reads a node only as its own kind', () => {
    expect(nodeAt(nodes, ground.id, 'level')).toBe(nodes[ground.id] as never)
    expect(nodeAt(nodes, ground.id, 'zone')).toBeUndefined()
    expect(nodeAt(nodes, wall.id, 'level')).toBeUndefined()
    expect(nodeAt(nodes, null, 'level')).toBeUndefined()
  })

  test('lists a container in its own order and leaves out what is gone or is another kind', () => {
    expect(childrenAt(nodes, building, 'level').map(({ id }) => id)).toEqual([upper.id, ground.id])
    expect(nodesOfKind(nodes, 'zone').map(({ id }) => id)).toEqual([room.id])
  })

  test('climbs from the node itself and stops on a parent cycle', () => {
    expect(ancestorAt(nodes, wall as AnyNode, 'building')?.id).toBe(building.id)
    expect(ancestorAt(nodes, ground as AnyNode, 'level')?.id).toBe(ground.id)
    const a = { ...wall, id: 'wall_x', parentId: 'wall_y' } as AnyNode
    const b = { ...wall, id: 'wall_y', parentId: 'wall_x' } as AnyNode
    expect(ancestorAt({ wall_x: a, wall_y: b }, a, 'level')).toBeUndefined()
  })
})
