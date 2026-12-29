import {
  type AnyNode,
  containsPoint,
  distanceToBoundary,
  getScaledDimensions,
  type ItemNode,
  isNativeWall,
  polygonsOverlap,
  useDrawnOverrides,
  type ZoneNode,
} from '@pascal-app/core'
import type * as THREE from 'three'
import { isDecorAsset, isSilhouetteLevel, SILHOUETTE_ROOM } from './furnishings'
import { isLevelGlazingProtected } from './glazing'
import {
  getLevelCullMetadata,
  isNodeTreeVisible,
  isOpenOrOutdoorZone,
  type LevelCullMetadata,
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
  if (!meta.zones.get(levelId)?.length) return allowUnzoned && !meta.openZones.has(levelId)
  return !!interiorDecorRoom(node, levelId, nodes, position, radius)
}

export function interiorDecorRoom(
  node: ItemNode,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  position?: readonly [number, number],
  radius?: number,
) {
  const meta = getLevelCullMetadata(nodes)
  const zones = meta.zones.get(levelId)
  if (!zones?.length) return false
  const pos = resolveNodeLevelXZ(node, levelId, nodes, position)
  if (!pos) return false
  const [x, z] = pos
  const [w, , d] = getScaledDimensions(node)
  const inset = Math.max(radius ?? 0, Math.hypot(w, d) / 2) + 0.3
  const samples = meta.rooms.get(node) ?? []
  for (const sample of samples)
    if (sample.levelId === levelId && sample.x === x && sample.z === z && sample.inset === inset)
      return sample.room
  const room = findDecorRoom(levelId, nodes, meta, zones, [x, z], inset)
  // At most the authored position, mounted pivot and measured center. Do
  // not retain an edit history while an item moves.
  if (!samples.length) meta.rooms.set(node, samples)
  if (samples.length === 3) samples.shift()
  samples.push({ levelId, x, z, inset, room })
  return room
}

function findDecorRoom(
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  meta: LevelCullMetadata,
  zones: string[],
  pt: [number, number],
  inset: number,
): ZoneNode | false {
  const outside = meta.openZones.get(levelId)
  if (outside && (containsPoint(outside, pt) || distanceToBoundary(outside, pt) <= inset))
    return false
  for (const id of zones) {
    const zone = nodes[id] as ZoneNode
    if (
      zone.enclosureStatus !== 'enclosed' ||
      zone.floor?.support === 'open' ||
      isOpenOrOutdoorZone(zone) ||
      SILHOUETTE_ROOM.test(zone.name ?? '')
    )
      continue
    const room = [{ outer: zone.polygon, holes: zone.holes ?? [] }]
    if (!containsPoint(room, pt) || distanceToBoundary(room, pt) <= inset) continue
    // Imported room labels often suppress their own floor/ceiling because a
    // separate slab and soffit already supply them.
    if (
      zone.hasFloor === false &&
      !containsPoint(meta.upperSlabCoverByLevelId.get(levelId) ?? [], pt)
    )
      continue
    if (zone.hasCeiling === false && !containsPoint(meta.ceilingEnclosures.get(levelId) ?? [], pt))
      continue
    return zone
  }
  return false
}

/** A label can prove enclosure only if it cannot be reached through an unowned opening. */
export function sealedWalkRoom(
  zone: ZoneNode,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  meta: LevelCullMetadata,
) {
  const live = useDrawnOverrides.getState().overrides
  if (
    zone.enclosureStatus !== 'enclosed' ||
    zone.boundarySeparatorIds?.length ||
    zone.holes?.length ||
    meta.floorPlates
      .get(levelId)
      ?.some((plate) => plate.holes?.some((hole) => polygonsOverlap(zone.polygon, hole))) ||
    zone.floor?.support === 'open' ||
    isOpenOrOutdoorZone(zone) ||
    live.has(zone.id) ||
    live.has(levelId) ||
    meta.levelsWithPortals.has(levelId) ||
    isLevelGlazingProtected(levelId, meta)
  )
    return false
  const walls = zone.boundaryWallIds ?? []
  if (!walls.length) return !zone.autoFromWalls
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
  let room: ZoneNode | undefined
  for (const id of meta.zones.get(levelId) ?? []) {
    const zone = nodes[id] as ZoneNode
    if (
      zone.floor?.support === 'open' ||
      isOpenOrOutdoorZone(zone) ||
      SILHOUETTE_ROOM.test(zone.name ?? '')
    ) {
      rect ??= rectangle(x, z, r, b)
      if (polygonsOverlap(zone.polygon, rect)) return
    } else if (
      !room &&
      zone.enclosureStatus === 'enclosed' &&
      coversRectangle(zone, x, z, r, b) &&
      (zone.hasFloor !== false ||
        meta.floorPlates
          .get(levelId)
          ?.some((p) => p.type === 'slab' && coversRectangle(p, x, z, r, b))) &&
      (zone.hasCeiling !== false ||
        meta.floorPlates
          .get(levelId)
          ?.some((p) => p.type === 'ceiling' && coversRectangle(p, x, z, r, b)))
    ) {
      room = zone
    }
  }
  return room
}

export function enclosedFloorPlates(
  bounds: THREE.Box3,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  if (enclosedFloorRoom(bounds, levelId, nodes))
    return getLevelCullMetadata(nodes).floorPlates.get(levelId)
}
