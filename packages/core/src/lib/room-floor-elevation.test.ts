import { expect, spyOn, test } from 'bun:test'
import { freeze } from '../document/values'
import { registerNodeQueries } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import { type AnyNode, LevelNode, SlabNode, ZoneNode } from '../schema'
import * as polygonBoolean from './polygon-boolean'
import {
  levelFootprints,
  roomFloorElevation,
  separatorFloorElevation,
} from './room-floor-elevation'

function immutableSnapshot(list: AnyNode[]): Record<string, AnyNode> {
  const nodes: Record<string, AnyNode> = {}
  for (const node of list) nodes[node.id] = freeze(node)
  const all = Object.values(nodes)
  const query = (where: { type?: string | string[]; parentId?: string }) =>
    all.filter(
      (n) =>
        (!where.type || [where.type].flat().includes(n.type)) &&
        (where.parentId === undefined || n.parentId === where.parentId),
    )
  registerNodeQueries(nodes, query as never, undefined, { immutable: true })
  return nodes
}

const square = (ox: number, oz: number, size: number): [number, number][] => [
  [ox, oz],
  [ox + size, oz],
  [ox + size, oz + size],
  [ox, oz + size],
]
const level = LevelNode.parse({ id: 'level_1' })
const zone = (id: string, polygon = square(0, 0, 4), extra = {}) =>
  ZoneNode.parse({ id, parentId: level.id, name: id, spaceRole: 'room', polygon, ...extra })
const plate = (id: string, elevation: number, polygon: [number, number][], zoneIds: string[]) =>
  SlabNode.parse({ id, parentId: level.id, plateRole: 'base', elevation, polygon, zoneIds })

test('many rooms on one immutable snapshot resolve correct elevations and compute plate areas once', () => {
  const zones = Array.from({ length: 30 }, (_, i) =>
    zone(`zone_${i}`, square(i * 5, 0, 4), {
      boundarySeparatorIds: [`sep_${i}`],
      floor: i === 0 ? { footprint: 'slab_a' } : undefined,
    }),
  )
  const a = plate('slab_a', 0.25, square(0, 0, 4), ['zone_0'])
  const b = plate(
    'slab_b',
    0.1,
    square(5, 0, 150),
    zones.slice(1).map((z) => z.id),
  )
  const areaSpy = spyOn(polygonBoolean, 'area')
  try {
    const nodes = immutableSnapshot([level, a, b, ...zones])
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < 30; i++) {
        expect(roomFloorElevation(nodes, `zone_${i}`)).toBe(i === 0 ? 0.25 : 0.1)
        expect(separatorFloorElevation(nodes, `sep_${i}`)).toBe(i === 0 ? 0.25 : 0.1)
      }
    }
    // A new snapshot that kept the plate references does not recompute their areas.
    const next = immutableSnapshot([level, a, b, ...zones])
    expect(levelFootprints(next, level.id).map((s) => s.id)).toEqual(['slab_b', 'slab_a'])
    expect(areaSpy.mock.calls.length).toBe(2)
  } finally {
    areaSpy.mockRestore()
  }
})

test('draft writes, plain records and in-place plate edits never return stale elevations', () => {
  const room = zone('zone_mut', square(0, 0, 4), { floor: { footprint: 'slab_big' } })
  const slab = plate('slab_mut', 0.1, square(0, 0, 4), [room.id])
  const draft = editRecord(immutableSnapshot([level, room, slab]))
  expect(roomFloorElevation(draft, room.id)).toBe(0.1)
  draft[slab.id] = { ...slab, elevation: 0.4 }
  expect(roomFloorElevation(draft, room.id)).toBe(0.4)

  // Mutable record: enlarging a competing base plate in place flips which plate wins.
  const big = plate('slab_a', 0.2, square(0, 0, 4), [room.id])
  const small = plate('slab_b', 0.5, square(0, 0, 2), [room.id])
  const plain: Record<string, AnyNode> = { [level.id]: level, [room.id]: room, a: big, b: small }
  expect(roomFloorElevation(plain, room.id)).toBe(0.2)
  plain.a = { ...big, elevation: 0.3 }
  expect(roomFloorElevation(plain, room.id)).toBe(0.3)
  for (const [i, x, z] of [
    [1, 10, 0],
    [2, 10, 10],
    [3, 0, 10],
  ] as const)
    small.polygon[i] = [x, z]
  expect(levelFootprints(plain, level.id).map((s) => s.id)).toEqual(['slab_b', 'slab_a'])
  expect(roomFloorElevation(plain, room.id)).toBe(0.5)
})
