import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  createSceneApi,
  DoorNode,
  FenceGateNode,
  FenceNode,
  ItemNode,
  nodeRegistry,
  type PointHandle,
  registerNode,
  SkylightNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { withGizmoHandles } from '@pascal-app/editor'
import { doorDefinition } from '../door/definition'
import { fenceDefinition } from '../fence/definition'
import { fenceGateDefinition } from '../fence-feature/definition'
import { itemDefinition } from '../item/definition'
import { ridgeVentDefinition } from '../ridge-vent/definition'
import { shelfDefinition } from '../shelf/definition'
import { skylightDefinition } from '../skylight/definition'
import { windowDefinition } from '../window/definition'

// The move grip shows the directions its mover can take the object in, read from the kind's
// `placement`: along the foot of its wall, over the face of it, or over what it lies on.

const asset = {
  id: 'asset_item',
  category: 'test',
  name: 'Test item',
  thumbnail: '/test.png',
  src: '/test.glb',
}
const wall = WallNode.parse({ id: 'wall_grip', start: [0, 0], end: [4, 0] })
const fence = FenceNode.parse({ id: 'fence_grip', start: [0, 0], end: [0, 4] })
let restore = () => {}

beforeEach(() => {
  restore = nodeRegistry._snapshot()
  for (const definition of [
    doorDefinition,
    windowDefinition,
    itemDefinition,
    skylightDefinition,
    fenceDefinition,
    fenceGateDefinition,
    ridgeVentDefinition,
    shelfDefinition,
  ])
    registerNode(definition as unknown as AnyNodeDefinition)
})
afterEach(() => restore())

function grip(node: AnyNode) {
  const nodes = Object.fromEntries([wall, fence, node].map((each) => [each.id, each]))
  useScene
    .getState()
    .setScene(nodes as Record<AnyNodeId, AnyNode>, [wall.id, fence.id] as AnyNodeId[])
  const handles = nodeRegistry.forNode(node)?.handles
  const declared =
    typeof handles === 'function' ? handles(node as never, createSceneApi(useScene) as never) : []
  const move = withGizmoHandles(node, (declared ?? []) as never).find(
    (handle) => handle.kind === 'point' && handle.mover,
  ) as PointHandle<AnyNode> | undefined
  if (!move) throw new Error(`${node.type} has no move grip`)
  return { stands: move.plane === 'node-normal', line: move.axis === 'x', move }
}
const shows = (node: AnyNode) => {
  const { stands, line } = grip(node)
  return { stands, line }
}
const on = (definition: { schema: { parse: (value: unknown) => unknown } }, fields: object) =>
  definition.schema.parse(fields) as AnyNode

test('a door goes left and right along its wall, a window up and down as well', () => {
  const at = { parentId: wall.id, wallId: wall.id, position: [2, 1.2, 0] }
  expect(shows(DoorNode.parse(at))).toEqual({ stands: true, line: true })
  expect(shows(on(windowDefinition, at))).toEqual({ stands: true, line: false })
})

test('a gate goes along its fence, and its bar lies along it whichever way the fence runs', () => {
  const gate = FenceGateNode.parse({ parentId: fence.id, center: 2 })
  const { stands, line, move } = grip(gate as AnyNode)
  expect({ stands, line }).toEqual({ stands: true, line: true })
  const yaw = move.placement.rotationY!(gate as AnyNode, undefined as never)
  // The fence runs along plan y, that is world z: X turned a quarter.
  expect(Math.abs(Math.sin(yaw))).toBeCloseTo(1)
})

test('what hangs on a wall moves over its face, what stands on the floor over the floor', () => {
  const hung = { parentId: wall.id, wallId: wall.id, side: 'front', position: [1, 1, 0.05] }
  for (const attachTo of ['wall', 'wall-side'] as const)
    expect(shows(ItemNode.parse({ ...hung, asset: { ...asset, attachTo } }))).toEqual({
      stands: true,
      line: false,
    })
  expect(shows(ItemNode.parse({ asset }))).toEqual({ stands: false, line: false })
  expect(shows(on(shelfDefinition, {}))).toEqual({ stands: false, line: false })
})

test('on a roof a skylight moves over the slope, a ridge vent along the ridge', () => {
  expect(shows(SkylightNode.parse({}))).toEqual({ stands: false, line: false })
  expect(shows(on(ridgeVentDefinition, {}))).toEqual({ stands: false, line: true })
})
