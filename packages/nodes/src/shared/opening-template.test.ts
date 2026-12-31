import { expect, test } from 'bun:test'
import { DoorNode, WindowNode } from '@pascal-app/core'
import { doorRenderDefinition } from '../door/definition.render'
import { buildPlainDoorGeometry } from '../door/plain-geometry'
import { windowRenderDefinition } from '../window/definition.render'
import { buildPlainWindowGeometry } from '../window/plain-geometry'
import { openingShape } from './opening-template'

const input = {
  detail: 'high',
  depsVersion: 'test',
  deps: { wallThickness: 0.15, casingHost: { thickness: 0.15 } },
} as const
const door = DoorNode.parse({
  id: 'door_test',
  position: [2, 1, 0],
  casingFaceA: true,
  casingFaceB: true,
})
test('translated, repainted openings match independent builds including their own slots', () => {
  for (const node of [
    door,
    WindowNode.parse({ id: 'window_test', position: [2, 1, 0], sill: true }),
  ]) {
    const next = {
      ...node,
      id: node.type === 'door' ? 'door_other' : 'window_other',
      position: [4, 1.5, 0],
      parentId: 'wall_other',
      hostedBy: { hostId: 'wall_other', surfaceId: 'a', cutMode: 'through' },
      name: 'Other',
      slots: { frame: 'scene:blue' },
    } as typeof node
    const make = (n: typeof node) =>
      n.type === 'door'
        ? buildPlainDoorGeometry({ ...input, node: n })
        : buildPlainWindowGeometry({ ...input, node: n })
    const template = (node.type === 'door' ? doorRenderDefinition : windowRenderDefinition)
      .compiledGeometry.wall.openingTemplate!
    const original = make(node)
    const placed = template(next)!
    expect(placed.shape).toEqual(template(node)!.shape)
    expect({
      ...original,
      materialSlots: original.materialSlots.map((s) => placed.slots.get(s.slotId)),
    }).toEqual(make(next))
  }
})
test('facing, depth, dimensions and hardware are part of the local recipe', () => {
  for (const change of [
    { position: [2, 1, 0.03] as [number, number, number] },
    { rotation: [0, Math.PI, 0] as [number, number, number] },
    { width: 1.6 },
    { hingesSide: 'right' as const },
  ]) {
    expect(openingShape({ ...door, ...change })).not.toEqual(openingShape(door))
  }
})
