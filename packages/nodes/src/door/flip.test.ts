import { afterEach, describe, expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeId, LevelNode, useScene, WallNode } from '@pascal-app/core'
import { flipDoor } from './flip'
import { DoorNode } from './schema'

describe('R on a door', () => {
  const initial = useScene.getState().nodes
  afterEach(() => useScene.setState({ nodes: initial }))

  // 3 m falling to 1 m along 6 m. A face-mounted leaf parks toward the high end; turned to the
  // other face, its left is the wall's low end, where its rail would pass the top.
  const place = (fields: Partial<DoorNode>) => {
    const wall = WallNode.parse({
      id: 'wall_flip',
      parentId: 'level_flip',
      start: [0, 0],
      end: [6, 0],
      height: 3,
      endHeightOffset: -2,
    })
    const level = LevelNode.parse({ id: 'level_flip', children: [wall.id] })
    const door = DoorNode.parse({
      id: 'door_flip',
      parentId: wall.id,
      wallId: wall.id,
      width: 0.9,
      height: 2.1,
      position: [1.2, 1.05, 0],
      ...fields,
    })
    wall.children = [door.id]
    useScene.setState({
      nodes: { [level.id]: level, [wall.id]: wall, [door.id]: door } as Record<AnyNodeId, AnyNode>,
    })
    flipDoor(door.id as AnyNodeId)
    return useScene.getState().nodes[door.id as AnyNodeId] as DoorNode
  }
  const automatic = {
    doorType: 'sliding',
    slidingStyle: 'single',
    mounting: 'face',
    mountingOverlap: 0.15,
  } as const

  test('is not done when it would take the rail past the wall top', () => {
    expect(place(automatic).rotation[1]).toBe(0)
  })

  test('is done where the wall has room, and for any other door', () => {
    expect(place({ ...automatic, position: [1.2, 1.05, 0], mountingOverlap: 0 }).rotation[1]).toBe(
      Math.PI,
    )
    expect(place({ hingesSide: 'left' }).rotation[1]).toBe(Math.PI)
  })
})
