import { describe, expect, spyOn, test } from 'bun:test'
import { freeze } from '../document/values'
import { registerNodeQueries } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import { type AnyNode, LevelNode, SlabNode, ZoneNode } from '../schema'
import * as polygonBoolean from './polygon-boolean'
import {
  levelFootprints,
  roomFloorElevation,
  roomOwnPlate,
  separatorFloorElevation,
} from './room-floor-elevation'

function makeImmutableSnapshot(list: AnyNode[]): Record<string, AnyNode> {
  const byType = new Map<string, AnyNode[]>()
  const nodes: Record<string, AnyNode> = {}
  const frozenList = list.map((node) => freeze(node))
  for (const node of frozenList) {
    nodes[node.id] = node
    const bucket = byType.get(node.type)
    if (bucket) bucket.push(node)
    else byType.set(node.type, [node])
  }
  const queryCalls = { count: 0 }
  registerNodeQueries(
    nodes,
    (where) => {
      queryCalls.count++
      const types = where.type ? (Array.isArray(where.type) ? where.type : [where.type]) : null
      const source = types ? types.flatMap((t) => byType.get(t) ?? []) : frozenList
      return source.filter((node) => {
        if (where.parentId !== undefined && node.parentId !== where.parentId) return false
        return true
      })
    },
    undefined,
    { immutable: true },
  )
  Object.defineProperty(nodes, '__queryCalls', { value: queryCalls, enumerable: false })
  return nodes
}

const square = (ox: number, oz: number, size: number): [number, number][] => [
  [ox, oz],
  [ox + size, oz],
  [ox + size, oz + size],
  [ox, oz + size],
]

describe('room-floor-elevation scaling and caching', () => {
  test('queries slabs once and caches footprints across many rooms on an immutable snapshot', () => {
    const level = LevelNode.parse({ id: 'level_1' })
    const zones: ZoneNode[] = []
    for (let i = 0; i < 30; i++) {
      zones.push(
        ZoneNode.parse({
          id: `zone_${i}`,
          parentId: level.id,
          name: `Room ${i}`,
          spaceRole: 'room',
          polygon: square(i * 5, 0, 4),
          boundarySeparatorIds: [`sep_${i}`],
          floor: i === 0 ? { footprint: 'slab_base_a' } : undefined,
        }),
      )
    }
    const baseA = SlabNode.parse({
      id: 'slab_base_a',
      parentId: level.id,
      plateRole: 'base',
      elevation: 0.25,
      polygon: square(0, 0, 4),
      zoneIds: ['zone_0'],
    })
    const baseB = SlabNode.parse({
      id: 'slab_base_b',
      parentId: level.id,
      plateRole: 'base',
      elevation: 0.1,
      polygon: square(5, 0, 150),
      zoneIds: zones.slice(1).map((z) => z.id),
    })

    const nodes = makeImmutableSnapshot([level, baseA, baseB, ...zones])
    const queryCalls = (nodes as unknown as { __queryCalls: { count: number } }).__queryCalls
    const areaSpy = spyOn(polygonBoolean, 'area')
    try {
      // First pass across all 30 rooms + 30 separators.
      expect(roomFloorElevation(nodes, 'zone_0')).toBe(0.25)
      for (let i = 1; i < 30; i++) {
        expect(roomFloorElevation(nodes, `zone_${i}`)).toBe(0.1)
        expect(separatorFloorElevation(nodes, `sep_${i}`)).toBe(0.1)
      }
      // Second pass hits the per-snapshot cache without touching queries or area().
      const queriesAfterFirstPass = queryCalls.count
      expect(queriesAfterFirstPass).toBeLessThanOrEqual(3)
      expect(areaSpy.mock.calls.length).toBe(2)

      for (let i = 0; i < 30; i++) {
        expect(roomFloorElevation(nodes, `zone_${i}`)).toBe(i === 0 ? 0.25 : 0.1)
        expect(separatorFloorElevation(nodes, `sep_${i}`)).toBe(i === 0 ? 0.25 : 0.1)
      }
      expect(levelFootprints(nodes, level.id).map((s) => s.id)).toEqual([
        'slab_base_b',
        'slab_base_a',
      ])
      expect(roomOwnPlate(nodes, 'zone_0')?.id).toBe('slab_base_a')
      expect(queryCalls.count).toBe(queriesAfterFirstPass)
      expect(areaSpy.mock.calls.length).toBe(2)

      // On a new snapshot where slabs kept their references, area() is not recomputed.
      const nextNodes = makeImmutableSnapshot([level, baseA, baseB, ...zones])
      expect(levelFootprints(nextNodes, level.id).map((s) => s.id)).toEqual([
        'slab_base_b',
        'slab_base_a',
      ])
      expect(areaSpy.mock.calls.length).toBe(2)
    } finally {
      areaSpy.mockRestore()
    }
  })

  test('editRecord writes and plain mutable records never return stale elevations', () => {
    const level = LevelNode.parse({ id: 'level_mut' })
    const zone = ZoneNode.parse({
      id: 'zone_mut',
      parentId: level.id,
      name: 'Room',
      spaceRole: 'room',
      polygon: square(0, 0, 4),
    })
    const slab = SlabNode.parse({
      id: 'slab_mut',
      parentId: level.id,
      elevation: 0.1,
      polygon: square(0, 0, 4),
      zoneIds: [zone.id],
    })

    const base = makeImmutableSnapshot([level, zone, slab])
    const draft = editRecord(base)
    expect(roomFloorElevation(draft, zone.id)).toBe(0.1)
    draft[slab.id] = { ...slab, elevation: 0.4 }
    expect(roomFloorElevation(draft, zone.id)).toBe(0.4)

    const plain: Record<string, AnyNode> = {
      [level.id]: level,
      [zone.id]: zone,
      [slab.id]: slab,
    }
    expect(roomFloorElevation(plain, zone.id)).toBe(0.1)
    plain[slab.id] = { ...slab, elevation: 0.6 }
    expect(roomFloorElevation(plain, zone.id)).toBe(0.6)
  })

  test('in-place vertex edits on mutable base plates recompute footprint area and room elevation', () => {
    const level = LevelNode.parse({ id: 'level_area_mut' })
    const zone = ZoneNode.parse({
      id: 'zone_area_mut',
      parentId: level.id,
      name: 'Room',
      spaceRole: 'room',
      polygon: square(0, 0, 4),
      floor: { footprint: 'slab_big' },
    })
    const plateA = SlabNode.parse({
      id: 'slab_a',
      parentId: level.id,
      plateRole: 'base',
      elevation: 0.2,
      polygon: square(0, 0, 4), // area 16
      zoneIds: [zone.id],
    })
    const plateB = SlabNode.parse({
      id: 'slab_b',
      parentId: level.id,
      plateRole: 'base',
      elevation: 0.5,
      polygon: square(0, 0, 2), // area 4
      zoneIds: [zone.id],
    })
    const nodes: Record<string, AnyNode> = {
      [level.id]: level,
      [zone.id]: zone,
      [plateA.id]: plateA,
      [plateB.id]: plateB,
    }

    expect(levelFootprints(nodes, level.id).map((s) => s.id)).toEqual(['slab_a', 'slab_b'])
    expect(roomFloorElevation(nodes, zone.id)).toBe(0.2)

    // Enlarge competing base plate B in place (area 4 -> 100) without cloning slab or polygon array.
    plateB.polygon[1]![0] = 10
    plateB.polygon[2]![0] = 10
    plateB.polygon[2]![1] = 10
    plateB.polygon[3]![1] = 10

    expect(levelFootprints(nodes, level.id).map((s) => s.id)).toEqual(['slab_b', 'slab_a'])
    expect(roomFloorElevation(nodes, zone.id)).toBe(0.5)
  })
})
