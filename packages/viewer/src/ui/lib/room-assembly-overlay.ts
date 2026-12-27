import {
  type AnyNode,
  computeRoomVolume,
  editRecord,
  type RoomVolumeResult,
} from '@pascal-app/core'
import type { RoomSelectionGeometry, RoomSelectionRecord } from './room-selection'

export type RoomAssemblyHeights = RoomVolumeResult | null

/** Flat level-local position buffers; the renderer only wraps them. */
export type RoomAssembly = {
  floor: Float32Array
  surfaces: Float32Array
  outline: Float32Array
}

const FLOOR_LIFT = 0.005

export function resolveRoomAssemblyHeights(
  room: RoomSelectionRecord,
  nodes: Readonly<Record<string, AnyNode>>,
  overrides?: ReadonlyMap<string, Record<string, unknown>>,
): RoomAssemblyHeights {
  // The room's own preview cannot change the sections below its floor.
  const zone = nodes[room.zoneId]
  if (zone?.type !== 'zone') return null
  if (!overrides?.size) return computeRoomVolume(zone, nodes)
  if (overrides.size === 1 && overrides.has(zone.id))
    return computeRoomVolume({ ...zone, ...overrides.get(zone.id) }, nodes)
  const draft = editRecord(nodes)
  for (const [id, fields] of overrides)
    if (nodes[id]) draft[id] = { ...nodes[id], ...fields } as AnyNode
  return computeRoomVolume(draft[zone.id] as typeof zone, draft)
}

const cache = new WeakMap<
  RoomSelectionGeometry,
  { volume: RoomAssemblyHeights; assembly: RoomAssembly }
>()

export function getRoomAssembly(
  geometry: RoomSelectionGeometry,
  volume: RoomAssemblyHeights,
): RoomAssembly {
  const cached = cache.get(geometry)
  if (cached?.volume === volume) return cached.assembly
  const assembly = buildRoomAssembly(volume)
  cache.set(geometry, { volume, assembly })
  return assembly
}

export function buildRoomAssembly(volume: RoomAssemblyHeights): RoomAssembly {
  const floor = volume?.floorTriangles.slice() ?? new Float32Array()
  for (let i = 1; i < floor.length; i += 3) floor[i]! += FLOOR_LIFT
  const surfaces = new Float32Array(
    volume ? volume.wallQuads.length + volume.topTriangles.length : 0,
  )
  if (volume) {
    surfaces.set(volume.wallQuads)
    surfaces.set(volume.topTriangles, volume.wallQuads.length)
  }
  return {
    floor,
    surfaces,
    outline: volume?.outlineSegments ?? new Float32Array(),
  }
}
