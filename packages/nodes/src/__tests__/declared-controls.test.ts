import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  CeilingNode,
  type HandleEditPlan,
  ItemNode,
  LevelNode,
  type LostRoom,
  nodeRegistry,
  registerNode,
  SeparatorNode,
  SlabNode,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { addCeilingRegion, addFloorRegion } from '../../../editor/src/lib/paint-regions'
import { drawnEdit } from '../../../editor/src/lib/shown-edit'
import { lostRoomsNotice } from '../../../editor/src/lib/wall-edit'
import { builtinPlugin } from '../index'

const restore = nodeRegistry._snapshot()
const scene = useScene.getState()
for (const definition of builtinPlugin.nodes ?? [])
  if (!nodeRegistry.get(definition.kind)) registerNode(definition)
afterAll(() => {
  restore()
  useScene.setState(scene)
})

const parentId = 'level_declared'
const polygon: [number, number][] = [
  [0, 0],
  [4, 0],
  [4, 3],
  [0, 3],
]
const level = LevelNode.parse({ id: parentId, level: 0 })
const wall = WallNode.parse({ id: 'wall_declared', parentId, start: [0, 0], end: [4, 0] })
const line = SeparatorNode.parse({ id: 'separator_declared', parentId, start: [0, 3], end: [4, 3] })
const room = ZoneNode.parse({ id: 'zone_declared', parentId, name: 'Study', polygon })
const slab = SlabNode.parse({ id: 'slab_declared', parentId, polygon })
const ceiling = CeilingNode.parse({ id: 'ceiling_declared', parentId, polygon })
const roomCeiling = CeilingNode.parse({
  ...{ id: 'ceiling_of_room', parentId, polygon },
  ...{ boundary: 'auto', zoneId: room.id },
})
const item = ItemNode.parse({
  ...{ id: 'item_declared', parentId, position: [2, 0, 1] },
  asset: { id: 'a', category: 'c', name: 'Chair', thumbnail: '', src: '/a.glb' },
})
const nodes = Object.fromEntries(
  [level, wall, line, room, slab, ceiling, roomCeiling, item].map((node) => [node.id, node]),
) as Record<string, AnyNode>
beforeEach(() => useScene.setState({ nodes, materials: {}, readOnly: false } as never))

const capabilities = (node: AnyNode) => nodeRegistry.forNode(node)?.capabilities

describe('what the shared controls ask of a kind', () => {
  test('what bounds rooms says so, built or only drawn', () => {
    const bounds = (builtinPlugin.nodes ?? []).flatMap((definition) =>
      definition.capabilities.boundsRooms
        ? [[definition.kind, definition.capabilities.boundsRooms]]
        : [],
    )
    expect(Object.fromEntries(bounds)).toEqual({ wall: 'body', separator: 'line' })
    // A wall that is any shape of its own takes no part in the walls that meet.
    const shaped = { ...wall, shapeSource: { kind: 'script' } } as unknown as AnyNode
    expect(capabilities(shaped)?.boundsRooms).toBeUndefined()
  })

  test('an edit draws the invisible walls it makes, not the pieces of a wall that still looks whole', () => {
    const plan = {
      changes: { create: [{ node: wall }, { node: line }, { node: slab }], update: [], delete: [] },
      ...{ writes: [], drafts: [], reason: null, refused: false },
    } as unknown as HandleEditPlan
    expect(drawnEdit(plan, {}).drafts).toEqual([line])
    expect(drawnEdit({ ...plan, drafts: [line] }, {}).drafts).toEqual([line])
  })

  test('a room can take what stands in it along when it is deleted', () => {
    const { deletable } = capabilities(room)!
    if (typeof deletable !== 'object') throw new Error('Expected contents')
    expect([...deletable.contents(room, nodes as never)].sort() as string[]).toEqual(
      [wall.id, slab.id, ceiling.id, roomCeiling.id, item.id].sort(),
    )
    for (const node of [wall, line, slab, ceiling, item])
      expect(typeof capabilities(node)?.deletable).not.toBe('object')
  })

  test('settings lost are told of as the floor’s or the ceiling’s', () => {
    const lost = (surface: AnyNode) =>
      lostRoomsNotice([{ kind: 'settings', room, into: null, surface } as LostRoom])
    expect(lost(ceiling)).toBe('Part of the ceiling of Study takes the settings of the rest.')
    expect(lost(slab)).toBe('Part of the floor of Study takes the settings of the rest.')
  })

  test('a painted part is kept by the room or the ceiling it is on, and refused elsewhere', () => {
    const part: [number, number][] = [
      [1, 1],
      [2, 1],
      [2, 2],
    ]
    const paint = { materialPreset: 'library:oak' }
    const at = (id: string) => useScene.getState().nodes[id as never] as never as typeof room
    for (const node of [wall, slab, ceiling])
      expect(addFloorRegion(node.id, part, paint)).toEqual({ ok: false, message: 'Select a room' })
    for (const node of [wall, slab, room])
      expect(addCeilingRegion(node.id, part, paint)).toEqual({
        ok: false,
        message: 'Select a ceiling',
      })
    expect(addFloorRegion(room.id, part, paint).ok).toBe(true)
    expect(addCeilingRegion(roomCeiling.id, part, paint).ok).toBe(true)
    expect(addCeilingRegion(ceiling.id, part, paint).ok).toBe(true)
    expect(at(room.id).floor?.regions).toHaveLength(1)
    expect(at(room.id).ceiling?.regions).toHaveLength(1)
    expect((at(ceiling.id) as never as CeilingNode).regions).toHaveLength(1)
    // A second one is laid beside the first, not in place of it.
    const beside = part.map(([x, z]): [number, number] => [x + 1.5, z])
    expect(addFloorRegion(room.id, beside, paint).ok).toBe(true)
    expect(at(room.id).floor?.regions).toHaveLength(2)
  })
})
