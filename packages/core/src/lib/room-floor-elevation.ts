import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, SlabNode, ZoneNode } from '../schema'
import { hasNativeTrait } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { floorPlateHoldsUnderside } from './floor-foundation-datum'
import { area } from './polygon-boolean'
import { resolveSiteTerrainVersion } from './terrain-version'

type Nodes = Readonly<Record<string, AnyNode>>
const isRoom = (node: AnyNode | undefined): node is ZoneNode =>
  node?.type === 'zone' && node.spaceRole === 'room'
const isGroundRoom = (node: AnyNode | undefined): node is ZoneNode =>
  isRoom(node) && node.floor?.support !== 'open'

const slabAreaCache = new WeakMap<SlabNode, number>()

function isDeeplyFrozenSlabGeometry(slab: SlabNode): boolean {
  if (!Object.isFrozen(slab) || !Object.isFrozen(slab.polygon)) return false
  for (let i = 0; i < slab.polygon.length; i++) {
    if (!Object.isFrozen(slab.polygon[i])) return false
  }
  if (slab.holes) {
    if (!Object.isFrozen(slab.holes)) return false
    for (let h = 0; h < slab.holes.length; h++) {
      const hole = slab.holes[h]!
      if (!Object.isFrozen(hole)) return false
      for (let i = 0; i < hole.length; i++) {
        if (!Object.isFrozen(hole[i])) return false
      }
    }
  }
  return true
}

function slabArea(slab: SlabNode): number {
  const cached = slabAreaCache.get(slab)
  if (cached !== undefined) return cached
  const value = area([{ outer: slab.polygon, holes: slab.holes }])
  if (isDeeplyFrozenSlabGeometry(slab)) slabAreaCache.set(slab, value)
  return value
}

type FloorElevationCache = {
  version: number
  footprintsByLevel: Map<string, SlabNode[]>
  slabByZone: Map<string, SlabNode> | null
  zoneBySeparator: Map<string, ZoneNode> | null
  ownPlates: Map<string, SlabNode | null>
  elevations: Map<string, number>
}

const floorCaches = new WeakMap<Nodes, FloorElevationCache>()

function getFloorCache(nodes: Nodes): FloorElevationCache | null {
  const version = nodeRecordVersion(nodes)
  if (version === undefined) return null
  let cache = floorCaches.get(nodes)
  if (!cache || cache.version !== version) {
    cache = {
      version,
      footprintsByLevel: new Map(),
      slabByZone: null,
      zoneBySeparator: null,
      ownPlates: new Map(),
      elevations: new Map(),
    }
    floorCaches.set(nodes, cache)
  }
  return cache
}

function computeLevelFootprints(nodes: Nodes, levelId: string): SlabNode[] {
  const basePlates: Array<{ slab: SlabNode; area: number }> = []
  for (const node of queryNodes(nodes, { type: 'slab', parentId: levelId }).filter((node) =>
    hasNativeTrait(node, 'polygon'),
  )) {
    if (hasNativeTrait(node, 'polygon') && node.plateRole === 'base' && node.parentId === levelId) {
      basePlates.push({ slab: node, area: slabArea(node) })
    }
  }
  basePlates.sort((a, b) => b.area - a.area || a.slab.id.localeCompare(b.slab.id))
  return basePlates.map((entry) => entry.slab)
}

function cachedLevelFootprints(
  nodes: Nodes,
  levelId: string,
  cache: FloorElevationCache | null,
): SlabNode[] {
  if (!cache) return computeLevelFootprints(nodes, levelId)
  let footprints = cache.footprintsByLevel.get(levelId)
  if (!footprints) {
    footprints = computeLevelFootprints(nodes, levelId)
    cache.footprintsByLevel.set(levelId, footprints)
  }
  return footprints
}

/** The level's footprints, largest first (ties by id, so the order is stable). */
export function levelFootprints(nodes: Record<string, AnyNode>, levelId: string): SlabNode[] {
  const cache = getFloorCache(nodes)
  const footprints = cachedLevelFootprints(nodes, levelId, cache)
  return cache ? [...footprints] : footprints
}

/** A room's separate base plate, only when no other ground room shares it. */
export function roomOwnPlate(nodes: Nodes, zoneId: string): SlabNode | null {
  const cache = getFloorCache(nodes)
  if (cache && cache.ownPlates.has(zoneId)) return cache.ownPlates.get(zoneId)!
  const zone = nodes[zoneId]
  let result: SlabNode | null = null
  if (isRoom(zone) && zone.floor?.footprint && zone.floor.support !== 'open' && zone.parentId) {
    const plate = cachedLevelFootprints(nodes, zone.parentId, cache).find((candidate) =>
      candidate.zoneIds?.includes(zoneId),
    )
    if (plate) {
      const alone = !(plate.zoneIds ?? []).some((id) => id !== zoneId && isGroundRoom(nodes[id]))
      if (alone) result = plate
    }
  }
  cache?.ownPlates.set(zoneId, result)
  return result
}

function slabForZone(
  nodes: Nodes,
  zoneId: string,
  cache: FloorElevationCache | null,
): SlabNode | undefined {
  if (!cache) {
    for (const node of queryNodes(nodes, { type: 'slab' }).filter((node) =>
      hasNativeTrait(node, 'polygon'),
    )) {
      if (hasNativeTrait(node, 'polygon') && node.zoneIds?.includes(zoneId)) return node
    }
    return undefined
  }
  if (!cache.slabByZone) {
    const map = new Map<string, SlabNode>()
    for (const node of queryNodes(nodes, { type: 'slab' }).filter((node) =>
      hasNativeTrait(node, 'polygon'),
    )) {
      if (!node.zoneIds) continue
      for (const id of node.zoneIds) {
        if (!map.has(id)) map.set(id, node)
      }
    }
    cache.slabByZone = map
  }
  return cache.slabByZone.get(zoneId)
}

const basePlateOf = (nodes: Nodes, zone: ZoneNode): SlabNode | undefined =>
  zone.parentId
    ? cachedLevelFootprints(nodes, zone.parentId, getFloorCache(nodes)).find((plate) =>
        plate.zoneIds?.includes(zone.id),
      )
    : undefined

/**
 * How far a room's stored elevation rides above the level's datum. On Terrain v2 the shared floor
 * follows the ground, and a stored step is measured from it; an authored floor height, a floor of
 * the room's own and every room on Terrain v1 keep the elevation that is written.
 */
export function roomFloorElevationOffset(nodes: Nodes, zoneId: string): number {
  const zone = nodes[zoneId]
  if (!isGroundRoom(zone) || zone.floor?.footprint) return 0
  const base = basePlateOf(nodes, zone)
  if (
    !base ||
    base.elevation === DEFAULT_SLAB_ELEVATION ||
    base.floorHeight !== undefined ||
    base.referenceFloorElevation !== undefined ||
    floorPlateHoldsUnderside(nodes, base) ||
    resolveSiteTerrainVersion(nodes) === 1
  )
    return 0
  return base.elevation - DEFAULT_SLAB_ELEVATION
}

/** The walking surface a room's stored floor asks for; undefined when it follows its plate. */
export function storedRoomFloorElevation(nodes: Nodes, zoneId: string): number | undefined {
  const zone = nodes[zoneId]
  if (zone?.type !== 'zone') return undefined
  if (typeof zone.floor?.elevation === 'number')
    return zone.floor.elevation + roomFloorElevationOffset(nodes, zoneId)
  if (zone.floor?.drop === undefined || resolveSiteTerrainVersion(nodes) === 1) return undefined
  const base = basePlateOf(nodes, zone)
  return base && base.elevation - zone.floor.drop
}

/** The walking surface of a room: its own elevation, else its plate's. */
export function roomFloorElevation(nodes: Nodes, zoneId: string): number {
  const cache = getFloorCache(nodes)
  const cached = cache?.elevations.get(zoneId)
  if (cached !== undefined) return cached
  const zone = nodes[zoneId]
  if (zone?.type !== 'zone') {
    cache?.elevations.set(zoneId, 0)
    return 0
  }
  const own = roomOwnPlate(nodes, zoneId)
  const stored = own ? undefined : storedRoomFloorElevation(nodes, zoneId)
  let result: number
  if (own) {
    result = own.elevation
  } else if (stored !== undefined) {
    result = stored
  } else {
    const plate = slabForZone(nodes, zoneId, cache)
    result = hasNativeTrait(plate, 'polygon') ? (plate.elevation ?? 0.05) : 0.05
  }
  cache?.elevations.set(zoneId, result)
  return result
}

/** The walking surface of a room the separator closes, else zero. */
export function separatorFloorElevation(nodes: Nodes, separatorId: string): number {
  const cache = getFloorCache(nodes)
  let zone: ZoneNode | undefined
  if (!cache) {
    for (const node of queryNodes<ZoneNode>(nodes, { type: 'zone' })) {
      if (node.type === 'zone' && node.boundarySeparatorIds.includes(separatorId)) {
        zone = node
        break
      }
    }
  } else {
    if (!cache.zoneBySeparator) {
      const map = new Map<string, ZoneNode>()
      for (const node of queryNodes<ZoneNode>(nodes, { type: 'zone' })) {
        if (node.type !== 'zone') continue
        for (const id of node.boundarySeparatorIds) {
          if (!map.has(id)) map.set(id, node)
        }
      }
      cache.zoneBySeparator = map
    }
    zone = cache.zoneBySeparator.get(separatorId)
  }
  return zone ? roomFloorElevation(nodes, zone.id) : 0
}
