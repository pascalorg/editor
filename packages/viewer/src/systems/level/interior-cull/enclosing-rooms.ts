import {
  type AnyNode,
  containsPoint,
  distanceToBoundary,
  furnishingOf,
  isNativeWall,
  polygonsOverlap,
  useDrawnOverrides,
} from '@pascal-app/core'
import type * as THREE from 'three'
import { isDecorAsset, isSilhouetteLevel, SILHOUETTE_ROOM } from './furnishings'
import { isLevelGlazingProtected } from './glazing'
import {
  getLevelCullMetadata,
  isNodeTreeVisible,
  type LevelCullMetadata,
  type LevelRoom,
} from './level-metadata'
import { resolveNodeLevelXZ } from './level-position'
import { coversRectangle, rectangle } from './plate-coverage'

export function isInteriorDecor(
  node: AnyNode | undefined,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  {
    position,
    radius,
    allowUnzoned = false,
  }: { position?: readonly [number, number]; radius?: number; allowUnzoned?: boolean } = {},
): boolean {
  if (!isDecorAsset(node, levelId, nodes)) return false
  const meta = getLevelCullMetadata(nodes)
  if (!meta.rooms.get(levelId)?.length) return allowUnzoned && !meta.openZones.has(levelId)
  return !!interiorDecorRoom(node, levelId, nodes, position, radius)
}

export function interiorDecorRoom(
  node: AnyNode,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  position?: readonly [number, number],
  radius?: number,
) {
  const meta = getLevelCullMetadata(nodes)
  const rooms = meta.rooms.get(levelId)
  const size = furnishingOf(node)?.size
  if (!rooms?.length || !size) return false
  const pos = resolveNodeLevelXZ(node, levelId, nodes, position)
  if (!pos) return false
  const [x, z] = pos
  const [w, , d] = size
  const inset = Math.max(radius ?? 0, Math.hypot(w, d) / 2) + 0.3
  const samples = meta.decorRooms.get(node) ?? []
  for (const sample of samples)
    if (sample.levelId === levelId && sample.x === x && sample.z === z && sample.inset === inset)
      return sample.room
  const room = findDecorRoom(levelId, meta, rooms, [x, z], inset)
  // At most the authored position, mounted pivot and measured center. Do
  // not retain an edit history while an item moves.
  if (!samples.length) meta.decorRooms.set(node, samples)
  if (samples.length === 3) samples.shift()
  samples.push({ levelId, x, z, inset, room })
  return room
}

function findDecorRoom(
  levelId: string,
  meta: LevelCullMetadata,
  rooms: LevelRoom[],
  pt: [number, number],
  inset: number,
): LevelRoom | false {
  const outside = meta.openZones.get(levelId)
  if (outside && (containsPoint(outside, pt) || distanceToBoundary(outside, pt) <= inset))
    return false
  for (const room of rooms) {
    if (!room.enclosed || room.overVoid || SILHOUETTE_ROOM.test(room.name)) continue
    const plan = [{ outer: room.polygon, holes: room.holes }]
    if (!containsPoint(plan, pt) || distanceToBoundary(plan, pt) <= inset) continue
    // Imported room labels often suppress their own floor/ceiling because a
    // separate slab and soffit already supply them.
    if (!room.floored && !containsPoint(meta.upperSlabCoverByLevelId.get(levelId) ?? [], pt))
      continue
    if (!room.ceiled && !containsPoint(meta.ceilingEnclosures.get(levelId) ?? [], pt)) continue
    return room
  }
  return false
}

/** A label can prove enclosure only if it cannot be reached through an unowned opening. */
export function sealedWalkRoom(
  room: LevelRoom,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  meta: LevelCullMetadata,
) {
  const live = useDrawnOverrides.getState().overrides
  if (
    !room.enclosed ||
    room.parted ||
    room.holes.length ||
    meta.floorPlates
      .get(levelId)
      ?.some((plate) => plate.holes?.some((hole) => polygonsOverlap(room.polygon, hole))) ||
    room.overVoid ||
    live.has(room.id) ||
    live.has(levelId) ||
    meta.levelsWithPortals.has(levelId) ||
    isLevelGlazingProtected(levelId, meta)
  )
    return false
  const { walls } = room
  if (!walls.length) return !room.fromWalls
  return (
    walls.length >= 3 &&
    walls.every((id) => {
      const wall = nodes[id]
      return (
        isNativeWall(wall) &&
        isNodeTreeVisible(wall, nodes) &&
        !live.has(id) &&
        wall.wallType !== 'curtain' &&
        wall.wallType !== 'railing' &&
        !wall.supportOffset &&
        !wall.curveOffset &&
        !wall.endHeightOffset &&
        (wall.height === undefined || wall.height >= (meta.heights.get(levelId) ?? Infinity)) &&
        !wall.children?.some((child) => !nodes[child])
      )
    })
  )
}

// Use measured extents, including the offset of a GLB from its authored pivot.
// A suite label overlapping a gallery must never take precedence over the gallery.
export function enclosedFloorRoom(
  bounds: THREE.Box3,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  const { min, max } = bounds
  const meta = getLevelCullMetadata(nodes)
  if (
    bounds.isEmpty() ||
    min.y < -0.05 ||
    max.y > (meta.heights.get(levelId) ?? 0) ||
    isSilhouetteLevel(nodes[levelId])
  )
    return
  const x = min.x - 0.02,
    z = min.z - 0.02,
    r = max.x + 0.02,
    b = max.z + 0.02
  let rect: [number, number][] | undefined
  let found: LevelRoom | undefined
  for (const room of meta.rooms.get(levelId) ?? []) {
    if (room.overVoid || room.open || SILHOUETTE_ROOM.test(room.name)) {
      rect ??= rectangle(x, z, r, b)
      if (polygonsOverlap(room.polygon, rect)) return
    } else if (
      !found &&
      room.enclosed &&
      coversRectangle(room, x, z, r, b) &&
      (room.floored ||
        meta.floorPlates
          .get(levelId)
          ?.some((p) => p.type === 'slab' && coversRectangle(p, x, z, r, b))) &&
      (room.ceiled ||
        meta.floorPlates
          .get(levelId)
          ?.some((p) => p.type === 'ceiling' && coversRectangle(p, x, z, r, b)))
    ) {
      found = room
    }
  }
  return found
}

export function enclosedFloorPlates(
  bounds: THREE.Box3,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  if (enclosedFloorRoom(bounds, levelId, nodes))
    return getLevelCullMetadata(nodes).floorPlates.get(levelId)
}
