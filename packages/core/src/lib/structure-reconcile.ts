import { levelBoundaries } from '../intent/graph'
import { hasNodeQueries, queryNodes } from '../runtime/node-queries'
import { editRecord, recordEdits } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId, CeilingNode, SlabNode } from '../schema'
import { earcut } from './earcut'
import { floorFootprintSupportClass } from './floor-foundation-datum'
import { createFloorOpeningIndex, openingsForSurface } from './floor-opening-intent'
import type { FloorPlatePreviewCache } from './floor-plates'
import { intersection, type Polygon, type Ring } from './polygon-boolean'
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

function ringBounds(ring: Ring) {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const [x, z] of ring) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minZ, maxZ }
}

function splitPolygonOnce(
  poly: Polygon,
  box: ReturnType<typeof ringBounds>,
  vertical: boolean,
): Polygon[] {
  const min = vertical ? box.minX : box.minZ
  const max = vertical ? box.maxX : box.maxZ
  if (!(max > min)) return []
  const rawMid = (min + max) / 2
  const quantizedMid = Math.round(rawMid * 10_000) / 10_000
  const mid = quantizedMid > min && quantizedMid < max ? quantizedMid : rawMid
  const outer = ringBounds(poly.outer)
  const pad = 1
  const halves: [Ring, Ring] = vertical
    ? [
        [
          [outer.minX - pad, outer.minZ - pad],
          [mid, outer.minZ - pad],
          [mid, outer.maxZ + pad],
          [outer.minX - pad, outer.maxZ + pad],
        ],
        [
          [mid, outer.minZ - pad],
          [outer.maxX + pad, outer.minZ - pad],
          [outer.maxX + pad, outer.maxZ + pad],
          [mid, outer.maxZ + pad],
        ],
      ]
    : [
        [
          [outer.minX - pad, outer.minZ - pad],
          [outer.maxX + pad, outer.minZ - pad],
          [outer.maxX + pad, mid],
          [outer.minX - pad, mid],
        ],
        [
          [outer.minX - pad, mid],
          [outer.maxX + pad, mid],
          [outer.maxX + pad, outer.maxZ + pad],
          [outer.minX - pad, outer.maxZ + pad],
        ],
      ]
  return halves.flatMap((half) => intersection(poly, half))
}

function stripClosingPoint(ring: Ring): Ring {
  if (ring.length < 2) return ring
  const first = ring[0]!
  const last = ring[ring.length - 1]!
  return first[0] === last[0] && first[1] === last[1] ? ring.slice(0, -1) : ring
}

function triangulatePolygonToSimpleRings(poly: Polygon): Ring[] {
  const outer = stripClosingPoint(poly.outer)
  if (outer.length < 3) return []
  const points: [number, number][] = [...outer]
  const holeIndices: number[] = []
  for (const rawHole of poly.holes) {
    const hole = stripClosingPoint(rawHole)
    if (hole.length < 3) continue
    holeIndices.push(points.length)
    points.push(...hole)
  }
  const indices = earcut(points.flat(), 2, holeIndices)
  const triangles: Ring[] = []
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = points[indices[i]!]
    const b = points[indices[i + 1]!]
    const c = points[indices[i + 2]!]
    if (!a || !b || !c) continue
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    if (Math.abs(cross) * 0.5 <= 1e-8) continue
    triangles.push(cross > 0 ? [a, b, c] : [a, c, b])
  }
  return triangles
}

/**
 * Splits a polygon with inner holes into disjoint simple rings so each ring can be appended to a
 * slab's `holes` array without overlapping already-present manual holes. Falls back to exact
 * earcut triangulation when splitting does not reduce `holes.length` or reaches `maxDepth`.
 */
export function splitPolygonToSimpleRings(
  poly: Polygon,
  depth = 0,
  maxDepth = Math.max(32, poly.holes.length * 4),
): Ring[] {
  if (poly.holes.length === 0) return [poly.outer]
  if (depth >= maxDepth) return triangulatePolygonToSimpleRings(poly)
  const hole = ringBounds(poly.holes[0]!)
  const splitVertical = hole.maxX - hole.minX >= hole.maxZ - hole.minZ
  const primary = splitPolygonOnce(poly, hole, splitVertical)
  const needsFallback =
    primary.length === 0 || primary.some((piece) => piece.holes.length >= poly.holes.length)
  const pieces = needsFallback
    ? (() => {
        const secondary = splitPolygonOnce(poly, hole, !splitVertical)
        if (
          secondary.length > 0 &&
          secondary.every((piece) => piece.holes.length < poly.holes.length)
        ) {
          return secondary
        }
        return primary.length > 0 ? primary : secondary
      })()
    : primary
  if (pieces.length === 0) return triangulatePolygonToSimpleRings(poly)
  return pieces.flatMap((piece) =>
    piece.holes.length >= poly.holes.length
      ? triangulatePolygonToSimpleRings(piece)
      : splitPolygonToSimpleRings(piece, depth + 1, maxDepth),
  )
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
  // Plate generation subtracts occupied slab volumes. Refresh authored holes
  // before reading them so a removed opening cannot leave a phantom plate.
  const legacyCutsBySurface = new Map<
    string,
    Map<
      string,
      { hole: [number, number][]; metadata: { source: 'floor-opening'; openingId: string } }
    >
  >()
  // The shared opening index excludes orphaned stair and elevator cuts even
  // before level reconciliation removes the obsolete opening nodes.
  for (const id of openingIndex.targets.keys()) {
    const node = draft[id]
    if (node?.type !== 'floor-opening') continue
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
    for (const surface of queryNodes<SlabNode | CeilingNode>(draft, {
      type: ['slab', 'ceiling'],
      parentId: levelId,
    })) {
      if (surface.boundary === 'auto') continue
      const desired = [...(legacyCutsBySurface.get(surface.id)?.values() ?? [])]
      if (surface.type === 'slab') {
        // Only cut material that remains after authored holes and the preceding openings.
        const cutouts = (surface.holes ?? []).filter(
          (_, i) => surface.holeMetadata?.[i]?.source !== 'floor-opening',
        )
        cutouts.push(...desired.map(({ hole }) => hole))
        for (const opening of openingsForSurface(draft, levelId, 'floor', openingIndex)) {
          if (opening.legacyPlateCuts) continue
          if (
            opening.hostZoneId
              ? surface.support !== 'open' || !surface.zoneIds?.includes(opening.hostZoneId)
              : surface.support === 'open'
          )
            continue
          for (const part of intersection(opening.polygon, {
            outer: surface.polygon,
            holes: cutouts,
          })) {
            for (const ring of splitPolygonToSimpleRings(part)) {
              cutouts.push(ring)
              desired.push({
                hole: ring,
                metadata: { source: 'floor-opening', openingId: opening.id },
              })
            }
          }
        }
      }
      if (
        desired.length === 0 &&
        !surface.holeMetadata?.some((metadata) => metadata?.source === 'floor-opening')
      )
        continue
      const retained = (surface.holes ?? []).flatMap((hole, index) => {
        const metadata = surface.holeMetadata?.[index]
        if (metadata?.source !== 'floor-opening')
          return [{ hole, metadata: metadata ?? { source: 'manual' as const } }]
        // Rebuild a slab's derived cuts so a moved or disabled opening heals its old hole.
        if (surface.type === 'slab') return []
        const opening =
          metadata.openingId && openingIndex.targets.has(metadata.openingId)
            ? draft[metadata.openingId]
            : undefined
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
  const reconcileLevel = (levelId: string) => {
    if (draft[levelId]?.type !== 'level') return
    const children = levelChildren(draft, levelId)
    const previousChildren = previousNodes ? levelChildren(previousNodes, levelId) : []
    const plates = children.filter((node) => node.type === 'slab')
    for (const surface of previousChildren) {
      if (
        (surface.type !== 'ceiling' && surface.type !== 'slab') ||
        surface.boundary !== 'auto' ||
        draft[surface.id]
      )
        continue
      // The rooms it was the floor or ceiling of: a porch on a plate of its own keeps its floor.
      for (const id of surfaceIntentZoneIds(surface, plates)) {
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
