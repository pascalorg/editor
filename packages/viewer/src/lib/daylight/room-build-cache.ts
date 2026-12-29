import { Box3, type Mesh, type Object3D, type Vector2, Vector3 } from 'three'
import type { Opening, OpeningSamples, Room, RoomZone } from './rooms'

/** What one build of the rooms keeps for the next, which rebuilds only around a change. */

/** More changed boxes than this cost more to test one by one than the rebuild they would save. */
export const MAX_LOCAL_CHANGES = 64

export type CachedRoomEntry = {
  key: string
  zone: RoomZone
  floorY: number
  nextY: number | undefined
  building: number
  /** Where the covers over the room are counted. */
  samples: readonly Vector2[]
  room: Room
}

export type CachedOpeningTile = {
  strip: object | undefined
  key: string
  samples: OpeningSamples[]
  floorY: number
  cos: number
  sin: number
  box: Box3
  roomIds: number[]
  roomKinds: string
}

export type CachedOpeningPair = {
  sources: OpeningSamples[]
  floorY: number
  aCeilingY: number
  bCeilingY: number | undefined
  bounds: Box3
  openings: Opening[]
}

export type CachedDoorEntry = {
  /** The node, whose switch every storey that repeats it shares. */
  id: string
  revision: number
  box: Box3
  /** The box where no wall can block the way. */
  hole: Box3
  /** The box within which an opening is this door. */
  reach: Box3
}

export type CachedGlassEntry = {
  revision: number
  portal: { center: Vector3; normal: Vector3; width: number; height: number } | null
}

/** The glass of an opening as one rectangle, or null: width and height whatever the wall's angle. */
export function glassPane(object: Object3D): CachedGlassEntry['portal'] {
  const glass: Mesh[] = []
  object.traverse((o) => {
    if ((o as Mesh).isMesh && o.userData.slotId === 'glass') glass.push(o as Mesh)
  })
  if (!glass.length) return null
  object.updateWorldMatrix(true, true)
  const inv = object.matrixWorld.clone().invert()
  const box = new Box3()
  for (const { geometry, matrixWorld } of glass) {
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    box.union(geometry.boundingBox!.clone().applyMatrix4(inv.clone().multiply(matrixWorld)))
  }
  if (box.isEmpty()) return null
  const size = box.getSize(new Vector3())
  const thinAxis = size.x < size.z ? 'x' : 'z'
  const normal = new Vector3(thinAxis === 'x' ? 1 : 0, 0, thinAxis === 'z' ? 1 : 0)
    .transformDirection(object.matrixWorld)
    .setY(0)
  if (normal.lengthSq() < 1e-6) return null
  return {
    center: box.getCenter(new Vector3()).applyMatrix4(object.matrixWorld),
    normal: normal.normalize(),
    width: thinAxis === 'x' ? size.z : size.x,
    height: size.y,
  }
}

function sameRingCoords(a: [number, number][], b: [number, number][]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false
  }
  return true
}

export function sameZoneInput(a: RoomZone, b: RoomZone): boolean {
  if (a === b) return true
  if (a.id !== b.id || a.levelIndex !== b.levelIndex || a.open !== b.open || a.group !== b.group)
    return false
  if (!sameRingCoords(a.polygon, b.polygon)) return false
  const ah = a.holes ?? []
  const bh = b.holes ?? []
  if (ah.length !== bh.length) return false
  for (let i = 0; i < ah.length; i++) {
    if (!sameRingCoords(ah[i]!, bh[i]!)) return false
  }
  return true
}

export function intersectsAnyBox(box: Box3, list: readonly Box3[]): boolean {
  for (let i = 0; i < list.length; i++) {
    if (box.intersectsBox(list[i]!)) return true
  }
  return false
}

export function sameRefList<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Whether something that covers rooms changed over any of the points where `room` counts covers. */
export function coverChangedOver(room: CachedRoomEntry, changed: readonly Box3[]): boolean {
  const from = room.floorY + 1.2
  return changed.some(
    ({ min, max }) =>
      max.y >= from &&
      room.samples.some(({ x, y: z }) => min.x <= x && max.x >= x && min.z <= z && max.z >= z),
  )
}
