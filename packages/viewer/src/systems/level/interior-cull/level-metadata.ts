import {
  type AnyNode,
  type AnyNodeId,
  createHostedCutterHoleLookup,
  type EnclosureContribution,
  enclosesOf,
  enclosureOf,
  findLevelAncestorId,
  getLevelElevations,
  getRenderableSlabPolygon,
  type LevelNode,
  liftedManualSlab,
  type MultiPolygon,
  perRegistry,
  plateDoorwayCuts,
  plateLevelContext,
  roofFaceOf,
} from '@pascal-app/core'
import type * as THREE from 'three'
import {
  expandBoundsXZ,
  type LevelBoundsXZ,
  pushPolygonWithHoles,
  transformPolygonXZ,
} from './level-plan-shapes'
import type { FloorPlate } from './plate-coverage'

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

/**
 * A room as its definition gives it, one object for as long as the metadata it is in. No reader goes
 * back to its node: what a kind calls its outline, and whether it stores one, is its own affair.
 */
export type LevelRoom = Omit<RoomContribution, 'polygon' | 'holes'> & {
  id: string
  name: string
  polygon: [number, number][]
  holes: [number, number][][]
}
type RoomContribution = Required<Extract<EnclosureContribution, { part: 'room' }>>

type RoomSample = {
  levelId: string
  x: number
  z: number
  inset: number
  room: LevelRoom | false
}

export type LevelCullMetadata = {
  envelopes: Map<string, Envelope>
  // A layer change can invalidate live geometry without changing a single
  // authored ring. Keep the polygon queries with the immutable floor plan.
  decorRooms: WeakMap<AnyNode, RoomSample[]>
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
  rooms: Map<string, LevelRoom[]>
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

// A kind can be registered after the nodes that use it were read: they are read again.
const levelMetadataCache = perRegistry(
  () => new WeakMap<Readonly<Record<string, AnyNode>>, LevelCullMetadata>(),
)

/** Reads the document again: something it holds was edited in place. */
export function forgetLevelCullMetadata(nodes: Readonly<Record<string, AnyNode>>) {
  levelMetadataCache().delete(nodes)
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
  const cached = levelMetadataCache().get(nodes)
  if (cached) return cached
  const built = buildLevelCullData(nodes)
  levelMetadataCache().set(nodes, built)
  return built
}

function buildLevelCullData(nodes: Readonly<Record<string, AnyNode>>): LevelCullMetadata {
  const rooms = new Map<string, LevelRoom[]>()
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
  const unboundedRoofs: AnyNode[] = []
  const roofIdsWithPolygonFaces = new Set<string>()

  const pushPlate = (levelId: string, plate: FloorPlate) => {
    const list = floorPlates.get(levelId)
    if (list) list.push(plate)
    else floorPlates.set(levelId, [plate])
  }
  /** What `node` roofs of its building: `polygon`, in the plan of `frame`, or all of it. */
  const addRoof = (
    node: AnyNode,
    polygon: readonly (readonly [number, number])[] | null,
    holes: readonly (readonly [number, number][])[],
    frame: AnyNode | undefined,
  ) => {
    const buildingId = findBuildingAncestorId(node.id, nodes)
    const levelId = findLevelAncestorId(node.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
    if (!buildingId && !levelId) return
    const level = levelId ? nodes[levelId] : undefined
    const scopeKey = buildingId ? `b:${buildingId}` : `p:${level?.parentId ?? ''}`
    const polygons = polygon
      ? [transformPolygonXZ(polygon as readonly [number, number][], holes, frame, nodes)]
      : []
    for (const { outer, holes } of polygons)
      pushPolygonWithHoles(roofPolygonsByScope, scopeKey, outer, holes)
    if (!polygon) unboundedRoofScopes.add(scopeKey)
    pushRoofSource(roofSourcesByScope, scopeKey, {
      levelId: levelId ?? null,
      levelNumber: level?.type === 'level' ? level.level : Number.POSITIVE_INFINITY,
      polygons,
      unbounded: !polygon,
    })
  }

  // Asked of every plate: the lookup finds what cuts the slabs of a level once, by capability.
  const cutters = createHostedCutterHoleLookup(nodes)

  for (const entry of Object.values(nodes)) {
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
    const face = roofFaceOf(entry)
    if (face) {
      const outline = face.outline(entry)
      const bounded = Array.isArray(outline) && outline.length >= 3
      if (bounded && entry.parentId) roofIdsWithPolygonFaces.add(entry.parentId)
      // Its outline is already in the plan of the roof that holds it.
      const roof = nodes[entry.parentId ?? '']
      if (isNodeTreeVisible(entry, nodes)) addRoof(entry, bounded ? outline : null, [], roof)
      continue
    }
    const encloses = enclosesOf(entry.type)
    if (!encloses || !isNodeTreeVisible(entry, nodes)) continue
    const shell = encloses(entry, nodes)
    if (!shell) continue
    if (shell.part === 'roof') {
      // Without an outline of its own it may still have faces, met further on.
      if (shell.polygon) addRoof(entry, shell.polygon, shell.holes, entry)
      else unboundedRoofs.push(entry)
      continue
    }
    const lvlId = findLevelAncestorId(entry.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
    if (!lvlId || !entry.parentId) continue
    const inLevelFrame = entry.parentId === lvlId
    switch (shell.part) {
      case 'ceiling': {
        const { polygon, holes, plate } = shell
        if (plate && inLevelFrame) pushPlate(lvlId, plate)
        pushPolygonWithHoles(enclosures, lvlId, polygon, holes)
        pushPolygonWithHoles(ceilingEnclosures, lvlId, polygon, holes)
        expandBoundsXZ(enclosureBounds, lvlId, polygon)
        break
      }
      case 'floor': {
        const { polygon, holes, opaque, plate } = shell
        pushPolygonWithHoles(upperFloorCoverByLevelId, lvlId, polygon, holes)
        pushPolygonWithHoles(upperSlabCoverByLevelId, lvlId, polygon, holes)
        if (opaque) pushPolygonWithHoles(opaqueUpperSlabCoverByLevelId, lvlId, polygon, holes)
        if (plate && inLevelFrame) {
          // Match the slab builder's underside, including edge trims, hosted
          // cutters and low-sill doorways.
          let context = slabContexts.get(lvlId)
          if (!context) {
            context = plateLevelContext(nodes[lvlId] ?? null, resolve)
            slabContexts.set(lvlId, context)
          }
          const solid = liftedManualSlab(nodes, cutters.withHostedCutterHoles(plate))
          const cuts = plateDoorwayCuts(solid, context)
          pushPlate(lvlId, {
            ...solid,
            polygon: getRenderableSlabPolygon(solid, {
              walls: context.walls,
              siblingSlabs: context.slabs,
            }),
            holes: cuts.length
              ? [...(solid.holes ?? []), ...cuts.map((cut) => cut.outer)]
              : solid.holes,
          })
        }
        for (const hole of holes) {
          if (!Array.isArray(hole) || hole.length < 3) continue
          const list = slabHolesByLevelId.get(lvlId)
          if (list) list.push(hole)
          else slabHolesByLevelId.set(lvlId, [hole])
        }
        break
      }
      case 'room': {
        const { polygon, holes, open, floored } = shell
        const room: LevelRoom = {
          part: 'room',
          open,
          floored,
          // Every reader leaves them as they are, whatever the geometry helpers declare.
          polygon: polygon as LevelRoom['polygon'],
          holes: holes as LevelRoom['holes'],
          id: entry.id,
          name: entry.name ?? '',
          enclosed: !open && !!shell.enclosed,
          outdoors: !!shell.outdoors,
          openPlan: !!shell.openPlan,
          overVoid: !!shell.overVoid,
          ceiled: !!shell.ceiled,
          walls: shell.walls ?? [],
          fromWalls: !!shell.fromWalls,
          parted: !!shell.parted,
        }
        const list = rooms.get(lvlId)
        if (list) list.push(room)
        else rooms.set(lvlId, [room])
        if (open) {
          pushPolygonWithHoles(openZones, lvlId, polygon, holes)
          break
        }
        pushPolygonWithHoles(enclosures, lvlId, polygon, holes)
        expandBoundsXZ(enclosureBounds, lvlId, polygon)
        if (floored) pushPolygonWithHoles(upperFloorCoverByLevelId, lvlId, polygon, holes)
        break
      }
      case 'boundary': {
        if (!shell.exterior) break
        pushIdToMap(exteriorWallIdsByLevel, lvlId, entry.id)
        const top = heights.get(lvlId) ?? Infinity
        if (shell.open || (shell.height !== undefined && shell.height < top))
          openDoorOrUnglazedLevels.add(lvlId)
        break
      }
      case 'opening': {
        levelsWithPortals.add(lvlId)
        const host = nodes[entry.parentId]
        const side = host && enclosureOf(host, nodes)
        if (side?.part === 'boundary' && !side.exterior) break
        if (shell.open) openDoorOrUnglazedLevels.add(lvlId)
        pushIdToMap(exteriorOpeningIdsByLevel, lvlId, entry.id)
      }
    }
  }

  for (const roof of unboundedRoofs) {
    const { children } = roof as { children?: unknown }
    const hasFace =
      roofIdsWithPolygonFaces.has(roof.id) ||
      (Array.isArray(children) &&
        children.some((id) => {
          const outline = roofFaceOf(nodes[id])?.outline(nodes[id]!)
          return Array.isArray(outline) && outline.length >= 3
        }))
    if (!hasFace) addRoof(roof, null, [], roof)
  }

  for (const list of siblingsByScope.values()) {
    list.sort((a, b) => a.level - b.level)
  }

  return {
    envelopes: new Map(),
    decorRooms: new WeakMap(),
    indoor: new WeakMap(),
    rooms,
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
}
