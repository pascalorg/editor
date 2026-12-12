import { describe, expect, it } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  doorWallOpening,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { doorDefinition } from './definition'
import { DoorNode } from './schema'

describe('door resize handles on non-wall hosts', () => {
  it('does not throw when host is not a standard wall node', () => {
    const door = DoorNode.parse({
      id: 'door_on_dormer',
      parentId: 'dormer_123',
      wallId: 'dormer_123',
      width: 1.0,
      height: 2.1,
      position: [1, 1.05, 0],
    })

    const dormerMock = {
      id: 'dormer_123',
      type: 'dormer',
    }

    const scene = {
      get: (id: string) => (id === 'dormer_123' ? dormerMock : undefined),
      nodes: () => ({ [dormerMock.id]: dormerMock as any }),
    }

    const handles =
      typeof doorDefinition.handles === 'function'
        ? doorDefinition.handles(door, scene as any)
        : (doorDefinition.handles ?? [])

    for (const handle of handles as any[]) {
      if (typeof handle.max === 'function') {
        expect(() => handle.max(door, scene as any)).not.toThrow()
      }
    }
  })
})

describe('door placement on a wall', () => {
  // A 1 m sliding leaf at 2 m on a 4 m wall; a small window at 2.9 m sits where the face-mounted
  // operator box runs along the rail, over the parked leaf, but clear of a box kept in the reveal.
  const clampWith = (mounting: 'face' | 'reveal') => {
    const wall = WallNode.parse({ id: 'wall_p', start: [0, 0], end: [4, 0], height: 3 })
    const window = WindowNode.parse({
      id: 'window_p',
      parentId: wall.id,
      wallId: wall.id,
      position: [2.9, 2.23, 0],
      width: 0.4,
      height: 0.1,
    })
    wall.children = [window.id]
    const door = DoorNode.parse({
      id: 'door_p',
      parentId: wall.id,
      wallId: wall.id,
      width: 1,
      height: 2.1,
      position: [2, 1.05, 0],
      doorType: 'sliding',
      slidingStyle: 'single',
      slideDirection: 'right',
      operator: 'exposed',
      mounting,
    })
    const nodes = { [wall.id]: wall, [window.id]: window } as Record<AnyNodeId, AnyNode>
    return doorDefinition.placement!.clamp!(door, wall, [2, 1.05, 0], nodes)
  }

  it("counts a face-mounted operator box's band against the wall's other openings", () => {
    expect(clampWith('face').valid).toBe(false)
    expect(clampWith('reveal').valid).toBe(true)
  })
})

describe('door in its wall', () => {
  it("carries core's wall-opening contribution, so the editor and headless agents agree", () => {
    expect(doorDefinition.wallOpening).toBe(doorWallOpening)
  })
})
