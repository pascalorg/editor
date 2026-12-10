import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type ExtentHandle,
  evaluateSurface,
  GutterNode,
  LevelNode,
  RoofSegmentNode,
  type SceneApi,
  ShelfNode,
} from '@pascal-app/core'
import { alignExtent } from './extent-alignment'
import { createLinearResizeDragBinding } from './linear-resize-drag'

test('horizontal extents align to sibling endpoints and crossing axes across kinds', () => {
  const level = LevelNode.parse({})
  const gutter = GutterNode.parse({ parentId: level.id, length: 2, position: [0, 0, 0] })
  const shelf = ShelfNode.parse({
    parentId: level.id,
    position: [2, 0, 1],
    rotation: [0, Math.PI / 2, 0],
    width: 2,
  })
  const nodes = {
    [level.id]: { ...level, children: [gutter.id, shelf.id] },
    [gutter.id]: gutter,
    [shelf.id]: shelf,
  }
  const api = { nodes: () => nodes, get: (id: string) => nodes[id] } as SceneApi
  const descriptor = {
    kind: 'extent',
    axis: 'x',
    anchor: 'min',
    currentValue: () => 2,
    apply: () => ({}),
    placement: { position: () => [0, 0, 0] },
  } as ExtentHandle<AnyNode>
  expect(alignExtent(descriptor, gutter, 2.96, api)).toBeCloseTo(3)
  expect(alignExtent(descriptor, gutter, 2.5, api)).toBe(2.5)
})

test('anchored resizing updates surface coordinates instead of writing a resolved position alone', () => {
  const roof = RoofSegmentNode.parse({ width: 10, depth: 6 })
  const binding = {
    target: roof.id,
    feature: 'eave:+Z',
    u: 5.46,
    v: 0,
    offset: 0,
    pose: 'vertical' as const,
  }
  const position = evaluateSurface(roof, binding.feature, binding.u, 0).position
  const gutter = GutterNode.parse({
    parentId: roof.id,
    roofSegmentId: roof.id,
    position,
    surfaceBinding: binding,
    length: 2,
  })
  const nodes = { [roof.id]: roof, [gutter.id]: gutter }
  const api = { nodes: () => nodes, get: (id: string) => nodes[id] } as SceneApi
  const descriptor: ExtentHandle<AnyNode> = {
    kind: 'extent',
    axis: 'x',
    anchor: 'min',
    currentValue: () => 2,
    apply: (_node, length) => ({
      length,
      position: [position[0] + (length - 2) / 2, position[1], position[2]],
    }),
    placement: { position: () => [0, 0, 0] },
  }
  const modifiers = { altKey: false, shiftKey: false, ctrlKey: false, metaKey: false }
  const drag = createLinearResizeDragBinding({
    descriptor,
    initialNode: gutter,
    nodeId: gutter.id,
    sceneApi: api,
    initialModifiers: modifiers,
  })
  const patch = drag.apply(3, modifiers) as Partial<typeof gutter>
  expect(patch.surfaceBinding?.u).toBeCloseTo(binding.u + 0.5)
  expect(patch.position?.[0]).toBeCloseTo(position[0] + 0.5)
  expect(nodes[gutter.id]).toEqual(gutter)
})
