import { expect, test } from 'bun:test'
import { type AnyNode, DoorNode, LevelNode, WallNode } from '@pascal-app/core'
import type { Mesh } from 'three'
import { documentRoomOpening } from './document-openings'

test('the same door on every storey is built once for the daylight, whatever it is called', () => {
  const nodes: Record<string, AnyNode> = {}
  const doors = [0, 1, 2].map((storey) => {
    const level = LevelNode.parse({ id: `level_${storey}`, level: storey })
    const wall = WallNode.parse({
      id: `wall_${storey}`,
      parentId: level.id,
      containedIn: level.id,
      start: [0, 0],
      end: [4, 0],
    })
    const door = DoorNode.parse({
      id: `door_${storey}`,
      name: `Door ${storey}`,
      parentId: wall.id,
      wallId: wall.id,
      containedIn: level.id,
      position: [1 + storey * 0.5, 1.05, 0],
    })
    for (const node of [level, wall, door]) nodes[node.id] = node as AnyNode
    return door
  })
  const geometry = (door: DoorNode) =>
    (documentRoomOpening(door, nodes).children.at(-1) as Mesh).geometry
  expect(new Set(doors.map(geometry)).size).toBe(1)
  expect(geometry({ ...doors[0]!, width: 1.4 })).not.toBe(geometry(doors[0]!))
})
