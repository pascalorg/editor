import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  type DoorNode,
  findLevelAncestorId,
  getLevelElevations,
  getRenderableSlabPolygon,
  type ItemNode,
  isDeckSlab,
  isOperationDoorType,
  isOutdoorRoom,
  type LevelNode,
  liftedManualSlab,
  type MultiPolygon,
  plateDoorwayCuts,
  plateLevelContext,
  rockHolesIn,
  type SlabNode,
  type WallNode,
  withHostedCutterHoles,
  type ZoneNode,
} from '@pascal-app/core'
import type * as THREE from 'three'
import {
  expandBoundsXZ,
  type LevelBoundsXZ,
  pushPolygonWithHoles,
  transformPolygonXZ,
} from './level-plan-shapes'
import type { FloorPlate } from './plate-coverage'

export const OUTDOOR_ZONE_RE =
  /terrace|terrasse|balcony|balcon|patio|porch|porche|deck|courtyard|(?<![\p{L}])cour(?![\p{L}])|garden|jardin|carport|auvent|pergola|loggia|veranda|véranda|exterior|exterieur|extérieur|outdoor/iu

export type Envelope = {
  hull: THREE.Box3
  rooms: MultiPolygon
  publicSpaces: MultiPolygon
  exterior: MultiPolygon
  shafts: MultiPolygon
  props: WeakMap<AnyNode, boolean>
}

type RoofSourceEntry = {
  levelId: string | null
  levelNumber: number
  polygons: MultiPolygon
  unbounded: boolean
}

type RoomSample = {
  levelId: string
  x: number
  z: number
  inset: number
  room: ZoneNode | false
}

export type LevelCullMetadata = {
  envelopes: Map<string, Envelope>
  // A layer change can invalidate live geometry without changing a single
  // authored ring. Keep the polygon queries with the immutable floor plan.
  rooms: WeakMap<ItemNode, RoomSample[]>
  indoor: WeakMap<
    AnyNode,
    {
      levelId: string
      x: number
      z: number
      cut: string | null
      tops: boolean
      result: boolean
    }
  >
  zones: Map<string, string[]>
  heights: Map<string, number>
  enclosures: Map<string, MultiPolygon>
  ceilingEnclosures: Map<string, MultiPolygon>
  upperFloorCoverByLevelId: Map<string, MultiPolygon>
  upperSlabCoverByLevelId: Map<string, MultiPolygon>
  opaqueUpperSlabCoverByLevelId: Map<string, MultiPolygon>
  floorPlates: Map<string, FloorPlate[]>
  slabHolesByLevelId: Map<string, [number, number][][]>
  openZones: Map<string, MultiPolygon>
  enclosureBounds: Map<string, LevelBoundsXZ>
  linkedPrototypeLevelIds: Set<string>
  buildingByLevelId: Map<string, string | null>
  siblingsByScope: Map<string, LevelNode[]>
  roofPolygonsByScope: Map<string, MultiPolygon>
  unboundedRoofScopes: Set<string>
  roofSourcesByScope: Map<string, RoofSourceEntry[]>
  levelsWithPortals: Set<string>
  openDoorOrUnglazedLevels: Set<string>
  exteriorOpeningIdsByLevel: Map<string, string[]>
  exteriorWallIdsByLevel: Map<string, string[]>
}

const levelMetadataCache = new WeakMap<Readonly<Record<string, AnyNode>>, LevelCullMetadata>()

/** Reads the document again: something it holds was edited in place. */
export function forgetLevelCullMetadata(nodes: Readonly<Record<string, AnyNode>>) {
  levelMetadataCache.delete(nodes)
}

export function findBuildingAncestorId(
  nodeId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): string | null {
  let cur: AnyNode | undefined = nodes[nodeId]
  let depth = 0
  while (cur?.parentId && depth++ < 16) {
    const parent = nodes[cur.parentId]
    if (!parent) return null
    if (parent.type === 'building') return parent.id
    cur = parent
  }
  return null
}

export function isNodeTreeVisible(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  let cur: AnyNode | undefined = node
  let depth = 0
  while (cur && depth++ < 16) {
    if (cur.visible === false) return false
    cur = cur.parentId ? nodes[cur.parentId] : undefined
  }
  return true
}

export function isOpenOrOutdoorZone(zone: ZoneNode): boolean {
  if (zone.enclosureStatus === 'open') return true
  if ((zone as { open?: unknown }).open === true) return true
  if ((zone as { outdoor?: unknown }).outdoor === true) return true
  if (isOutdoorRoom(zone)) return true
  const record = zone as ZoneNode & { role?: unknown; category?: unknown; occupancy?: unknown }
  const meta = zone.metadata as { role?: unknown; category?: unknown } | undefined
  for (const candidate of [
    zone.name,
    record.role,
    record.category,
    record.occupancy,
    meta?.role,
    meta?.category,
  ]) {
    if (typeof candidate === 'string' && OUTDOOR_ZONE_RE.test(candidate)) return true
  }
  return false
}

export function pushIdToMap(map: Map<string, string[]>, key: string, value: string) {
  let list = map.get(key)
  if (!list) {
    list = []
    map.set(key, list)
  }
  list.push(value)
}

function pushRoofSource(
  roofSourcesByScope: Map<string, RoofSourceEntry[]>,
  scopeKey: string,
  entry: RoofSourceEntry,
): void {
  let list = roofSourcesByScope.get(scopeKey)
  if (!list) {
    list = []
    roofSourcesByScope.set(scopeKey, list)
  }
  list.push(entry)
}

export function getLevelCullMetadata(nodes: Readonly<Record<string, AnyNode>>): LevelCullMetadata {
  const cached = levelMetadataCache.get(nodes)
  if (cached) return cached

  const zones = new Map<string, string[]>()
  const heights = new Map<string, number>()
  for (const [id, elevation] of getLevelElevations(nodes as Record<AnyNodeId, AnyNode>))
    heights.set(id, elevation.height)
  const enclosures = new Map<string, MultiPolygon>()
  const ceilingEnclosures = new Map<string, MultiPolygon>()
  const upperFloorCoverByLevelId = new Map<string, MultiPolygon>()
  const upperSlabCoverByLevelId = new Map<string, MultiPolygon>()
  const opaqueUpperSlabCoverByLevelId = new Map<string, MultiPolygon>()
  const floorPlates = new Map<string, FloorPlate[]>()
  const slabHolesByLevelId = new Map<string, [number, number][][]>()
  const openZones = new Map<string, MultiPolygon>()
  const enclosureBounds = new Map<string, LevelBoundsXZ>()
  const linkedPrototypeLevelIds = new Set<string>()
  const buildingByLevelId = new Map<string, string | null>()
  const siblingsByScope = new Map<string, LevelNode[]>()
  const roofPolygonsByScope = new Map<string, MultiPolygon>()
  const unboundedRoofScopes = new Set<string>()
  const roofSourcesByScope = new Map<string, RoofSourceEntry[]>()
  const levelsWithPortals = new Set<string>()
  const openDoorOrUnglazedLevels = new Set<string>()
  const exteriorOpeningIdsByLevel = new Map<string, string[]>()
  const exteriorWallIdsByLevel = new Map<string, string[]>()

  const resolve = (id: AnyNodeId) => nodes[id]
  const slabContexts = new Map<string, ReturnType<typeof plateLevelContext>>()
  const roofNodes: AnyNode[] = []
  const roofIdsWithPolygonChildren = new Set<string>()

  // Enumerating a document snapshot inside each plate's cutter and rock lookup is costly.
  // Keep the full host resolver when items carry cutters. Otherwise only visible site rocks
  // can punch holes, and the same core section test still reads the complete construction graph.
  const entries = Object.values(nodes)
  const hasCutters = entries.some((n) => n?.type === 'item' && n.source?.manifest.cutters?.length)
  const rocks = entries.filter(
    (n): n is Extract<AnyNode, { type: 'rock' }> => n?.type === 'rock' && n.visible !== false,
  )
  const cutPlate = (slab: SlabNode) => {
    if (hasCutters) return withHostedCutterHoles(slab, nodes)
    const holes = rocks.flatMap((rock) => rockHolesIn(slab, rock, nodes))
    return holes.length ? { ...slab, holes: [...slab.holes, ...holes] } : slab
  }

  for (const entry of entries) {
    if (!entry) continue
    if (entry.type === 'level') {
      const level = entry as LevelNode
      const protoId =
        typeof level.instanceOf === 'string' ? level.instanceOf : level.instanceOf?.prototypeLevelId
      if (protoId) {
        linkedPrototypeLevelIds.add(protoId)
      }
      const buildingId = findBuildingAncestorId(level.id, nodes)
      buildingByLevelId.set(level.id, buildingId)
      if (isNodeTreeVisible(level, nodes)) {
        const scopeKey = buildingId ? `b:${buildingId}` : `p:${level.parentId ?? ''}`
        let list = siblingsByScope.get(scopeKey)
        if (!list) {
          list = []
          siblingsByScope.set(scopeKey, list)
        }
        list.push(level)
      }
      continue
    }
    if (entry.type === 'roof') {
      if (isNodeTreeVisible(entry, nodes)) {
        roofNodes.push(entry)
      }
      continue
    }
    if ((entry.type as string) === 'procedural:roof-plane') {
      const rawPoly = (entry as { polygon?: unknown }).polygon
      const hasPoly = Array.isArray(rawPoly) && rawPoly.length >= 3
      if (hasPoly && entry.parentId && nodes[entry.parentId]?.type === 'roof') {
        roofIdsWithPolygonChildren.add(entry.parentId)
      }
      if (!isNodeTreeVisible(entry, nodes)) continue
      const buildingId = findBuildingAncestorId(entry.id, nodes)
      const lvlId = findLevelAncestorId(entry.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
      if (!buildingId && !lvlId) continue
      const lvl = lvlId ? (nodes[lvlId] as LevelNode | undefined) : undefined
      const scopeKey = buildingId ? `b:${buildingId}` : `p:${lvl?.parentId ?? ''}`
      const levelNumber = lvl?.type === 'level' ? lvl.level : Number.POSITIVE_INFINITY
      if (hasPoly) {
        const rawHoles = (entry as { holes?: unknown }).holes
        const holes = Array.isArray(rawHoles) ? (rawHoles as readonly [number, number][][]) : []
        const transformed = transformPolygonXZ(
          rawPoly as readonly [number, number][],
          holes,
          entry,
          nodes,
        )
        pushPolygonWithHoles(roofPolygonsByScope, scopeKey, transformed.outer, transformed.holes)
        pushRoofSource(roofSourcesByScope, scopeKey, {
          levelId: lvlId ?? null,
          levelNumber,
          polygons: [transformed],
          unbounded: false,
        })
      } else {
        unboundedRoofScopes.add(scopeKey)
        pushRoofSource(roofSourcesByScope, scopeKey, {
          levelId: lvlId ?? null,
          levelNumber,
          polygons: [],
          unbounded: true,
        })
      }
      continue
    }
    if (!entry.parentId || !isNodeTreeVisible(entry, nodes)) continue
    if (entry.type === 'ceiling') {
      const ceiling = entry as CeilingNode
      if (!Array.isArray(ceiling.polygon) || ceiling.polygon.length < 3) continue
      const lvlId = findLevelAncestorId(entry.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
      if (!lvlId) continue
      if (
        ceiling.parentId === lvlId &&
        !ceiling.children?.length &&
        !ceiling.surfaceScript &&
        !ceiling.openingIds?.length
      ) {
        const list = floorPlates.get(lvlId) ?? []
        list.push(ceiling)
        floorPlates.set(lvlId, list)
      }
      const holes = ceiling.holes ?? []
      pushPolygonWithHoles(enclosures, lvlId, ceiling.polygon, holes)
      pushPolygonWithHoles(ceilingEnclosures, lvlId, ceiling.polygon, holes)
      expandBoundsXZ(enclosureBounds, lvlId, ceiling.polygon)
    } else if (entry.type === 'slab') {
      const slab = entry as SlabNode
      if (!Array.isArray(slab.polygon) || slab.polygon.length < 3) continue
      const lvlId = findLevelAncestorId(entry.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
      if (!lvlId) continue
      const holes = slab.holes ?? []
      pushPolygonWithHoles(upperFloorCoverByLevelId, lvlId, slab.polygon, holes)
      pushPolygonWithHoles(upperSlabCoverByLevelId, lvlId, slab.polygon, holes)
      const slabOpacity = (slab.material?.properties as { opacity?: unknown } | undefined)?.opacity
      const isOpaqueSlab =
        slab.materialPreset !== 'glass' &&
        slab.material?.preset !== 'glass' &&
        !slab.material?.properties?.transparent &&
        (typeof slabOpacity !== 'number' || slabOpacity >= 0.99)
      if (isOpaqueSlab) {
        pushPolygonWithHoles(opaqueUpperSlabCoverByLevelId, lvlId, slab.polygon, holes)
      }
      if (
        slab.parentId === lvlId &&
        slab.thickness > 0 &&
        !slab.recessed &&
        slab.support !== 'open' &&
        slab.floorHeight === undefined &&
        !slab.surfaceScript &&
        !isDeckSlab(slab, resolve) &&
        slab.materialPreset !== 'glass' &&
        slab.material?.preset !== 'glass' &&
        !slab.material?.properties?.transparent
      ) {
        // Match the slab builder's underside, including edge trims, hosted
        // cutters and low-sill doorways. A slatted deck is never a blocker.
        let context = slabContexts.get(lvlId)
        if (!context) {
          context = plateLevelContext(nodes[lvlId] ?? null, resolve)
          slabContexts.set(lvlId, context)
        }
        const solid = liftedManualSlab(nodes, cutPlate(slab))
        const polygon = getRenderableSlabPolygon(solid, {
          walls: context.walls,
          siblingSlabs: context.slabs,
        })
        const cuts = plateDoorwayCuts(solid, context)
        const list = floorPlates.get(lvlId) ?? []
        list.push({
          ...solid,
          polygon,
          holes: cuts.length
            ? [...(solid.holes ?? []), ...cuts.map((cut) => cut.outer)]
            : solid.holes,
        })
        floorPlates.set(lvlId, list)
      }
      if (holes.length > 0) {
        let holeList = slabHolesByLevelId.get(lvlId)
        if (!holeList) {
          holeList = []
          slabHolesByLevelId.set(lvlId, holeList)
        }
        for (let i = 0; i < holes.length; i++) {
          const hole = holes[i]
          if (Array.isArray(hole) && hole.length >= 3) {
            holeList.push(hole)
          }
        }
      }
    } else if (entry.type === 'zone') {
      const zone = entry as ZoneNode
      if (!Array.isArray(zone.polygon) || zone.polygon.length < 3) continue
      const lvlId = findLevelAncestorId(entry.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
      if (!lvlId) continue
      pushIdToMap(zones, lvlId, zone.id)
      const holes = zone.holes ?? []
      if (isOpenOrOutdoorZone(zone)) {
        pushPolygonWithHoles(openZones, lvlId, zone.polygon, holes)
      } else {
        pushPolygonWithHoles(enclosures, lvlId, zone.polygon, holes)
        expandBoundsXZ(enclosureBounds, lvlId, zone.polygon)
        if (zone.hasFloor !== false && zone.floor?.support !== 'open') {
          pushPolygonWithHoles(upperFloorCoverByLevelId, lvlId, zone.polygon, holes)
        }
      }
    } else if (entry.type === 'wall') {
      const wall = entry as WallNode
      const isInteriorWall = wall.frontSide === 'interior' && wall.backSide === 'interior'
      if (!isInteriorWall) {
        const lvlId = findLevelAncestorId(
          entry.id as AnyNodeId,
          nodes as Record<AnyNodeId, AnyNode>,
        )
        if (lvlId) {
          pushIdToMap(exteriorWallIdsByLevel, lvlId, entry.id)
          if (
            wall.wallType === 'curtain' ||
            wall.wallType === 'railing' ||
            (wall.height !== undefined && wall.height < (heights.get(lvlId) ?? Infinity))
          ) {
            openDoorOrUnglazedLevels.add(lvlId)
          }
        }
      }
    } else if (entry.type === 'door' || entry.type === 'window') {
      const lvlId = findLevelAncestorId(entry.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
      if (!lvlId) continue
      levelsWithPortals.add(lvlId)
      const parent = nodes[entry.parentId]
      const isInteriorWall =
        parent?.type === 'wall' &&
        (parent as WallNode).frontSide === 'interior' &&
        (parent as WallNode).backSide === 'interior'
      if (!isInteriorWall) {
        if (entry.type === 'door') {
          const door = entry as DoorNode
          const openAmount = isOperationDoorType(door.doorType)
            ? (door.operationState ?? 0)
            : (door.swingAngle ?? 0)
          const hasEmptySegment =
            Array.isArray(door.segments) &&
            door.segments.some((s) => s?.type === 'empty' || s?.type === 'glass')
          if (door.openingKind === 'opening' || Math.abs(openAmount) > 0 || hasEmptySegment) {
            openDoorOrUnglazedLevels.add(lvlId)
          }
        } else {
          // Even a closed pane transmits 3–5% at the distant daylight target.
          openDoorOrUnglazedLevels.add(lvlId)
        }
        pushIdToMap(exteriorOpeningIdsByLevel, lvlId, entry.id)
      }
    }
  }

  for (let i = 0; i < roofNodes.length; i++) {
    const roof = roofNodes[i]!
    const buildingId = findBuildingAncestorId(roof.id, nodes)
    const lvlId = findLevelAncestorId(roof.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
    if (!buildingId && !lvlId) continue
    const lvl = lvlId ? (nodes[lvlId] as LevelNode | undefined) : undefined
    const scopeKey = buildingId ? `b:${buildingId}` : `p:${lvl?.parentId ?? ''}`
    const levelNumber = lvl?.type === 'level' ? lvl.level : Number.POSITIVE_INFINITY

    const rawPoly = (roof as { polygon?: unknown }).polygon
    if (Array.isArray(rawPoly) && rawPoly.length >= 3) {
      const rawHoles = (roof as { holes?: unknown }).holes
      const holes = Array.isArray(rawHoles) ? (rawHoles as readonly [number, number][][]) : []
      const transformed = transformPolygonXZ(
        rawPoly as readonly [number, number][],
        holes,
        roof,
        nodes,
      )
      pushPolygonWithHoles(roofPolygonsByScope, scopeKey, transformed.outer, transformed.holes)
      pushRoofSource(roofSourcesByScope, scopeKey, {
        levelId: lvlId ?? null,
        levelNumber,
        polygons: [transformed],
        unbounded: false,
      })
      continue
    }

    const children = (roof as { children?: unknown }).children
    const hasPolygonChildInList =
      Array.isArray(children) &&
      children.some((childId) => {
        if (typeof childId !== 'string') return false
        const child = nodes[childId]
        if (!child || (child.type as string) !== 'procedural:roof-plane') return false
        const poly = (child as { polygon?: unknown }).polygon
        return Array.isArray(poly) && poly.length >= 3
      })
    if (roofIdsWithPolygonChildren.has(roof.id) || hasPolygonChildInList) {
      continue
    }

    unboundedRoofScopes.add(scopeKey)
    pushRoofSource(roofSourcesByScope, scopeKey, {
      levelId: lvlId ?? null,
      levelNumber,
      polygons: [],
      unbounded: true,
    })
  }

  for (const list of siblingsByScope.values()) {
    list.sort((a, b) => a.level - b.level)
  }

  const meta: LevelCullMetadata = {
    envelopes: new Map(),
    rooms: new WeakMap(),
    indoor: new WeakMap(),
    zones,
    heights,
    enclosures,
    ceilingEnclosures,
    upperFloorCoverByLevelId,
    upperSlabCoverByLevelId,
    opaqueUpperSlabCoverByLevelId,
    floorPlates,
    slabHolesByLevelId,
    openZones,
    enclosureBounds,
    linkedPrototypeLevelIds,
    buildingByLevelId,
    siblingsByScope,
    roofPolygonsByScope,
    unboundedRoofScopes,
    roofSourcesByScope,
    levelsWithPortals,
    openDoorOrUnglazedLevels,
    exteriorOpeningIdsByLevel,
    exteriorWallIdsByLevel,
  }
  levelMetadataCache.set(nodes, meta)
  return meta
}
