import { expect, test } from 'bun:test'
import type { Ring } from './polygon-boolean'
import {
  adoptableFace,
  existingRoomFace,
  type IdentityFace,
  zoneFaceFits,
} from './room-zone-adoption'

const rectangle = (x: number, y: number, width: number, height: number): Ring => [
  [x, y],
  [x + width, y],
  [x + width, y + height],
  [x, y + height],
]
const face = (key: string, outer: Ring, walls: string[]): IdentityFace => ({
  key,
  polygon: { outer, holes: [] },
  clear: { outer, holes: [] },
  boundaryWallIds: walls,
  boundarySeparatorIds: [],
})

test('an unchanged room keeps the face with its own boundaries, even where faces overlap', () => {
  // Degenerate detection (crossing walls) can report overlapping faces; the seed
  // and the overlap then point at the bigger one.
  const big = face('room-b', rectangle(0, 0, 10, 10), ['wall_1', 'wall_2', 'wall_3', 'wall_4'])
  const small = face('room-a', rectangle(0, 0, 4, 4), ['wall_1', 'wall_4', 'wall_5', 'wall_6'])
  const room = {
    id: 'zone_small',
    polygon: rectangle(0, 0, 4, 4),
    seed: [2, 2] as [number, number],
    boundaryWallIds: ['wall_6', 'wall_5', 'wall_4', 'wall_1'],
  }
  expect(existingRoomFace(room, [big, small])).toBe(1)
  expect(existingRoomFace({ ...room, boundaryWallIds: ['wall_gone'] }, [big, small])).toBe(1)
  expect(existingRoomFace({ ...room, seed: [8, 8] }, [big, small])).toBe(1)
  expect(existingRoomFace({ ...room, seed: [8, 8], boundaryWallIds: [] }, [big, small])).toBe(0)
})

test('an even split breaks the tie on the canonical face key, not on face order', () => {
  const left = face('room-left', rectangle(0, 0, 4, 4), [])
  const right = face('room-right', rectangle(4, 0, 4, 4), [])
  const zone = { id: 'zone_even', polygon: rectangle(2, 0, 4, 4) }
  expect(adoptableFace(zoneFaceFits(zone, [left, right]))?.key).toBe('room-left')
  expect(adoptableFace(zoneFaceFits(zone, [right, left]))?.key).toBe('room-left')
})

test('frozen zone fit cache keys by exact face polygon and clear polygon, not rounded face.key', () => {
  const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === 'object') {
      Object.freeze(value)
      for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
    }
    return value
  }
  const zone = deepFreeze({ id: 'zone_frozen', polygon: rectangle(0, 0, 4, 4) })
  const sharedKey = 'room-0.000,0.000|4.000,0.000|4.000,4.000|0.000,4.000'
  const sharedClear = { outer: rectangle(0.1, 0.1, 3.8, 3.8), holes: [] }
  const firstFace = {
    key: sharedKey,
    polygon: { outer: rectangle(0, 0, 4, 4), holes: [] },
    clear: sharedClear,
  }
  const shiftedFace = {
    key: sharedKey,
    polygon: { outer: rectangle(0, 0, 4.0004, 4), holes: [] },
    clear: sharedClear,
  }
  const firstFit = zoneFaceFits(zone, [firstFace])[0]!
  const shiftedFrozen = zoneFaceFits(zone, [shiftedFace])[0]!
  const shiftedUnfrozen = zoneFaceFits({ id: 'zone_frozen', polygon: rectangle(0, 0, 4, 4) }, [
    shiftedFace,
  ])[0]!
  expect(firstFit.iou).toBe(1)
  expect(shiftedFrozen.iou).toBe(shiftedUnfrozen.iou)
  expect(shiftedFrozen.iou).toBeLessThan(1)

  // Mutating a faces array between calls must not reuse stale face metadata.
  const mutableFaces = [firstFace]
  expect(zoneFaceFits(zone, mutableFaces)[0]!.iou).toBe(1)
  mutableFaces[0] = shiftedFace
  expect(zoneFaceFits(zone, mutableFaces)[0]!.iou).toBe(shiftedUnfrozen.iou)
})

test('a frozen zone whose empty holes list later gains a hole does not reuse its cached fit', () => {
  const freeze = <T>(value: T): T => {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) freeze(child)
      Object.freeze(value)
    }
    return value
  }
  const face = {
    key: 'same-rounded-key',
    polygon: { outer: rectangle(0, 0, 4, 4), holes: [] },
    clear: { outer: rectangle(0.1, 0.1, 3.8, 3.8), holes: [] },
  }
  const holes: Ring[] = []
  const zone = Object.freeze({
    id: 'zone_empty_holes',
    polygon: freeze(rectangle(0, 0, 4, 4)),
    holes,
  })
  expect(zoneFaceFits(zone, [face])[0]!.iou).toBe(1)
  holes.push(rectangle(1, 1, 2, 2))
  freeze(holes)
  expect(zoneFaceFits(zone, [face])[0]!.iou).toBe(0.75)
})
