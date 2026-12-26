import type { DocumentCommit } from '../document/types'
import { levelBoundaries, verticalLevelIndexes } from '../intent/graph'
import { roomBoundaryKinds, roomBoundaryMode } from '../registry/room-boundaries'
import { isDerivedSurface } from '../registry/surface-host'
import { queryNodes } from '../runtime/node-queries'
import { changedNodeKeys } from '../runtime/record-edits'
import {
  type AnyNode,
  type AnyNodeId,
  type FloorOpeningNode,
  type SlabNode,
  type WallNode,
  ZoneNode,
  type ZoneNode as ZoneNodeType,
} from '../schema'
import {
  isNativeDoor,
  isNativeSlab,
  isNativeStair,
  isNativeWindow,
} from '../schema/element-base-kinds'
import {
  findLevelAboveId,
  getLevelBelow,
  getLevelElevations,
  wallReachesStorey,
} from '../services/storey'
import { isSettlingDocument } from '../store/document-settling'
import {
  activeSceneCommitNodeIds,
  deferSceneCommits,
  getSceneHistoryPauseDepth,
  isRestoringSceneHistory,
  notifySceneCommit,
  pauseSceneHistory,
  resumeSceneHistory,
  subscribeSceneCommits,
} from '../store/history-control'
import {
  currentSceneEnvironment,
  type SceneEnvironment,
  sceneEnvironmentOf,
} from '../store/scene-environment'
import { getClampedWallCurveOffset } from '../systems/wall/wall-curve'
import { buildSpace, type Space } from './detected-spaces'
import { changedLevelConstructionDisplacements } from './floor-foundation-stack'
import { createFloorOpeningIndex, floorOpeningTargets, roomOpenings } from './floor-opening-intent'
import type { FloorPlatePreviewCache } from './floor-plates'
import { seedFloorRoomFaces } from './floor-room-faces'
import { geometrySignature, nodeGeometryChanged, sameGeometryValue } from './node-geometry-change'
import { porchPartOf, porchPartSignature } from './porch-framing-sync'
import { railingFencedRoomIds, railingWallIds } from './railing-rooms'
import {
  type ExtractedRoom,
  extractRooms,
  pointToTuple,
  sampleWallPointsForRoomDetection,
  WALL_JUNCTION_TOLERANCE,
} from './room-graph'
import { type BoundaryNode, distanceToSegment, RoomTopologyIndex } from './room-topology-index'
import { changedRoomFloors, roomVolumes } from './room-volume'
import { applyStructureReconciliation } from './structure-commit'
import { classifyWallSides, type LevelStructureMetrics } from './structure-kernel'
import type { StructureIdFactory } from './structure-reconcile'
import { isLevelAtSiteDatum, levelBaseElevationAt } from './terrain-support-query'

export function wallClosesRoom(walls: WallNode[], wall: WallNode): boolean {
  return extractRooms(walls).some((room) => room.spans.some((span) => span.boundaryId === wall.id))
}

const DEFAULT_AUTO_SLAB_ELEVATION = 0.05

export type { Space } from './detected-spaces'
export { type ExtractedRoom, extractRooms, type SpaceBoundaryFace } from './room-graph'

export type SpaceTopologyReconcileEvent = {
  levelId: string
  strategy: 'indexed' | 'fallback'
  examinedWallIds: string[]
  affectedBeforeRoomCount: number
  affectedCurrentRoomCount: number
}

export type SpaceDetectionSyncOptions = {
  mintId?: StructureIdFactory
  onTopologyReconcile?: (event: SpaceTopologyReconcileEvent) => void
  onStructureReconcile?: (metrics: LevelStructureMetrics) => void
}

type WallSideUpdate = {
  wallId: string
  frontSide: 'interior' | 'exterior' | 'unknown'
  backSide: 'interior' | 'exterior' | 'unknown'
}

function wallGeometrySignature(wall: WallNode, nodes: Record<string, any>, levelId: string) {
  return [
    wall.id,
    wall.start[0].toFixed(4),
    wall.start[1].toFixed(4),
    wall.end[0].toFixed(4),
    wall.end[1].toFixed(4),
    (wall.thickness ?? 0.2).toFixed(4),
    wall.justification,
    JSON.stringify(
      (wall.children ?? [])
        .map((id) => nodes[id])
        .filter((node) => isNativeDoor(node) || isNativeWindow(node))
        .map((node) => [node.id, node.position, node.width, node.height, node.verticalAnchor]),
    ),
    // Plane-bound (no stored height) is a distinct state, not a default
    // value: it resolves to the storey plane, so it must not alias an
    // explicit height of the same magnitude in the trigger signature.
    // A legacy height that is not a number still signs, rather than throwing.
    wall.height == null
      ? 'plane'
      : typeof wall.height === 'number'
        ? wall.height.toFixed(4)
        : String(wall.height),
    (wall.endHeightOffset ?? 0).toFixed(4),
    wall.topProfile ? JSON.stringify(wall.topProfile) : '',
    wall.supportSlabId ?? 'elected',
    (wall.supportOffset ?? 0).toFixed(4),
    getClampedWallCurveOffset(wall).toFixed(4),
    // The ground under this wall, sampled at the SAME point
    // `boundaryWallBase` samples it. Sculpting changes only `site.terrain`,
    // so without a terrain term here every signature stays byte-identical
    // and the sync early-exits — a room's floor and ceiling could never
    // follow ground that moved beneath its walls.
    //
    // The sample, not the field, and not the resolved base: hashing the
    // heightfield would re-trigger every level for a stroke on the far side
    // of the lot, and resolving the full slab election would fold slab
    // POLYGONS into the signature, which is exactly the delete/recreate
    // feedback the comment below is about. Sampling where the placement
    // samples means the two cannot disagree in either direction — no missed
    // re-run, no spurious one.
    //
    // Granularity is per stroke, not per dab: live dabs publish to
    // `useLiveTerrain` and never touch the scene store, so this runs once on
    // release — inside the stroke's own `runAsSingleSceneHistoryStep`, which
    // is what puts the moved floor and the terrain that moved it in the same
    // undo step. Mid-drag the ground-hosted walls follow the brush while the
    // floor waits for release; re-deriving per dab would mean a scene write
    // per dab and a floor that jitters under the cursor.
    levelBaseElevationAt(nodes, levelId, wall.start[0], wall.start[1]).toFixed(4),
  ].join('|')
}

function levelWallSnapshot(walls: WallNode[], nodes: Record<string, any>, levelId: string) {
  return walls
    .map((wall) => wallGeometrySignature(wall, nodes, levelId))
    .sort()
    .join('||')
}

function zoneGeometrySignature(zone: ZoneNodeType) {
  return geometrySignature([
    zone.id,
    zone.hasCeiling,
    zone.hasFloor,
    zone.floor,
    zone.top,
    zone.seed,
    // A porch's type and framing settings rebuild its posts and beam.
    zone.roomType,
    zone.porchFraming,
    // A drawn zone's outline is intent (it may be adopted); a room's outline is
    // derived, and an edit to it must be re-derived here as the hosted path does.
    // The kernel's own write is not a change: the baseline is taken after it.
    [zone.polygon, zone.holes],
  ])
}

// Derived slab and ceiling footprints and boundary ids stay out of the trigger
// signature: hashing generated footprints caused delete/recreate feedback. Zone
// intent and outlines, separators, wall geometry and slab construction invalidate
// the kernel.
function levelStructureSnapshots(nodes: Record<string, any>) {
  const arrivalsByLevel = new Map<string, string[]>()
  const ceilingIdsByLevel = new Map<string, string[]>()
  const separatorsByLevel = new Map<string, string[]>()
  const wallsByLevel = new Map<string, WallNode[]>()
  const zonesByLevel = new Map<string, ZoneNodeType[]>()
  const slabElevationsByLevel = new Map<string, string[]>()
  const coveringUndersidesByLevel = new Map<string, string[]>()
  const porchPartsByLevel = new Map<string, string[]>()
  const floorOpenings: Extract<AnyNode, { type: 'floor-opening' }>[] = []

  for (const node of Object.values(nodes)) {
    if (!(node && typeof node === 'object' && 'parentId' in node && node.parentId)) continue
    const levelId = (node as any).parentId as string
    // A porch's own post or beam moved, resized or deleted by hand hands its framing over.
    const porchPart = porchPartSignature(node)
    if (porchPart) {
      const parts = porchPartsByLevel.get(levelId) ?? []
      parts.push(porchPart)
      porchPartsByLevel.set(levelId, parts)
    }
    if (isNativeStair(node) && node.deckSlabId && nodes[node.deckSlabId]?.support === 'open') {
      const target = nodes[node.deckSlabId].parentId
      const arrivals = arrivalsByLevel.get(target) ?? []
      arrivals.push(
        geometrySignature([
          node.id,
          node.position,
          node.rotation,
          node.visible,
          node.stairType,
          node.width,
          node.innerRadius,
          node.sweepAngle,
          node.topLandingMode,
          node.topLandingDepth,
          node.children.map((id: string) => nodes[id]),
        ]),
      )
      arrivalsByLevel.set(target, arrivals)
    }
    const boundaryMode = roomBoundaryMode(node as AnyNode)
    if (boundaryMode === 'body') {
      const walls = wallsByLevel.get(levelId) ?? []
      walls.push(node)
      wallsByLevel.set(levelId, walls)
    } else if (node.type === 'ceiling') {
      const ids = ceilingIdsByLevel.get(levelId) ?? []
      ids.push(node.id)
      ceilingIdsByLevel.set(levelId, ids)
    } else if (boundaryMode === 'line') {
      const values = separatorsByLevel.get(levelId) ?? []
      values.push(JSON.stringify([node.id, (node as any).start, (node as any).end]))
      separatorsByLevel.set(levelId, values)
    } else if ((node as AnyNode).type === 'zone') {
      const zones = zonesByLevel.get(levelId) ?? []
      zones.push(ZoneNode.parse(node))
      zonesByLevel.set(levelId, zones)
    } else if (node.type === 'floor-opening') {
      floorOpenings.push(node)
    } else if (isNativeSlab(node)) {
      const elevations = slabElevationsByLevel.get(levelId) ?? []
      elevations.push(
        geometrySignature([
          node.id,
          node.elevation ?? DEFAULT_AUTO_SLAB_ELEVATION,
          node.thickness,
          node.recessed,
          node.fillToTerrain,
          node.floorHeight,
          node.foundation?.type ?? 'none',
          node.boundary,
          node.autoFromWalls,
          node.boundary === 'auto'
            ? node.holes?.filter(
                (_: unknown, i: number) => node.holeMetadata?.[i]?.source !== 'room',
              )
            : [node.polygon, node.holes],
        ]),
      )
      slabElevationsByLevel.set(levelId, elevations)
      if ((node as any).recessed !== true) {
        const undersides = coveringUndersidesByLevel.get(levelId) ?? []
        const elevation = ((node as any).elevation as number | undefined) ?? 0.05
        const thickness = ((node as any).thickness as number | undefined) ?? 0.05
        undersides.push(`${(node as any).id}:${(elevation - thickness).toFixed(4)}`)
        coveringUndersidesByLevel.set(levelId, undersides)
      }
    }
  }

  const openingsByLevel = new Map<string, string[]>()
  if (floorOpenings.length) {
    const index = createFloorOpeningIndex(nodes)
    for (const opening of floorOpenings) {
      const signature = JSON.stringify([
        opening.id,
        opening.parentId,
        opening.polygon,
        opening.hostZoneId,
        opening.drawnOn,
        opening.cutsPrimary,
        opening.cutsAdjacent,
        opening.source,
        opening.ownerId,
        opening.legacyPlateCuts,
      ])
      for (const target of floorOpeningTargets(nodes, opening, index)) {
        const signatures = openingsByLevel.get(target.levelId) ?? []
        signatures.push(signature)
        openingsByLevel.set(target.levelId, signatures)
      }
    }
  }

  const levelElevations = getLevelElevations(nodes as Record<AnyNodeId, any>)
  const vertical = verticalLevelIndexes(nodes)
  for (const [levelId, ids] of vertical.boundingLevels) {
    const walls = wallsByLevel.get(levelId) ?? []
    for (const id of ids) if (roomBoundaryMode(nodes[id]) === 'body') walls.push(nodes[id])
    wallsByLevel.set(levelId, walls)
  }
  for (const opening of roomOpenings(nodes)) {
    const levelId = opening.parentId!
    const signatures = openingsByLevel.get(levelId) ?? []
    signatures.push(JSON.stringify([opening.id, opening.polygon]))
    openingsByLevel.set(levelId, signatures)
  }
  const snapshots = new Map<string, string>()
  const levelIds = new Set([
    ...arrivalsByLevel.keys(),
    ...ceilingIdsByLevel.keys(),
    ...wallsByLevel.keys(),
    ...zonesByLevel.keys(),
    ...separatorsByLevel.keys(),
    ...openingsByLevel.keys(),
    ...porchPartsByLevel.keys(),
  ])
  for (const levelId of levelIds) {
    const walls = wallsByLevel.get(levelId) ?? []
    const zones = zonesByLevel.get(levelId) ?? []
    const level = nodes[levelId]
    const storeyKey = level?.type === 'level' ? JSON.stringify(level.height) : ''
    const slabKey = (slabElevationsByLevel.get(levelId) ?? []).sort().join(';')
    const aboveId = findLevelAboveId(levelId, levelElevations)
    const aboveSlabKey = aboveId
      ? (coveringUndersidesByLevel.get(aboveId) ?? []).sort().join(';')
      : ''
    snapshots.set(
      levelId,
      `${(arrivalsByLevel.get(levelId) ?? []).sort().join('|')}#${(separatorsByLevel.get(levelId) ?? []).sort().join('|')}#${storeyKey}#${levelWallSnapshot(walls, nodes, levelId)}##${zones.map(zoneGeometrySignature).sort().join('||')}##${slabKey}##${aboveSlabKey}##${(ceilingIdsByLevel.get(levelId) ?? []).sort().join('|')}##${(openingsByLevel.get(levelId) ?? []).sort().join('|')}##${(porchPartsByLevel.get(levelId) ?? []).sort().join('|')}`,
    )
  }

  return snapshots
}

function detectedRoomsByLevel(nodes: Record<string, any>) {
  const wallsByLevel = new Map<string, BoundaryNode[]>()
  for (const node of queryNodes(nodes, { type: roomBoundaryKinds('body') }).filter(
    (n): n is BoundaryNode => roomBoundaryMode(n) === 'body',
  )) {
    if (!node.parentId) continue
    const walls = wallsByLevel.get(node.parentId) ?? []
    walls.push(node)
    wallsByLevel.set(node.parentId, walls)
  }
  const vertical = verticalLevelIndexes(nodes)
  for (const [levelId, ids] of vertical.boundingLevels) {
    const walls = wallsByLevel.get(levelId) ?? []
    for (const id of ids) if (roomBoundaryMode(nodes[id]) === 'body') walls.push(nodes[id])
    wallsByLevel.set(levelId, walls)
  }
  return new Map(
    [...wallsByLevel].map(([levelId, walls]) => [levelId, extractRooms(walls)] as const),
  )
}

type SceneNodes = Record<string, any>

function levelChildren(nodes: SceneNodes, levelId: string) {
  return levelBoundaries(nodes, levelId)
}

function changedWallIdsByLevel(
  before: SceneNodes,
  current: SceneNodes,
  candidateIds?: ReadonlySet<AnyNodeId>,
) {
  const changes = new Map<string, Set<string>>()
  const beforeVertical = verticalLevelIndexes(before)
  const afterVertical = verticalLevelIndexes(current)
  const wallIds = new Set<string>(candidateIds)
  if (!candidateIds) {
    for (const source of [before, current])
      for (const node of queryNodes(source, { type: roomBoundaryKinds('body') }))
        wallIds.add(node.id)
  }

  if (
    [...(candidateIds ?? [])].some((id) =>
      [before[id], current[id]].some(
        (n) => n && ['level', 'building', 'slab', 'site'].includes(n.type),
      ),
    )
  ) {
    for (const id of beforeVertical.members.keys()) wallIds.add(id)
    for (const id of afterVertical.members.keys()) wallIds.add(id)
  }
  const markChanged = (levelId: string | null | undefined, wallId: string) => {
    if (!levelId) return
    const ids = changes.get(levelId) ?? new Set<string>()
    ids.add(wallId)
    changes.set(levelId, ids)
  }

  for (const wallId of wallIds) {
    const previous = roomBoundaryMode(before[wallId]) === 'body' ? before[wallId] : null
    const next = roomBoundaryMode(current[wallId]) === 'body' ? current[wallId] : null
    const beforeLevels = new Set(
      [previous?.parentId, ...(beforeVertical.members.get(wallId)?.bounding ?? [])].filter(
        (id): id is string => !!id,
      ),
    )
    const afterLevels = new Set(
      [next?.parentId, ...(afterVertical.members.get(wallId)?.bounding ?? [])].filter(
        (id): id is string => !!id,
      ),
    )
    // Height/top changes affect room membership, not the wall's plan on levels it still bounds.
    const bound = previous?.top || next?.top
    const planChanged = nodeGeometryChanged(
      next && bound ? { ...next, top: undefined, height: undefined } : (next ?? undefined),
      previous && bound
        ? { ...previous, top: undefined, height: undefined }
        : (previous ?? undefined),
    )
    for (const id of new Set([...beforeLevels, ...afterLevels]))
      if (
        planChanged ||
        beforeLevels.has(id) !== afterLevels.has(id) ||
        (bound &&
          previous &&
          next &&
          wallReachesStorey(previous, id, before) !== wallReachesStorey(next, id, current))
      )
        markChanged(id, wallId)
  }

  return changes
}

function descendantLevelIds(nodes: SceneNodes, rootId: string) {
  const levelIds = new Set<string>()
  const queue = [rootId]
  const visited = new Set<string>()
  while (queue.length > 0) {
    const id = queue.pop()!
    if (visited.has(id)) continue
    visited.add(id)
    const node = nodes[id]
    if (!node) continue
    if (node.type === 'level') levelIds.add(node.id)
    if ('children' in node && Array.isArray(node.children)) queue.push(...node.children)
  }
  return levelIds
}

function fallbackLevelIdsForCandidates(
  before: SceneNodes,
  current: SceneNodes,
  candidateIds: ReadonlySet<AnyNodeId>,
  walls?: Iterable<string>,
) {
  const levelIds = new Set(walls)
  const addLevelAndLower = (
    levelId: string | null | undefined,
    nodes: SceneNodes,
    includeBelow: boolean,
  ) => {
    if (!levelId) return
    levelIds.add(levelId)
    if (includeBelow) {
      const lower = getLevelBelow(levelId, nodes)
      if (lower) levelIds.add(lower.id)
    }
  }
  let checkDisplacements = false
  for (const id of candidateIds) {
    if (!nodeGeometryChanged(current[id], before[id])) continue
    for (const nodes of [before, current]) {
      const node = nodes[id]
      if (!node) continue
      if (node.type === 'level' || node.type === 'building' || node.type === 'site') {
        const old = before[id],
          next = current[id]
        if (
          old &&
          next &&
          old.type === next.type &&
          [
            'height',
            'level',
            'parentId',
            'baseElevation',
            'terrain',
            'elevation',
            'position',
            'rotation',
            'scale',
          ].every((key) => old[key] === next[key])
        )
          continue
        if (
          node.type === 'level' &&
          old?.type === 'level' &&
          next?.type === 'level' &&
          [
            'level',
            'parentId',
            'baseElevation',
            'elevation',
            'position',
            'rotation',
            'scale',
          ].every((key) => old[key] === next[key])
        ) {
          // Only `level.height` changed: the level below does not read this level's height.
          // Only include sibling levels whose floor-to-floor height or site-datum contact shifted
          // (multi-level wall bounding changes are handled via changedWallIdsByLevel).
          levelIds.add(node.id)
          const beforeElev = getLevelElevations(before)
          const afterElev = getLevelElevations(current)
          const floorToFloor = (targetId: string, elevs: ReturnType<typeof getLevelElevations>) => {
            const cur = elevs.get(targetId)
            if (!cur) return null
            const aboveId = findLevelAboveId(targetId, elevs)
            const above = aboveId ? elevs.get(aboveId) : undefined
            return above ? above.baseY - cur.baseY : cur.height
          }
          const buildingId =
            afterElev.get(node.id)?.buildingId ?? beforeElev.get(node.id)?.buildingId
          for (const [otherId, info] of afterElev) {
            if (otherId === node.id || info.buildingId !== buildingId) continue
            const prevInfo = beforeElev.get(otherId)
            if (
              floorToFloor(otherId, beforeElev) !== floorToFloor(otherId, afterElev) ||
              isLevelAtSiteDatum(before, otherId) !== isLevelAtSiteDatum(current, otherId) ||
              (prevInfo?.baseY !== info.baseY && isLevelAtSiteDatum(current, otherId))
            ) {
              levelIds.add(otherId)
            }
          }
          continue
        }
        for (const levelId of descendantLevelIds(nodes, node.id)) levelIds.add(levelId)
        if (node.type === 'level') {
          const lower = getLevelBelow(node.id, nodes)
          if (lower) levelIds.add(lower.id)
        }
      } else if (isNativeStair(node) || node.type === 'stair-segment') {
        const stair = isNativeStair(node) ? node : nodes[node.parentId]
        const deck = nodes[stair?.deckSlabId]
        if (deck?.support === 'open' && deck.parentId) levelIds.add(deck.parentId)
        if (isNativeStair(node))
          for (const opening of queryNodes<FloorOpeningNode>(nodes, { type: 'floor-opening' }))
            if (opening.ownerId === node.id)
              for (const target of floorOpeningTargets(nodes, opening)) levelIds.add(target.levelId)
      } else if (isNativeDoor(node) || isNativeWindow(node)) {
        const wall = node.parentId ? nodes[node.parentId] : undefined
        if (wall?.parentId) levelIds.add(wall.parentId)
        if (wall) {
          for (const levelId of verticalLevelIndexes(nodes).members.get(wall.id)?.bounding ?? []) {
            levelIds.add(levelId)
          }
        }
      } else if (porchPartOf(node)) {
        // A porch's own post or beam edited by hand: the kernel hands its framing over.
        if (porchPartSignature(before[id]) !== porchPartSignature(current[id]) && node.parentId)
          levelIds.add(node.parentId)
      } else if (isNativeSlab(node)) {
        const old = before[id],
          next = current[id]
        const changed =
          !old ||
          !next ||
          // Everything the covering underside below reads, as well as this level's own floor.
          ['thickness', 'floorHeight', 'polygon', 'holes', 'elevation', 'recessed'].some(
            (field) =>
              JSON.stringify((old as unknown as Record<string, unknown>)[field]) !==
              JSON.stringify((next as unknown as Record<string, unknown>)[field]),
          )
        // Paint does not change the floor or the clamp bound of any ceiling. Do not run
        // the kernel over a loaded level merely because one of its slabs was repainted.
        const ownFloorChanged =
          changed ||
          !old ||
          !next ||
          (old.foundation?.type ?? 'none') !== (next.foundation?.type ?? 'none') ||
          [
            'parentId',
            'fillToTerrain',
            'boundary',
            'autoFromWalls',
            'support',
            'plateRole',
            'zoneIds',
            'associatedZoneIds',
            'holeMetadata',
            'referenceFloorElevation',
            'recessedRimElevation',
            'railing',
          ].some((field) => !sameGeometryValue(old[field], next[field]))
        if (ownFloorChanged) addLevelAndLower(node.parentId, nodes, changed)
        if (node.plateRole === 'base' && changed) checkDisplacements = true
      } else if (node.type === 'ceiling') {
        if (!(before[id] && current[id]) && node.parentId) levelIds.add(node.parentId)
      } else if (node.type === 'floor-opening') {
        if (node.parentId) levelIds.add(node.parentId)
        for (const target of floorOpeningTargets(nodes, node)) levelIds.add(target.levelId)
      } else if (roomBoundaryMode(node) === 'line') {
        if (node.parentId) levelIds.add(node.parentId)
      } else if (node.type === 'zone') {
        if (
          before[id] &&
          current[id] &&
          before[id].type === current[id].type &&
          zoneGeometrySignature(before[id]) === zoneGeometrySignature(current[id])
        )
          continue
        if (node.parentId) levelIds.add(node.parentId)
      }
    }
  }
  if (checkDisplacements)
    for (const levelId of changedLevelConstructionDisplacements(before, current))
      levelIds.add(levelId)
  return changedRoomFloors(before, current, levelIds)
}

export function detectSpacesForLevel(levelId: string, boundaries: BoundaryNode[]) {
  const rooms = extractRooms(boundaries)
  const walls = boundaries.filter(
    (boundary): boundary is WallNode => roomBoundaryMode(boundary) === 'body',
  )
  const roomPolygons = rooms.map((room) => room.polygon)
  const spans = rooms.flatMap((room) => room.spans)
  // A room a railing fences off from the outside (a deck's guard) is outside.
  const fenced = railingFencedRoomIds(spans, railingWallIds(walls))
  const wallUpdates: WallSideUpdate[] = walls.map((wall) => ({
    wallId: wall.id,
    ...classifyWallSides(wall, spans, fenced),
  }))

  return {
    rooms,
    roomPolygons,
    spaces: rooms.map((room) => buildSpace(levelId, room)),
    wallUpdates,
  }
}

/**
 * Levels whose structure intent differs between two versions of a scene: what a paused batch's
 * resume (and a detached scene's reconciliation) re-derives.
 */
export function changedStructureLevelIds(before: SceneNodes, after: SceneNodes): string[] {
  if (
    !Object.keys({ ...before, ...after }).some((id) => nodeGeometryChanged(after[id], before[id]))
  )
    return []
  const previous = levelStructureSnapshots(before)
  const current = levelStructureSnapshots(after)
  return [...new Set([...previous.keys(), ...current.keys()])].filter(
    (id) => previous.get(id) !== current.get(id),
  )
}

/**
 * Levels whose structure an edit from `before` to `after` asks to re-derive, chosen as space
 * detection chooses them for a store commit: from the nodes the edit changed (walls by level, and
 * the fallbacks for levels, stairs, openings, slabs, ceilings, zones and separators), without
 * signing every level of the scene.
 */
export function structureLevelsForChange(before: SceneNodes, after: SceneNodes): string[] {
  const candidateIds = new Set<AnyNodeId>()
  for (const id of changedNodeKeys(before, after)) {
    const prev = before[id]
    const next = after[id]
    if (nodeGeometryChanged(next, prev)) candidateIds.add(id as AnyNodeId)
  }
  if (!candidateIds.size) return []
  const walls = changedWallIdsByLevel(before, after, candidateIds)
  const levels = fallbackLevelIdsForCandidates(before, after, candidateIds, walls.keys())
  // Before wall extraction, follow only crossings downstream of a moving boundary.
  if (walls.size) {
    const index = roomVolumes(before)
    for (const room of index.open)
      if (levels.has(room.parentId!))
        for (const id of index.shape(room)?.crossedLevelIds ?? []) levels.add(id)
  }
  return [...levels]
}

function sameWallRoomTopology(before: WallNode, after: WallNode): boolean {
  return (
    before.parentId === after.parentId &&
    before.start[0] === after.start[0] &&
    before.start[1] === after.start[1] &&
    before.end[0] === after.end[0] &&
    before.end[1] === after.end[1] &&
    (before.thickness ?? 0.2) === (after.thickness ?? 0.2) &&
    before.justification === after.justification &&
    getClampedWallCurveOffset(before) === getClampedWallCurveOffset(after) &&
    before.metadata?.roomBoundary === after.metadata?.roomBoundary
  )
}

function syncSceneStructure(
  levelIds: string[],
  sceneStore: any,
  previousNodes: SceneNodes,
  mintId: StructureIdFactory | undefined,
  incremental?: {
    extractedRoomsByLevel?: ReadonlyMap<string, ExtractedRoom[]>
    floorPreviewCacheByLevel?: Map<string, FloorPlatePreviewCache>
    onLevelMetrics?: (metrics: LevelStructureMetrics) => void
  },
) {
  const { createNodes, updateNodes, deleteNodes } = sceneStore.getState()
  const readingStore = sceneStore.document
    ? {
        getState: () => ({
          nodes: sceneStore.document.retainedView().nodes,
          createNodes,
          updateNodes,
          deleteNodes,
        }),
      }
    : sceneStore
  applyStructureReconciliation(readingStore, {
    levelIds,
    previousNodes,
    nodesBeforeEdit: sceneStore.nodesBeforeEdit?.(),
    mintId,
    ...incremental,
  })
}

function publishSpaces(
  levelIds: string[],
  nodes: SceneNodes,
  editorStore: any,
  detected?: ReadonlyMap<string, ExtractedRoom[]>,
) {
  const existingSpaces = editorStore.getState().spaces as Record<string, Space>
  const nextSpaces = Object.fromEntries(
    Object.entries(existingSpaces).filter(([, space]) => !levelIds.includes(space.levelId)),
  )
  for (const levelId of levelIds) {
    const rooms =
      detected?.get(levelId) ??
      extractRooms(
        levelChildren(nodes, levelId).filter(
          (node: AnyNode): node is WallNode => roomBoundaryMode(node) === 'body',
        ),
      )
    for (const room of rooms) {
      const space = buildSpace(levelId, room)
      nextSpaces[space.id] = space
    }
  }
  editorStore.getState().setSpaces(nextSpaces)
}

// Batch writers pause intermediate topology; the final resume reconciles every
// level whose intent changed, including batches completed outside a store commit.
// Per scene environment: a detached scene's batch never pauses (or resumes) the editor's.
type SpaceDetectionPause = { depth: number; publish?: () => void; resumeListeners: Set<() => void> }
const SPACE_DETECTION_PAUSE = Symbol('space-detection-pause')
const pauseOf = (environment: SceneEnvironment = currentSceneEnvironment()) =>
  environment.slot<SpaceDetectionPause>(SPACE_DETECTION_PAUSE, () => ({
    depth: 0,
    resumeListeners: new Set(),
  }))

/** Pause structure reconciliation. Refcounted — pair with `resumeSpaceDetection`. */
export function pauseSpaceDetection(): void {
  const pause = pauseOf()
  if (pause.depth++ === 0 && pause.resumeListeners.size) pause.publish = deferSceneCommits()
}

/** Resume structure reconciliation. No-op if not currently paused. */
export function resumeSpaceDetection(): void {
  const pause = pauseOf()
  if (pause.depth === 0) return
  pause.depth -= 1
  if (pause.depth) return
  const publish = pause.publish
  pause.publish = undefined
  try {
    for (const reconcile of pause.resumeListeners) reconcile()
  } finally {
    publish?.()
  }
}

/** True iff structure reconciliation is currently paused. */
export function isSpaceDetectionPaused(): boolean {
  return pauseOf().depth > 0
}

export function createRoomTopologyIndex() {
  return new RoomTopologyIndex<ExtractedRoom>({
    detectRooms: extractRooms,
    sampleWall: (wall) => sampleWallPointsForRoomDetection(wall).map(pointToTuple),
    junctionTolerance: WALL_JUNCTION_TOLERANCE,
  })
}

export function initSpaceDetectionSync(
  sceneStore: any,
  editorStore: any,
  options: SpaceDetectionSyncOptions = {},
): () => void {
  // Baseline from whatever is already in the store. Detection reacts to wall
  // edits made IN-SESSION (create / move / delete); it must not re-litigate a
  // scene that merely loaded — rerunning on hydration resurrected auto slabs
  // the user had deleted in an earlier session.
  const readNodes = () => sceneStore.document?.retainedView().nodes ?? sceneStore.getState().nodes
  const initialNodes = readNodes()
  const pendingIds = new Set<AnyNodeId>()
  /** The levels of what went, as it was in the baseline before later writes changed it. */
  const levelsOfGone = new Set<string>()
  const pause = pauseOf(sceneEnvironmentOf(sceneStore))
  const topologyIndex = new RoomTopologyIndex<ExtractedRoom>({
    detectRooms: extractRooms,
    sampleWall: (wall) => sampleWallPointsForRoomDetection(wall).map(pointToTuple),
    junctionTolerance: WALL_JUNCTION_TOLERANCE,
    includeSeparators: false,
  })
  const hasDividers = (nodes: SceneNodes, levelId: string) =>
    levelBoundaries(nodes, levelId).some((n) => roomBoundaryMode(n) === 'line')
  const floorPreviewCacheByLevel = new Map<string, FloorPlatePreviewCache>()
  let previousNodes = initialNodes
  let isProcessing = false
  const mintId = options.mintId

  const seedRoomFacesForLevel = (levelId: string, nodes: SceneNodes, rooms: ExtractedRoom[]) => {
    if (hasDividers(nodes, levelId)) return
    const walls = levelBoundaries(nodes, levelId).filter(
      (node): node is WallNode => roomBoundaryMode(node) === 'body',
    )
    seedFloorRoomFaces(walls, rooms)
  }

  const adoptSceneBaseline = (nodes: SceneNodes) => {
    floorPreviewCacheByLevel.clear()
    topologyIndex.rebuild(nodes)
    const roomsByLevel = topologyIndex.getAllLevelRooms()
    const spaces: Record<string, Space> = {}
    for (const [levelId, rooms] of roomsByLevel) {
      seedRoomFacesForLevel(levelId, nodes, rooms)
      for (const room of rooms) {
        const space = buildSpace(levelId, room)
        spaces[space.id] = space
      }
    }
    editorStore.getState().setSpaces(spaces)
    previousNodes = nodes
  }

  adoptSceneBaseline(initialNodes)
  const restoreBaseline = () => {
    pendingIds.clear()
    levelsOfGone.clear()
    adoptSceneBaseline(readNodes())
  }

  const restoreTopology = (nodes: SceneNodes, candidateIds?: ReadonlySet<AnyNodeId>) => {
    if (candidateIds) {
      const changedWalls = changedWallIdsByLevel(previousNodes, nodes, candidateIds)
      const changedLevels = new Set(changedWalls.keys())
      for (const id of candidateIds) {
        const before = previousNodes[id]
        const after = nodes[id]
        if (before === after) continue
        if (before?.type === 'level' && after?.type !== 'level') changedLevels.add(id)
        for (const node of [before, after]) {
          if (
            node?.parentId &&
            (isNativeSlab(node) ||
              node.type === 'floor-opening' ||
              roomBoundaryMode(node) === 'line')
          )
            floorPreviewCacheByLevel.delete(node.parentId)
        }
        if (roomBoundaryMode(before) === 'body' && roomBoundaryMode(after) === 'body') {
          if (sameWallRoomTopology(before, after)) continue
          if (before.parentId) changedLevels.add(before.parentId)
          if (after.parentId) changedLevels.add(after.parentId)
          continue
        }
        if (
          before?.type === 'zone' &&
          after?.type === before.type &&
          zoneGeometrySignature(before) === zoneGeometrySignature(after)
        )
          continue
        // Replay already contains derived construction writes. Only restored room inputs
        // invalidate these read models; a slab, item or opening alone cannot change them.
        for (const node of [before, after]) {
          if ((roomBoundaryMode(node) || node?.type === 'zone') && node?.parentId) {
            changedLevels.add(node.parentId)
          }
        }
      }
      const rooms = new Map<string, ExtractedRoom[]>()
      for (const levelId of changedLevels) {
        floorPreviewCacheByLevel.delete(levelId)
        if (!nodes[levelId] && previousNodes[levelId]?.type === 'level') {
          topologyIndex.removeLevel(levelId)
          rooms.set(levelId, [])
          continue
        }
        const wallIds = changedWalls.get(levelId)
        if (wallIds?.size) {
          const rebuilt = topologyIndex.rebuildLevel(levelId, nodes, {
            beforeNodes: previousNodes,
            changedWallIds: wallIds,
          }).rooms
          rooms.set(levelId, rebuilt)
          seedRoomFacesForLevel(levelId, nodes, rebuilt)
        } else {
          const cached =
            topologyIndex.getLevelRooms(levelId) ?? topologyIndex.rebuildLevel(levelId, nodes).rooms
          rooms.set(levelId, cached)
        }
      }
      if (changedLevels.size) publishSpaces([...changedLevels], nodes, editorStore, rooms)
      previousNodes = nodes
    } else adoptSceneBaseline(nodes)
    pendingIds.clear()
  }
  // Replay settlers can run several rounds. Refresh derived read models once, after the
  // final replay commit, when every recorded field and draft has been restored.
  const unsubscribeDocument = sceneStore.document?.subscribe((commit: DocumentCommit) => {
    if (commit.kind !== 'edit' || commit.origin === 'host')
      restoreTopology(readNodes(), commit.changedIds)
  })

  const unsubscribeCommits = sceneEnvironmentOf(sceneStore).run(() =>
    subscribeSceneCommits((commit) => {
      if (commit.origin === 'local' || isRestoringSceneHistory()) return
      const nodes = readNodes()
      if (nodes === previousNodes) return
      if (commit.origin === 'load') restoreTopology(nodes, commit.changedNodeIds)
      else if (!commit.changedNodeIds) adoptSceneBaseline(nodes)
      else {
        const changedWalls = changedWallIdsByLevel(previousNodes, nodes, commit.changedNodeIds)
        const levels = new Set([
          ...changedWalls.keys(),
          ...fallbackLevelIdsForCandidates(previousNodes, nodes, commit.changedNodeIds),
        ])
        const rooms = new Map<string, ExtractedRoom[]>()
        for (const id of levels) {
          floorPreviewCacheByLevel.delete(id)
          const wallIds = changedWalls.get(id)
          if (wallIds?.size) {
            const delta = topologyIndex.applyWallDelta(id, wallIds, previousNodes, nodes)
            rooms.set(id, delta.allCurrentRooms)
            seedRoomFacesForLevel(id, nodes, delta.allCurrentRooms)
          } else {
            rooms.set(
              id,
              topologyIndex.getLevelRooms(id) ?? topologyIndex.rebuildLevel(id, nodes).rooms,
            )
          }
        }
        if (levels.size) publishSpaces([...levels], nodes, editorStore, rooms)
        previousNodes = nodes
      }
      pendingIds.clear()
    }),
  )

  // The facade runs legacy subscribers during document settlement, so these derived writes
  // join the originating commit and inverse. Post-commit observers cannot write to it.
  const subscribe = sceneStore.subscribeChanges ?? sceneStore.subscribe
  const unsubscribe = subscribe(
    (state: any, previous: any, changedIds?: ReadonlySet<AnyNodeId>) => {
      sceneStore.document?.onRollback?.(restoreBaseline)
      const candidateIds = changedIds ?? activeSceneCommitNodeIds()
      if (isProcessing) return
      const origin = sceneStore.document?.activeOrigin
      if (isRestoringSceneHistory() || (origin === 'host' && !isSettlingDocument(sceneStore))) {
        const live = readNodes()
        if (!sceneStore.document) restoreTopology(state.nodes, candidateIds)
        else if (origin && origin !== 'load') {
          // History can restore a notch or remove an entire generated plate even
          // when a peer has since lowered the room and neither scene has a cut.
          const levels = changedRoomFloors(previousNodes, live, [], isRestoringSceneHistory())
          let baseline = live
          // A held batch settles as one, so no single step of it has the cuts of its own opening.
          const openings = isRestoringSceneHistory()
            ? [previousNodes, live].map((nodes) => createFloorOpeningIndex(nodes).targets)
            : []
          for (const id of candidateIds ?? []) {
            for (const targets of openings)
              for (const { levelId } of targets.get(id) ?? []) levels.add(levelId)
            const slab = live[id] ?? previousNodes[id]
            // Nor has the surface it brings back: that can have the hole of one that cuts elsewhere,
            // or that somebody took away since.
            const holes = openings[1] && (slab as Partial<SlabNode> | undefined)?.holeMetadata
            for (const { openingId } of holes ?? [])
              if (
                openingId &&
                !openings[1]!.get(openingId)?.some(({ levelId }) => levelId === slab.parentId)
              )
                levels.add(slab.parentId)
            if (
              isNativeSlab(slab) &&
              slab.parentId &&
              getLevelBelow(slab.parentId, live) &&
              ((slab.boundary === 'auto' && slab.zoneIds?.some((zoneId) => live[zoneId])) ||
                slab.holeMetadata?.some(
                  (m) => m?.source === 'floor-opening' && m.openingId && !live[m.openingId],
                ))
            ) {
              // An explicit host delete needs the former owners just as a local delete does.
              if (!live[id] && !isRestoringSceneHistory()) baseline = previousNodes
              levels.add(slab.parentId)
            }
          }
          if (levels.size) syncSceneStructure([...levels], sceneStore, baseline, mintId)
        }
        return
      }
      // A settling host derives this edit's structure itself (reconcileDocument): only the topology
      // and spaces of the levels whose walls it changed are brought up to date here. Its derived
      // writes are history-paused, so this runs before the pause check: the baseline must take them
      // in, or the next edit would derive the host's rooms again from before it.
      if (isSettlingDocument(sceneStore)) {
        const changedWalls = changedWallIdsByLevel(previousNodes, state.nodes, candidateIds)
        const levels = [...changedWalls.keys()]
        const rooms = new Map<string, ExtractedRoom[]>()
        for (const [levelId, wallIds] of changedWalls) {
          floorPreviewCacheByLevel.delete(levelId)
          const delta = topologyIndex.applyWallDelta(levelId, wallIds, previousNodes, state.nodes)
          rooms.set(levelId, delta.allCurrentRooms)
          seedRoomFacesForLevel(levelId, state.nodes, delta.allCurrentRooms)
        }
        if (levels.length) publishSpaces(levels, state.nodes, editorStore, rooms)
        previousNodes = state.nodes
        return
      }
      for (const id of candidateIds ?? []) pendingIds.add(id)
      if (
        getSceneHistoryPauseDepth(sceneStore) > 0 ||
        sceneStore.temporal.getState().isTracking === false
      )
        return

      const nodes = state.nodes

      // The baseline lacks what history-paused writes made: a node goes as it last stood. Not a room's
      // own floor or ceiling, or that room would read as one somebody took it from.
      const gone = [...(candidateIds ?? [])].filter(
        (id) => !nodes[id] && previous.nodes[id] && !isDerivedSurface(previous.nodes[id]),
      )
      if (gone.some((id) => previousNodes[id] !== previous.nodes[id])) {
        for (const id of fallbackLevelIdsForCandidates(previousNodes, nodes, new Set(gone)))
          levelsOfGone.add(id)
        previousNodes = {
          ...previousNodes,
          ...Object.fromEntries(gone.map((id) => [id, previous.nodes[id]])),
        }
      }
      if (pause.depth > 0) return

      pendingIds.clear()
      const owed = [...levelsOfGone]
      levelsOfGone.clear()
      const edits = candidateIds ?? new Set([...Object.keys(previousNodes), ...Object.keys(nodes)])
      if (![...edits].some((id) => nodeGeometryChanged(nodes[id], previousNodes[id]))) {
        previousNodes = nodes
        return
      }
      const changedWalls = changedWallIdsByLevel(previousNodes, nodes, candidateIds)
      if (candidateIds && changedWalls.size > 0) {
        const fallbackLevels = fallbackLevelIdsForCandidates(
          previousNodes,
          nodes,
          candidateIds,
          owed,
        )
        for (const levelId of changedWalls.keys()) fallbackLevels.delete(levelId)
        isProcessing = true
        pauseSceneHistory(sceneStore)
        try {
          const levels = [...new Set([...changedWalls.keys(), ...fallbackLevels])]
          const detectedByLevel = new Map<string, ExtractedRoom[]>()
          const extractedRoomsByLevel = new Map<string, ExtractedRoom[]>()
          const topologyEvents: SpaceTopologyReconcileEvent[] = []
          for (const [levelId, wallIds] of changedWalls) {
            const topologyDelta = topologyIndex.applyWallDelta(
              levelId,
              wallIds,
              previousNodes,
              nodes,
            )
            detectedByLevel.set(levelId, topologyDelta.allCurrentRooms)
            if (!hasDividers(nodes, levelId)) {
              extractedRoomsByLevel.set(levelId, topologyDelta.allCurrentRooms)
              seedRoomFacesForLevel(levelId, nodes, topologyDelta.allCurrentRooms)
            }
            topologyEvents.push({
              levelId,
              strategy: topologyDelta.strategy,
              examinedWallIds: topologyDelta.examinedWallIds,
              affectedBeforeRoomCount: topologyDelta.beforeRooms.length,
              affectedCurrentRoomCount: topologyDelta.currentRooms.length,
            })
          }
          for (const levelId of fallbackLevels) {
            const cachedRooms =
              topologyIndex.getLevelRooms(levelId) ??
              topologyIndex.rebuildLevel(levelId, nodes).rooms
            detectedByLevel.set(levelId, cachedRooms)
            if (!hasDividers(nodes, levelId)) {
              extractedRoomsByLevel.set(levelId, cachedRooms)
            }
          }
          syncSceneStructure(levels, sceneStore, previousNodes, mintId, {
            extractedRoomsByLevel,
            floorPreviewCacheByLevel,
            onLevelMetrics: options.onStructureReconcile,
          })
          publishSpaces(levels, readNodes(), editorStore, detectedByLevel)
          for (const event of topologyEvents) options.onTopologyReconcile?.(event)
        } finally {
          resumeSceneHistory(sceneStore)
          previousNodes = readNodes()
          isProcessing = false
        }
        return
      }

      const levelsToUpdate = new Set<string>()
      if (candidateIds) {
        for (const levelId of fallbackLevelIdsForCandidates(
          previousNodes,
          nodes,
          candidateIds,
          owed,
        ))
          levelsToUpdate.add(levelId)
      } else {
        const previousSnapshots = levelStructureSnapshots(previousNodes)
        const currentSnapshots = levelStructureSnapshots(nodes)
        for (const levelId of new Set([...previousSnapshots.keys(), ...currentSnapshots.keys()])) {
          // First sight of a level is a hydration baseline, not a wall edit —
          // `setScene` delivers a loaded scene as one atomic update, and a level's
          // first wall can't close a room anyway. Record it (below) and only
          // react to subsequent changes.
          const previous = previousSnapshots.get(levelId)
          if (previous === undefined) continue
          if (previous !== (currentSnapshots.get(levelId) ?? '')) {
            levelsToUpdate.add(levelId)
          }
        }
      }

      if (levelsToUpdate.size === 0) {
        previousNodes = nodes
        return
      }

      isProcessing = true
      pauseSceneHistory(sceneStore)
      try {
        const levels = [...levelsToUpdate]
        const detectedByLevel = new Map<string, ExtractedRoom[]>()
        const extractedRoomsByLevel = new Map<string, ExtractedRoom[]>()
        if (candidateIds) {
          for (const levelId of levels) {
            const cachedRooms =
              topologyIndex.getLevelRooms(levelId) ??
              topologyIndex.rebuildLevel(levelId, nodes).rooms
            detectedByLevel.set(levelId, cachedRooms)
            if (!hasDividers(nodes, levelId)) {
              extractedRoomsByLevel.set(levelId, cachedRooms)
            }
          }
        }
        syncSceneStructure(levels, sceneStore, previousNodes, mintId, {
          extractedRoomsByLevel: candidateIds ? extractedRoomsByLevel : undefined,
          floorPreviewCacheByLevel,
          onLevelMetrics: options.onStructureReconcile,
        })
        const liveNodes = readNodes()
        const wallChangesDuringSync = changedWallIdsByLevel(nodes, liveNodes)
        for (const levelId of levels) {
          if (!candidateIds || wallChangesDuringSync.has(levelId)) {
            const rebuilt = topologyIndex.rebuildLevel(levelId, liveNodes).rooms
            detectedByLevel.set(levelId, rebuilt)
            seedRoomFacesForLevel(levelId, liveNodes, rebuilt)
          }
        }
        publishSpaces(levels, liveNodes, editorStore, detectedByLevel)
      } finally {
        resumeSceneHistory(sceneStore)
        previousNodes = readNodes()
        isProcessing = false
      }
    },
  )

  const reconcilePaused = () => {
    const capture = () => {
      const {
        nodes,
        rootNodeIds = [],
        collections = {},
        materials = {},
        installedPlugins = [],
      } = sceneStore.document?.retainedView() ?? sceneStore.getState()
      return { nodes, rootNodeIds, collections, materials, installedPlugins }
    }
    const beforeCommit = capture()
    const levels = sceneStore.subscribeChanges
      ? [
          ...new Set([
            ...changedWallIdsByLevel(previousNodes, beforeCommit.nodes, pendingIds).keys(),
            ...fallbackLevelIdsForCandidates(
              previousNodes,
              beforeCommit.nodes,
              pendingIds,
              levelsOfGone,
            ),
          ]),
        ]
      : changedStructureLevelIds(previousNodes, beforeCommit.nodes)
    pendingIds.clear()
    levelsOfGone.clear()
    if (!levels.length) return
    const reconcile = () => {
      isProcessing = true
      pauseSceneHistory(sceneStore)
      try {
        syncSceneStructure(levels, sceneStore, previousNodes, mintId)
        publishSpaces(levels, readNodes(), editorStore)
        for (const id of levels) topologyIndex.rebuildLevel(id, readNodes())
        previousNodes = readNodes()
      } finally {
        resumeSceneHistory(sceneStore)
        isProcessing = false
      }
    }
    if (sceneStore.amendHistory) sceneStore.amendHistory(reconcile)
    else reconcile()
    // A pause may outlive the triggering commit; publish its completed derivation
    // so collaboration receives the originator's ids even for AI/template batches.
    if (!sceneStore.amendHistory)
      notifySceneCommit({ origin: 'local', before: beforeCommit, current: capture() })
  }
  pause.resumeListeners.add(reconcilePaused)

  return () => {
    unsubscribe()
    unsubscribeCommits()
    unsubscribeDocument?.()
    pause.resumeListeners.delete(reconcilePaused)
  }
}

export function wallTouchesOthers(wall: WallNode, otherWalls: WallNode[]): boolean {
  const threshold = 0.1

  for (const other of otherWalls) {
    if (other.id === wall.id) continue

    if (
      distanceToSegment(wall.start, other.start, other.end) < threshold ||
      distanceToSegment(wall.end, other.start, other.end) < threshold ||
      distanceToSegment(other.start, wall.start, wall.end) < threshold ||
      distanceToSegment(other.end, wall.start, wall.end) < threshold
    ) {
      return true
    }
  }

  return false
}
