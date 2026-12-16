import { levelBoundaries } from '../intent/graph'
import { hasNodeQueries, isNode, queryNodes } from '../runtime/node-queries'
import { editRecord, recordEdits } from '../runtime/record-edits'
import { type AnyNode, type AnyNodeId, CeilingNode, SlabNode, type ZoneNode } from '../schema'
import { floorFootprintSupportClass } from './floor-foundation-datum'
import { createFloorOpeningIndex } from './floor-opening-intent'
import type { FloorPlatePreviewCache } from './floor-plates'
import {
  type ExtractedRoom,
  pointToTuple,
  sampleWallPointsForRoomDetection,
  WALL_JUNCTION_TOLERANCE,
} from './room-graph'
import { RoomTopologyIndex } from './room-topology-index'
import {
  type LevelStructureMetrics,
  type NodePatch,
  reconcileLevelStructure,
  type SceneNodes,
  type StructureEvent,
} from './structure-kernel'
import { surfaceIntentZoneIds } from './surface-intent'

export type StructureIdFactory = (
  kind: 'zone' | 'ceiling' | 'slab' | 'separator' | 'column' | 'beam',
) => string
export type SceneStructureInput = {
  nodes: SceneNodes
  levelIds?: string[]
  mintId: StructureIdFactory
  previousNodes?: SceneNodes
  examinedWallIdsByLevel?: ReadonlyMap<string, ReadonlySet<string>>
  miterChangedWallIdsByLevel?: ReadonlyMap<string, ReadonlySet<string>>
  extractedRoomsByLevel?: ReadonlyMap<string, ExtractedRoom[]>
  floorPreviewCacheByLevel?: Map<string, FloorPlatePreviewCache>
}
export type SceneStructureResult = {
  nodes: SceneNodes
  patches: NodePatch[]
  events: StructureEvent[]
  levelMetrics?: LevelStructureMetrics[]
}

function levelChildren(nodes: SceneNodes, levelId: string) {
  return levelBoundaries(nodes, levelId).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function applyPatch(nodes: Record<string, AnyNode>, patch: NodePatch) {
  if (patch.op === 'delete') delete nodes[patch.id]
  else if (patch.op === 'create') nodes[patch.node.id] = patch.node
  else {
    const node = { ...nodes[patch.id], ...patch.data } as AnyNode
    for (const [key, value] of Object.entries(patch.data))
      if (value === undefined) delete (node as unknown as Record<string, unknown>)[key]
    nodes[patch.id] = node
  }
}

function affectedWalls(
  levelId: string,
  nodes: SceneNodes,
  previousNodes: SceneNodes,
  children: AnyNode[],
  previousChildren: AnyNode[],
) {
  const changed = new Set<string>()
  const seen = new Set<string>()
  for (const node of [...children, ...previousChildren]) {
    if (node.type !== 'wall' || seen.has(node.id)) continue
    seen.add(node.id)
    const next = nodes[node.id]
    const prev = previousNodes[node.id]
    if (next !== prev && JSON.stringify(next) !== JSON.stringify(prev)) {
      changed.add(node.id)
    }
  }
  if (!changed.size) return
  const index = new RoomTopologyIndex<ExtractedRoom>({
    detectRooms: () => [],
    sampleWall: (wall) => sampleWallPointsForRoomDetection(wall).map(pointToTuple),
    junctionTolerance: WALL_JUNCTION_TOLERANCE,
    includeSeparators: false,
  })
  return new Set(index.applyWallDelta(levelId, changed, previousNodes, nodes).examinedWallIds)
}

function supportInputsChanged(before: SceneNodes, after: SceneNodes) {
  for (const id of recordEdits(after)?.keys() ??
    new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[id],
      next = after[id]
    if (old === next) continue
    if (old?.type === 'slab' || next?.type === 'slab') {
      if (old?.type !== 'slab' || next?.type !== 'slab') return true
      if (old.plateRole === 'base' || next.plateRole === 'base') {
        if (old.plateRole !== next.plateRole) return true
        if (
          old.parentId !== next.parentId ||
          JSON.stringify([old.polygon, old.holes, old.zoneIds]) !==
            JSON.stringify([next.polygon, next.holes, next.zoneIds])
        )
          return true
      }
    }
    if (
      (old?.type === 'zone' && old.spaceRole === 'room') !==
      (next?.type === 'zone' && next.spaceRole === 'room')
    )
      return true
    if (old?.type === 'level' && next?.type === 'level')
      if (old.level !== next.level || old.parentId !== next.parentId) return true
  }
  return false
}

export function reconcileSceneStructure({
  nodes,
  levelIds,
  mintId,
  previousNodes,
  examinedWallIdsByLevel,
  miterChangedWallIdsByLevel,
  extractedRoomsByLevel,
  floorPreviewCacheByLevel,
}: SceneStructureInput): SceneStructureResult {
  const draft = hasNodeQueries(nodes) ? editRecord(nodes) : { ...nodes }
  const events: StructureEvent[] = []
  const levelMetrics: LevelStructureMetrics[] = []
  const openingIndex = createFloorOpeningIndex(nodes)
  // Reconcile covering slabs before the ceilings on the level below them.
  const levels = [
    ...new Set(levelIds ?? queryNodes(nodes, { type: 'level' }).map((node) => node.id)),
  ].sort(
    (a, b) =>
      (nodes[b]?.type === 'level' ? nodes[b].level : 0) -
        (nodes[a]?.type === 'level' ? nodes[a].level : 0) || (a < b ? -1 : a > b ? 1 : 0),
  )
  const reconcileLevel = (levelId: string) => {
    if (draft[levelId]?.type !== 'level') return
    const children = levelChildren(draft, levelId)
    const previousChildren = previousNodes ? levelChildren(previousNodes, levelId) : []
    const plates = children.filter((node) => node.type === 'slab')
    // A retired plate may have merged into another automatic carrier without losing floor intent.
    const carried = new Set(
      plates.flatMap((plate) =>
        plate.boundary === 'auto' ? surfaceIntentZoneIds(plate, plates) : [],
      ),
    )
    for (const surface of previousChildren) {
      if (
        (surface.type !== 'ceiling' && surface.type !== 'slab') ||
        surface.boundary !== 'auto' ||
        draft[surface.id]
      )
        continue
      // The rooms it was the floor or ceiling of: a porch on a plate of its own keeps its floor.
      for (const id of surfaceIntentZoneIds(surface, plates)) {
        if (isNode(surface, SlabNode) && carried.has(id)) continue
        const zone = id ? draft[id] : undefined
        if (zone?.type === 'zone')
          draft[zone.id] = {
            ...zone,
            [surface.type === 'ceiling' ? 'hasCeiling' : 'hasFloor']: false,
          }
      }
    }
    let floorPreviewCache = floorPreviewCacheByLevel?.get(levelId)
    if (floorPreviewCacheByLevel && !floorPreviewCache) {
      floorPreviewCache = { polygons: new Map() }
      floorPreviewCacheByLevel.set(levelId, floorPreviewCache)
    }
    const structure = reconcileLevelStructure({
      levelId,
      nodes: draft,
      mintId,
      previousNodes,
      openingIndex,
      extractedRooms: extractedRoomsByLevel?.get(levelId),
      examinedWallIds:
        miterChangedWallIdsByLevel?.get(levelId) ?? examinedWallIdsByLevel?.get(levelId),
      floorPreviewCache,
    })
    levelMetrics.push(structure.metrics)
    let wallIdsResolved = false
    let wallIds: ReadonlySet<string> | undefined
    const getWallIds = () => {
      if (!wallIdsResolved) {
        wallIdsResolved = true
        wallIds = previousNodes
          ? (examinedWallIdsByLevel?.get(levelId) ??
            affectedWalls(levelId, nodes, previousNodes, children, previousChildren))
          : undefined
      }
      return wallIds
    }
    for (const patch of structure.patches) {
      // Preserve the indexed edit's wall scope: remote legacy walls must not
      // become a full-level rebuild merely because their sides were unclassified.
      if (patch.op === 'update' && draft[patch.id]?.type === 'wall') {
        const scopedWallIds = getWallIds()
        if (scopedWallIds && !scopedWallIds.has(patch.id)) continue
      }
      applyPatch(draft, patch)
    }
    events.push(...structure.events)
  }
  for (const levelId of levels) reconcileLevel(levelId)
  const flipped = new Set<string | null>()
  if (supportInputsChanged(nodes, draft)) {
    const supportClasses = new Map(
      queryNodes(nodes, { type: 'slab' }).flatMap((node) =>
        node.type === 'slab' && node.plateRole === 'base'
          ? [[node.id, floorFootprintSupportClass(nodes, node)] as const]
          : [],
      ),
    )
    for (const node of queryNodes(draft, { type: 'slab' }))
      if (
        node.type === 'slab' &&
        node.plateRole === 'base' &&
        floorFootprintSupportClass(draft, node) !==
          (supportClasses.get(node.id) ?? 'ground-bearing')
      )
        flipped.add(node.parentId)
  }
  if (flipped.size) {
    for (const levelId of [...flipped]) {
      const index = levels.indexOf(levelId!)
      if (index >= 0 && index + 1 < levels.length) flipped.add(levels[index + 1]!)
    }
    for (const levelId of levels) if (flipped.has(levelId)) reconcileLevel(levelId)
  }
  const legacyCutsBySurface = new Map<
    string,
    Map<
      string,
      { hole: [number, number][]; metadata: { source: 'floor-opening'; openingId: string } }
    >
  >()
  for (const node of queryNodes(draft, { type: 'floor-opening' })) {
    if (node.type !== 'floor-opening') continue
    for (const [surfaceId, cuts] of Object.entries({
      ...node.legacyPlateCuts,
      ...node.legacyCeilingCuts,
    }))
      for (const hole of cuts) {
        const byPolygon = legacyCutsBySurface.get(surfaceId) ?? new Map()
        const key = JSON.stringify(hole)
        const existing = byPolygon.get(key)
        if (!existing || node.id < existing.metadata.openingId)
          byPolygon.set(key, { hole, metadata: { source: 'floor-opening', openingId: node.id } })
        legacyCutsBySurface.set(surfaceId, byPolygon)
      }
  }
  for (const levelId of levels) {
    for (const surface of queryNodes(draft, { type: ['slab', 'ceiling'], parentId: levelId })) {
      if (
        (surface.type !== 'slab' && surface.type !== 'ceiling') ||
        surface.boundary === 'auto' ||
        surface.parentId !== levelId
      )
        continue
      const desired = [...(legacyCutsBySurface.get(surface.id)?.values() ?? [])]
      if (
        desired.length === 0 &&
        !surface.holeMetadata?.some((metadata) => metadata?.source === 'floor-opening')
      )
        continue
      const retained = (surface.holes ?? []).flatMap((hole, index) => {
        const metadata = surface.holeMetadata?.[index]
        if (metadata?.source !== 'floor-opening')
          return [{ hole, metadata: metadata ?? { source: 'manual' as const } }]
        const opening = metadata.openingId ? draft[metadata.openingId] : undefined
        // An owner's cut map is complete: a surface it no longer names must heal.
        return opening?.type === 'floor-opening' &&
          !opening.legacyPlateCuts &&
          !opening.legacyCeilingCuts
          ? [{ hole, metadata }]
          : []
      })
      const holes = [...retained, ...desired]
      if (
        JSON.stringify([surface.holes ?? [], surface.holeMetadata ?? []]) !==
        JSON.stringify([holes.map((entry) => entry.hole), holes.map((entry) => entry.metadata)])
      )
        draft[surface.id] = {
          ...surface,
          holes: holes.map((entry) => entry.hole),
          holeMetadata: holes.map((entry) => entry.metadata),
        }
    }
  }
  const patches: NodePatch[] = []
  for (const id of [
    ...(recordEdits(draft)?.keys() ?? new Set([...Object.keys(nodes), ...Object.keys(draft)])),
  ].sort()) {
    const before = nodes[id]
    const after = draft[id]
    if (before === after) continue
    if (!after) {
      patches.push({ op: 'delete', id: id as AnyNodeId })
      continue
    }
    if (!before) {
      patches.push({ op: 'create', node: after })
      continue
    }
    const data: Record<string, unknown> = {}
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const beforeVal = (before as unknown as Record<string, unknown>)[key]
      const value = (after as unknown as Record<string, unknown>)[key]
      if (beforeVal !== value && JSON.stringify(beforeVal) !== JSON.stringify(value))
        data[key] = value
    }
    if (Object.keys(data).length)
      patches.push({ op: 'update', id: after.id, data: data as Partial<AnyNode> })
    else draft[id] = before
  }
  return {
    nodes: patches.length ? draft : nodes,
    patches,
    events: events.filter(
      (event, index) =>
        events.findIndex((other) => JSON.stringify(other) === JSON.stringify(event)) === index,
    ),
    levelMetrics,
  }
}

/**
 * Derive a room's missing automatic ceiling through the structure kernel when walls already
 * enclose it (`hasCeiling !== false`).
 */
export function deriveMissingRoomCeiling(
  nodes: SceneNodes,
  zone: ZoneNode,
  mintId: () => string,
): CeilingNode | undefined {
  if (zone.hasCeiling === false || !zone.parentId || zone.polygon.length < 3) return undefined
  let scratchSeq = 0
  const reconciled = reconcileSceneStructure({
    nodes,
    levelIds: [zone.parentId],
    mintId: (kind) => `${kind}_scratch_${scratchSeq++}`,
  })
  const derived = Object.values(reconciled.nodes).find(
    (node): node is CeilingNode => isNode(node, CeilingNode) && node.zoneId === zone.id,
  )
  if (!derived) return undefined
  return {
    ...derived,
    id: mintId() as CeilingNode['id'],
    ...(zone.ceilingHeight !== undefined && derived.height === undefined
      ? { height: zone.ceilingHeight }
      : {}),
  }
}
