import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  DoorNode,
  FenceGateNode,
  ItemNode,
  nodeRegistry,
  registerNode,
  SkylightNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { isFreeRotatable, resolveRotationKey, withGizmoHandles } from '@pascal-app/editor'
import { doorDefinition } from '../door/definition'
import { fenceGateDefinition } from '../fence-feature/definition'
import { itemDefinition } from '../item/definition'
import { robotDefinition } from '../robot/definition'
import { shelfDefinition } from '../shelf/definition'
import { skylightDefinition } from '../skylight/definition'
import { spawnDefinition } from '../spawn/definition'
import { windowDefinition } from '../window/definition'

// Owner rule: R keeps its meaning per object. Free objects turn on R/T in 45°
// steps; doors, windows, gates and wall-mounted objects flip on R and ignore T;
// skylights open on R. Nothing both turns and flips.

const asset = {
  id: 'asset_item',
  category: 'test',
  name: 'Test item',
  thumbnail: '/test.png',
  src: '/test.glb',
}
const wall = WallNode.parse({ id: 'wall_keys', start: [0, 0], end: [4, 0] })
let restore = () => {}

beforeEach(() => {
  restore = nodeRegistry._snapshot()
  for (const definition of [
    doorDefinition,
    windowDefinition,
    itemDefinition,
    skylightDefinition,
    fenceGateDefinition,
  ])
    registerNode(definition as AnyNodeDefinition)
})
afterEach(() => restore())

function seed(...extra: AnyNode[]) {
  const nodes = Object.fromEntries([wall, ...extra].map((node) => [node.id, node]))
  useScene.getState().setScene(
    nodes as Record<AnyNodeId, AnyNode>,
    [wall, ...extra].filter((node) => !node.parentId).map((node) => node.id as AnyNodeId),
  )
}
const nodes = () => useScene.getState().nodes
const press = (node: AnyNode, key: 'r' | 't') => {
  const command = resolveRotationKey(nodes()[node.id as AnyNodeId]!, key, nodes())
  if (command?.kind === 'action') command.run()
  if (command?.kind === 'rotate')
    useScene.getState().updateNode(node.id as AnyNodeId, command.patch)
  return command?.kind ?? null
}

test('R flips a door to the other face and T does nothing', () => {
  const door = DoorNode.parse({ parentId: wall.id, side: 'front', position: [1, 1, 0] })
  seed(door)
  expect(press(door, 'r')).toBe('action')
  const flipped = nodes()[door.id as AnyNodeId] as DoorNode
  expect(flipped.side).toBe('back')
  expect(flipped.rotation[1]).toBeCloseTo(Math.PI)
  expect(press(door, 't')).toBe('none')
  expect(nodes()[door.id as AnyNodeId]).toBe(flipped)
  expect(isFreeRotatable(flipped)).toBe(false)
})

test('R turns an item on the floor, rounding to 45° first; T turns it back', () => {
  const item = ItemNode.parse({ asset, rotation: [0, (10 * Math.PI) / 180, 0] })
  seed(item)
  expect(isFreeRotatable(item)).toBe(true)
  expect(press(item, 'r')).toBe('rotate')
  expect((nodes()[item.id as AnyNodeId] as ItemNode).rotation[1]).toBeCloseTo(Math.PI / 4)
  expect(press(item, 't')).toBe('rotate')
  expect((nodes()[item.id as AnyNodeId] as ItemNode).rotation[1]).toBeCloseTo(0)
})

test('on a wall-mounted item R only flips it, T does nothing, and no rotate handle turns it', () => {
  const item = ItemNode.parse({
    asset: { ...asset, attachTo: 'wall-side' },
    parentId: wall.id,
    wallId: wall.id,
    side: 'front',
    position: [1, 1, 0.05],
  })
  seed(item)
  expect(press(item, 'r')).toBe('action')
  const flipped = nodes()[item.id as AnyNodeId] as ItemNode
  expect(flipped.side).toBe('back')
  expect(flipped.rotation[1]).toBeCloseTo(Math.PI)
  expect(flipped.position[2]).toBeLessThan(0)
  expect(press(item, 't')).toBe('none')
  expect(nodes()[item.id as AnyNodeId]).toBe(flipped)
  const handles = withGizmoHandles(flipped, [])
  expect(
    handles.some(
      (h) => h.kind === 'angle' && h.shape === 'rotate' && h.rotationPlane !== 'node-normal',
    ),
  ).toBe(false)
})

test('R flips a window and a fence gate', () => {
  const window = windowDefinition.schema.parse({
    parentId: wall.id,
    side: 'front',
    position: [2, 1.5, 0],
  }) as AnyNode
  const gate = FenceGateNode.parse({ swing: 'inward' })
  seed(window, gate)
  expect(press(window, 'r')).toBe('action')
  expect((nodes()[window.id as AnyNodeId] as { side: string }).side).toBe('back')
  expect(press(gate, 'r')).toBe('action')
  expect((nodes()[gate.id as AnyNodeId] as FenceGateNode).swing).toBe('outward')
})

test('a skylight never turns: R is its open verb even on a fixed type', () => {
  const skylight = SkylightNode.parse({ skylightType: 'flat', rotation: 0.2 })
  seed(skylight)
  expect(isFreeRotatable(skylight)).toBe(false)
  expect(press(skylight, 'r')).toBe('action')
  expect(press(skylight, 't')).toBe('none')
  expect((nodes()[skylight.id as AnyNodeId] as SkylightNode).rotation).toBe(0.2)
})

test('migrated kinds draw their plan handles from descriptors, the gizmo included', () => {
  for (const definition of [shelfDefinition, spawnDefinition, robotDefinition]) {
    expect(definition.floorplanAffordances).toBeUndefined()
    registerNode(definition as AnyNodeDefinition)
  }
  const shelf = shelfDefinition.schema.parse({}) as AnyNode
  const handles = withGizmoHandles(
    shelf,
    (shelfDefinition.handles as (n: AnyNode) => never[])(shelf),
  )
  expect(handles.filter((h) => h.kind === 'extent').length).toBeGreaterThanOrEqual(2)
  expect(handles.some((h) => h.kind === 'angle' && h.shape === 'rotate')).toBe(true)
  expect(handles.some((h) => h.kind === 'point' && h.mover)).toBe(true)
})

test('an item on a roof wall face or a block face flips on R too, mirroring its depth', () => {
  for (const host of [
    { roofSegmentId: 'roof-segment_keys', roofFace: 'front' as const },
    { blockFaceId: 'face_keys' },
  ]) {
    const item = ItemNode.parse({
      asset: { ...asset, attachTo: 'wall-side' },
      side: 'front',
      position: [1, 1, 0.1],
      ...host,
    })
    seed(item)
    expect(isFreeRotatable(item)).toBe(false)
    expect(press(item, 'r')).toBe('action')
    const flipped = nodes()[item.id as AnyNodeId] as ItemNode
    expect(flipped.side).toBe('back')
    expect(flipped.position[2]).toBeCloseTo(-0.1)
    expect(press(item, 't')).toBe('none')
  }
})
