import { afterEach, beforeEach, expect, test } from 'bun:test'
import { ItemNode, LevelNode, WallNode, WindowNode } from '../schema'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { shownHosted, shownNode } from './shown-tree'
import useScene, { applySceneOperationPatch } from './use-scene'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}
const asset = { id: 'fixture', name: 'Fixture', category: 'test', src: '/f.glb', thumbnail: '' }
const level = LevelNode.parse({ id: 'level_a', children: ['item_a', 'item_b'] })
const item = (id: string, parentId: string, children: string[] = []) =>
  ItemNode.parse({ id, parentId, children, asset })
const scene = () => useScene.getState()
const { transient } = useScene.document
const children = (id: string) => (shownNode(id) as { children?: string[] }).children
const load = (...nodes: AnyNode[]) =>
  scene().setScene(Object.fromEntries([level, ...nodes].map((n) => [n.id, n])) as never, [
    level.id as AnyNodeId,
  ])

beforeEach(() =>
  load(
    item('item_a', level.id, ['item_x', 'item_c']),
    item('item_x', 'item_a'),
    item('item_c', 'item_a'),
    item('item_b', level.id),
  ),
)
afterEach(() => transient.clearAll())
const hold = (owner = 'hand', parentId = 'item_b') =>
  transient.publish(owner, {
    inputFields: { item_x: ['parentId', 'position', 'wallId'] },
    transforms: { item_x: { position: [0, 1, 0], rotation: 0, hostLocal: true } },
    overrides: { item_x: { parentId } },
  } as never)

test('what a host shows follows the document while something is held over another', () => {
  hold()
  expect(children('item_a')).toEqual(['item_c'])
  scene().createNode(item('item_new', 'item_b'), 'item_b' as AnyNodeId)
  expect(children('item_b')).toEqual(['item_new', 'item_x'])
  // Someone else puts C on the storey and A on C, in one go.
  useScene.transaction(() => {
    scene().updateNode('item_c' as AnyNodeId, { parentId: level.id } as never)
    scene().updateNode('item_a' as AnyNodeId, { parentId: 'item_c' } as never)
  })
  expect(children('item_a')).toEqual([])
  expect(children('item_c')).toEqual(['item_a'])
  expect(children('item_b')).toEqual(['item_new', 'item_x'])
})

test('a save from elsewhere is kept from what is held, not from the hosts it leaves and hangs on', () => {
  const none = { nodeCreates: [], nodeDeletes: [], nodeUpdates: [], materialChanges: [] }
  const goes = (id: string, position: number) =>
    applySceneOperationPatch({
      ...none,
      nodeDeletes: [{ node: scene().nodes[id as AnyNodeId]!, position }],
    } as never)
  const comes = (id: string, parentId: string, position: number) =>
    applySceneOperationPatch({
      ...none,
      nodeCreates: [{ node: item(id, parentId), position }],
    } as never)
  hold()
  expect(goes('item_x', 0)).toBe(false)
  expect(goes('item_c', 1)).toBe(true)
  expect(comes('item_new', 'item_b', 0)).toBe(true)
  expect(children('item_b')).toEqual(['item_new', 'item_x'])
  expect(comes('item_far', level.id, 2)).toBe(true)
  expect(goes('item_new', 0)).toBe(true)
  expect(goes('item_b', 1)).toBe(true)
})

test('an edit that puts the host held over under what is held shows the scene as it is', () => {
  hold()
  scene().updateNode('item_b' as AnyNodeId, { parentId: 'item_x' } as never)
  expect(shownNode('item_x')!.parentId).toBe('item_a')
  expect(children('item_x')).toEqual(['item_b'])
  expect(children('item_b')).toEqual([])
})

test('one owner places a thing, whole; others say the rest of it and of its hosts', () => {
  transient.publish('theirs', { overrides: { item_x: { wallId: 'wall_1', name: 'Theirs' } } })
  hold()
  transient.publish('rename', { overrides: { item_b: { name: 'Shelf' } } })
  expect(shownNode('item_x')).toMatchObject({ parentId: 'item_b', name: 'Theirs' })
  expect(shownNode('item_x')).not.toHaveProperty('wallId')
  expect(shownNode('item_b')).toMatchObject({ name: 'Shelf', children: ['item_x'] })
  expect(transient.placedByOther('hand', 'item_x')).toBe(false)
  hold('later', level.id)
  expect(transient.placedByOther('hand', 'item_x')).toBe(true)
  expect(children('item_b')).toEqual([])
})

test('what hangs on a surface is given as it is shown there', () => {
  const wall = (id: string, z: number, children: string[] = []) =>
    WallNode.parse({ id, parentId: level.id, start: [0, z], end: [4, z], children })
  load(
    wall('wall_a', 0, ['window_a']),
    wall('wall_b', 3),
    WindowNode.parse({ id: 'window_a', parentId: 'wall_a', wallId: 'wall_a', position: [2, 1, 0] }),
  )
  expect(shownHosted('wall_a' as AnyNodeId)).toHaveLength(1)
  const hostedBy = { hostId: 'wall_b', surfaceId: 'a', cutMode: 'through' }
  transient.publish('hand', {
    overrides: { window_a: { parentId: 'wall_b', wallId: 'wall_b', hostedBy } },
  })
  expect(shownHosted('wall_a' as AnyNodeId)).toEqual([])
  expect(shownHosted('wall_b' as AnyNodeId)).toMatchObject([{ hostedBy }])
})
