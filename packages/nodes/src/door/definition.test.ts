import { describe, expect, it } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  doorWallOpening,
  LevelNode,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { doorStandsUnderWallTop, wallOpeningRoom } from '@pascal-app/core/building'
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
    return wallOpeningRoom(wall, 'a', { node: door, at: [2, 1.05], stands: true }, nodes)
  }

  it("counts a face-mounted operator box's band against the wall's other openings", () => {
    expect(clampWith('face').fits).toBe(false)
    expect(clampWith('reveal').fits).toBe(true)
  })
})

describe('door in its wall', () => {
  it("carries core's wall-opening contribution, so the editor and headless agents agree", () => {
    expect(doorDefinition.wallOpening).toBe(doorWallOpening)
  })
})

describe('door resize handles keep what laps the head under the wall top', () => {
  const sceneOf = (wallFields: Partial<WallNode>, doorFields: Partial<DoorNode>) => {
    const wall = WallNode.parse({
      id: 'wall_h',
      parentId: 'level_h',
      start: [0, 0],
      end: [6, 0],
      ...wallFields,
    })
    const level = LevelNode.parse({ id: 'level_h', children: [wall.id] })
    const door = DoorNode.parse({
      id: 'door_h',
      parentId: wall.id,
      wallId: wall.id,
      width: 0.9,
      height: 2.1,
      position: [3, 1.05, 0],
      doorType: 'sliding',
      slidingStyle: 'single',
      mounting: 'face',
      mountingOverlap: 0.15,
      ...doorFields,
    })
    wall.children = [door.id]
    const nodes = { [level.id]: level, [wall.id]: wall, [door.id]: door } as Record<string, AnyNode>
    const scene = { get: (id: string) => nodes[id], nodes: () => nodes }
    const handles = doorDefinition.handles as (n: DoorNode, s: unknown) => any[]
    return { wall, door, nodes, scene, handles: handles(door, scene) }
  }

  it('the height handle stops where the leaves, rail or box would pass a flat top', () => {
    // 2.4 m wall: leaves lapping the head by 0.15 m under a 3 cm rail stop at 2.22 m.
    for (const operator of ['hidden', 'flush', undefined] as const) {
      const { door, scene, handles } = sceneOf({ height: 2.4 }, operator ? { operator } : {})
      const height = handles.find((h) => h.axis === 'y' && h.kind === 'extent' && !h.shape)
      expect(height.max(door, scene)).toBeCloseTo(2.4 - 0.15 - 0.03, 3)
    }
    // A plain door keeps its cutout's limit.
    const plain = sceneOf({ height: 2.4 }, { doorType: 'hinged', mounting: undefined })
    const handle = plain.handles.find((h) => h.axis === 'y' && h.kind === 'extent' && !h.shape)
    expect(handle.max(plain.door, plain.scene)).toBeCloseTo(2.4, 6)
  })

  it('the width handle stops where the rail would pass a falling top', () => {
    // 3 m falling to 1 m along 6 m: the closed leaf's edge, lapping the jamb, nears the low end.
    const { wall, door, nodes, scene, handles } = sceneOf(
      { height: 3, endHeightOffset: -2 },
      { position: [1.5, 1.05, 0], width: 0.6 },
    )
    expect(doorStandsUnderWallTop(wall, door, nodes as never)).toBe(true)
    // The right arrow grows the door toward the low end.
    for (const handle of handles.filter((h) => h.axis === 'x' && h.anchor === 'min' && !h.shape)) {
      const max = handle.max(door, scene)
      const at = (width: number) =>
        DoorNode.parse({ ...door, ...handle.apply(door, width, scene) }) as never
      expect(doorStandsUnderWallTop(wall, at(max), nodes as never)).toBe(true)
      expect(doorStandsUnderWallTop(wall, at(max + 0.02), nodes as never)).toBe(false)
    }
  })
})

describe('door perfCost', () => {
  const cost = (fields: Record<string, unknown>) =>
    doorDefinition.perfCost?.(DoorNode.parse({ id: 'door_cost', ...fields }), { nodes: {} })

  it('a modelled door draws its frame and leaf, plus glazed segments and its handle', () => {
    const panel = [{ type: 'panel', heightRatio: 1 }]
    expect(cost({ handle: false, segments: panel })).toEqual({
      drawsEstimate: 2,
      lights: 0,
      shadowLights: 0,
      waterSurfaces: 0,
    })
    expect(cost({ handle: true, segments: panel })?.drawsEstimate).toBe(3)
    const glazed = [
      { type: 'glass', heightRatio: 0.7 },
      { type: 'panel', heightRatio: 0.3 },
    ]
    expect(cost({ handle: true, segments: glazed })?.drawsEstimate).toBe(4)
  })

  it('a scripted door reports its compiled parts when it has no mesh stats', () => {
    const source = {
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: 'b'.repeat(64),
      manifest: {
        bounds: { min: [-0.45, 0, -0.05], max: [0.45, 2.1, 0.05] },
        triangles: 200,
        parts: [{ id: 'leaf' }, { id: 'frame' }, { id: 'handle' }],
      },
    }
    expect(cost({ source })).toEqual({
      drawsEstimate: 3,
      lights: 0,
      shadowLights: 0,
      waterSurfaces: 0,
    })
  })
})

it('bounds horizontal door moves on a rotated wall and rejects tilted leaves and curved hosts', () => {
  const wall = WallNode.parse({
    id: 'wall_walk',
    start: [-2, 1],
    end: [-2, 7],
    children: ['door_walk'],
  })
  const door = DoorNode.parse({
    id: 'door_walk',
    parentId: wall.id,
    wallId: wall.id,
    position: [3, 1.05, 0],
  })
  const nodes = { [door.id]: door, [wall.id]: wall }
  const strip = doorDefinition.walkCollisionStrip!
  const previous = [2, 1.05, 0]
  const result = strip(door, previous, nodes)!
  expect(Math.abs(result.nx)).toBeCloseTo(1)
  expect(result.nz).toBeCloseTo(0)
  expect(result.x).toBeCloseTo(-2)
  expect(result.depth).toBeGreaterThan(door.width)
  expect(strip({ ...door, rotation: [0.3, 0, 0] }, previous, nodes)).toBeUndefined()
  expect(strip(door, [2, 1.3, 0], nodes)).toBeUndefined()
  expect(
    strip(door, previous, { ...nodes, [wall.id]: { ...wall, curveOffset: 0.2 } }),
  ).toBeUndefined()
})
