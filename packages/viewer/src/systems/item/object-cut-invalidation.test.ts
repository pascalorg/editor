// @ts-expect-error Bun supplies the test runner.
import { expect, test } from 'bun:test'
import {
  type AnyNode,
  ItemNode,
  LevelNode,
  SlabNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { subscribeRoomGeometryInvalidations } from '../geometry/geometry-rebuild-notifications'
import { initializeObjectCutInvalidation } from './object-cut-invalidation'

test('previewing a cutter invalidates its host alone and never enumerates the document', () => {
  const previous = useScene.document.retainedView()
  const nodes: Record<string, AnyNode> = {}
  for (const key of ['a', 'b']) {
    const wall = `wall_${key}`,
      item = `item_${key}`
    nodes[wall] = {
      id: wall,
      type: 'wall',
      containedIn: null,
      shapeSource: { kind: 'native', recipeId: 'wall' },
      links: [],
      params: {},
      start: [0, 0],
      end: [8, 0],
      children: [item],
      parentId: null,
    } as AnyNode
    nodes[item] = {
      id: item,
      type: 'item',
      parentId: wall,
      position: [1, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      children: [],
      asset: { attachTo: 'wall' },
      source: { manifest: { cutters: [{ host: 'wall' }] } },
    } as unknown as AnyNode
  }
  const invalidated = new Set<string>()
  const stop = subscribeRoomGeometryInvalidations((id) => invalidated.add(id))
  useScene.document.load({ ...previous, nodes, rootNodeIds: ['wall_a', 'wall_b'] })
  const dispose = initializeObjectCutInvalidation()
  try {
    expect(invalidated).toEqual(new Set(['wall_a', 'wall_b']))
    invalidated.clear()
    const scans = useScene.document.diagnostics.nodeEnumerations
    useScene.getState().updateNode('wall_a', { name: 'Painted' })
    expect(invalidated.size).toBe(0)
    useLiveTransforms.getState().set('item_a', { position: [3, 0, 0], rotation: 0 })
    expect(invalidated).toEqual(new Set(['wall_a']))
    invalidated.clear()
    useLiveTransforms.getState().clear('item_a')
    expect(invalidated).toEqual(new Set(['wall_a']))
    expect(useScene.document.diagnostics.nodeEnumerations).toBe(scans)
  } finally {
    dispose()
    stop()
    useLiveTransforms.getState().clear('item_a')
    useScene.document.load(previous)
  }
})

test('dragging a distant slab preserves a cutter, changing support invalidates both hosts', () => {
  const previous = useScene.document.snapshot()
  const level = LevelNode.parse({ id: 'level_floor' })
  const slab = (id: string, x: number) =>
    SlabNode.parse({
      id,
      parentId: level.id,
      elevation: 0,
      polygon: [
        [x, 0],
        [x + 4, 0],
        [x + 4, 4],
        [x, 4],
      ],
    })
  const a = slab('slab_a', 0),
    b = slab('slab_b', 10)
  const item = {
    ...ItemNode.parse({
      id: 'item_floor',
      parentId: level.id,
      position: [2, 0, 2],
      asset: {
        id: 'sink',
        name: 'Sink',
        category: 'sink',
        src: '/sink.glb',
        dimensions: [1, 1, 1],
      },
    }),
    source: { manifest: { cutters: [{ host: 'slab' }] } },
  } as unknown as ItemNode
  level.children.push(a.id, b.id, item.id)
  const nodes = Object.fromEntries([a, b, item, level].map((n) => [n.id, n]))
  useScene.document.load({ ...previous, nodes, rootNodeIds: [level.id] })
  const invalidated = new Set<string>()
  const stop = subscribeRoomGeometryInvalidations((id) => invalidated.add(id))
  const dispose = initializeObjectCutInvalidation()
  try {
    expect(invalidated).toEqual(new Set([a.id]))
    invalidated.clear()
    useLiveNodeOverrides.getState().set(b.id, { polygon: slab('slab_b', 15).polygon })
    expect(invalidated.size).toBe(0)
    useLiveTransforms.getState().set(item.id, { position: [17, 0, 2], rotation: 0 })
    expect(invalidated).toEqual(new Set([a.id, b.id]))
  } finally {
    dispose()
    stop()
    useLiveNodeOverrides.getState().clear(b.id)
    useLiveTransforms.getState().clear(item.id)
    useScene.document.load(previous)
  }
})
