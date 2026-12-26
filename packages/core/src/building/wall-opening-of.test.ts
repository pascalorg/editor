import { describe, expect, test } from 'bun:test'
import { doorWallOpening } from '../lib/door-wall-opening'
import { registerNode } from '../registry/registry'
import type { WallOpeningContribution } from '../registry/wall-opening'
import { type AnyNode, DoorNode, WallNode, WindowNode } from '../schema'
import { ELEMENT_BASE_KINDS } from '../schema/element-base-kinds'
import { wallOpeningOf } from './wall-opening-of'
import { findWallChildCollision } from './wall-opening-room'

const registerDoor = (wallOpening: WallOpeningContribution<DoorNode>) =>
  registerNode({
    kind: 'door',
    elementBase: true,
    schemaVersion: ELEMENT_BASE_KINDS.door!.version,
    schema: DoorNode,
    category: 'structure',
    defaults: () => ({}),
    capabilities: {},
    wallOpening,
  } as never)

describe('wallOpeningOf', () => {
  test("without a registered definition, core's door contribution applies", () => {
    expect(wallOpeningOf('door')).toBe(doorWallOpening)
    expect(wallOpeningOf('window')).toBeUndefined()
    expect(wallOpeningOf('toString')).toBeUndefined()
  })

  test("a registered definition's contribution takes over", () => {
    const own: WallOpeningContribution<DoorNode> = { headroom: () => 9 }
    registerDoor(own)
    expect(wallOpeningOf('door')).toBe(own)
  })
})

describe('a face band in the overlap check', () => {
  const wall = WallNode.parse({ id: 'wall_a', start: [0, 0], end: [6, 0], height: 3 })
  const door = DoorNode.parse({
    id: 'door_a',
    parentId: wall.id,
    wallId: wall.id,
    width: 1,
    height: 2,
    position: [2, 1, 0],
  })
  const nodes = {
    [wall.id]: { ...wall, children: [door.id] },
    [door.id]: door,
  } as Record<string, AnyNode>
  // A window right of the door's cutout, at the height of its head.
  const check = (placed?: AnyNode) =>
    findWallChildCollision(wall.id, nodes, 3, 2.2, 0.8, 0.4, undefined, placed)

  test('a child kind band counts with its cutout', () => {
    expect(check()).toBeNull()
    registerDoor({
      faceBand: (n) => ({ left: n.position[0] - 2, right: n.position[0] + 2, bottom: 2, top: 2.5 }),
    })
    expect(check()).toEqual({
      node: nodes[door.id]!,
      operatorBox: { of: 'blocking', left: 0, right: 4 },
    })
  })

  test("the placed node's band counts at its placement", () => {
    const window = WindowNode.parse({
      id: 'window_a',
      width: 0.8,
      height: 0.4,
      position: [3, 2.2, 0],
    })
    registerNode({
      kind: 'window',
      elementBase: true,
      schemaVersion: ELEMENT_BASE_KINDS.window!.version,
      schema: WindowNode,
      category: 'structure',
      defaults: () => ({}),
      capabilities: {},
      wallOpening: {
        faceBand: (n: WindowNode) => ({
          left: n.position[0] - 2,
          right: n.position[0],
          bottom: 1,
          top: 1.5,
        }),
      },
    } as never)
    expect(check(window)).toEqual({
      node: nodes[door.id]!,
      operatorBox: { of: 'placed', left: 1, right: 3 },
    })
  })
})
