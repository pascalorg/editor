import { copyRecord, finishSteps } from '../ingress/steps'
import { levelBoundaries } from '../intent/level-index'
import { hasNodeQueries, indexNodeRecordSteps, queryNodes } from '../runtime/node-queries'
import { changedNodeKeys, editRecord, mirrorEdits, recordEdits } from '../runtime/record-edits'
import type {
  AnyNode,
  AnyNodeId,
  FloorOpeningNode,
  SlabNode,
  SurfaceHoleMetadata,
  ZoneNode,
} from '../schema'
import { isNativeSlab, nativeRecord } from '../schema/element-base-kinds'
import { getLevelBelow, getLevelElevations } from '../services/storey'
import { isOpeningSurface } from '../systems/automatic-openings'
import { openingRings, shaftUpdates } from '../systems/shaft-openings'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { floorFootprintSupportClass } from './floor-foundation-datum'
import {
  createFloorOpeningIndex,
  isDrawnOwnedOpening,
  openingsForSurface,
} from './floor-opening-intent'
import type { FloorPlatePreviewCache } from './floor-plates'
import { intersection, union } from './polygon-boolean'
import type { ExtractedRoom } from './room-graph'
import { changedRoomFloors } from './room-volume'
import {
  type LevelStructureMetrics,
  type NodePatch,
  reconcileLevelStructureSteps,
  type SceneNodes,
  type StructureEvent,
} from './structure-kernel'
import { surfaceIntentZoneIds } from './surface-intent'

type SurfaceCut = { hole: [number, number][]; metadata: SurfaceHoleMetadata }

export type StructureIdFactory = (
  kind: 'zone' | 'ceiling' | 'slab' | 'separator' | 'column' | 'beam',
) => string
export type SceneStructureInput = {
  nodes: SceneNodes
  levelIds?: string[]
  mintId: StructureIdFactory
  previousNodes?: SceneNodes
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

function applyPatch(
  nodes: Record<string, AnyNode>,
  patch: NodePatch,
  write: (id: string, node?: AnyNode) => void,
) {
  if (patch.op === 'delete') write(patch.id)
  else if (patch.op === 'create') write(patch.node.id, patch.node)
  else {
    const node = { ...nodes[patch.id], ...patch.data } as AnyNode
    for (const [key, value] of Object.entries(patch.data))
      if (value === undefined) delete (node as unknown as Record<string, unknown>)[key]
    write(patch.id, node)
  }
}

// Only inputs to the footprint support classification warrant a second pass.
function supportInput(node: AnyNode | undefined) {
  if (isNativeSlab(node))
    return node.plateRole === 'base'
      ? [node.type, node.parentId, node.polygon, node.holes, node.zoneIds]
      : node.type
  if (node?.type === 'zone' && node.spaceRole === 'room') return node.spaceRole
  if (node?.type === 'level') return [node.type, node.level, node.parentId]
}
function supportInputsChanged(before: SceneNodes, after: SceneNodes) {
  for (const id of changedNodeKeys(before, after))
    if (
      before[id] !== after[id] &&
      !areSemanticValuesEqual(supportInput(before[id]), supportInput(after[id]))
    )
      return true
  return false
}

export function reconcileSceneStructure(input: SceneStructureInput): SceneStructureResult {
  return finishSteps(reconcileSceneStructureSteps(input))
}
export function* reconcileSceneStructureSteps({
  nodes,
  levelIds,
  mintId,
  previousNodes,
  extractedRoomsByLevel,
  floorPreviewCacheByLevel,
}: SceneStructureInput): Generator<void, SceneStructureResult> {
  // Legacy support and opening reconciliation share the same draft identity.
  // Index that plain draft for the duration of the plan and keep the index in
  // sync with each write. Never return a proxy or a stale index to the loader.
  // Nothing writes into a scene that is being planned, whoever holds it: every write is an edit.
  const plain = !hasNodeQueries(nodes)
  const base = plain ? yield* indexNodeRecordSteps(nodes, () => true) : nodes
  const edits = editRecord(base)
  const draft = plain ? yield* copyRecord(nodes) : edits
  const release = plain ? mirrorEdits(draft, edits) : undefined
  function write(id: string, node?: AnyNode) {
    if (node) edits[id] = node
    else delete edits[id]
    if (!plain) return
    if (node) draft[id] = node
    else delete draft[id]
  }
  const events: StructureEvent[] = []
  const levelMetrics: LevelStructureMetrics[] = []
  const openingIndex = createFloorOpeningIndex(base)
  const levels =
    levelIds && previousNodes
      ? changedRoomFloors(previousNodes, base, levelIds)
      : new Set(levelIds ?? queryNodes(base, { type: 'level' }).map((n) => n.id))
  const elevations = getLevelElevations(base)
  const topDown = (ids: Set<string>) =>
    [...ids].sort(
      (a, b) =>
        (elevations.get(b)?.ordinal ?? 0) - (elevations.get(a)?.ordinal ?? 0) || a.localeCompare(b),
    )
  const reconcileLevel = function* (levelId: string) {
    yield
    if (!elevations.has(levelId)) return
    const children = levelChildren(draft, levelId)
    const previousChildren = previousNodes ? levelChildren(previousNodes, levelId) : []
    const plates = children.filter((node) => isNativeSlab(node))
    // A retired plate may have merged into another automatic carrier without losing floor intent.
    const carried = new Set(
      plates.flatMap((plate) =>
        plate.boundary === 'auto' ? surfaceIntentZoneIds(plate, plates) : [],
      ),
    )
    for (const surface of previousChildren) {
      if (
        !isOpeningSurface(surface) ||
        surface.boundary !== 'auto' ||
        // A storey may be settled twice: what the first time took away nobody asked to be gone.
        nodes[surface.id]
      )
        continue
      // The rooms it was the floor or ceiling of: a porch on a plate of its own keeps its floor.
      for (const id of surfaceIntentZoneIds(surface, plates)) {
        if (isNativeSlab(surface) && carried.has(id)) continue
        const zone = id ? draft[id] : undefined
        if (zone?.type === 'zone')
          write(zone.id, {
            ...zone,
            [isNativeSlab(surface) ? 'hasFloor' : 'hasCeiling']: false,
          })
      }
    }
    let floorPreviewCache = floorPreviewCacheByLevel?.get(levelId)
    if (floorPreviewCacheByLevel && !floorPreviewCache) {
      floorPreviewCache = { polygons: new Map() }
      floorPreviewCacheByLevel.set(levelId, floorPreviewCache)
    }
    const structure = yield* reconcileLevelStructureSteps({
      levelId,
      nodes: draft,
      mintId,
      previousNodes,
      openingIndex,
      extractedRooms: extractedRoomsByLevel?.get(levelId),
      floorPreviewCache,
    })
    levelMetrics.push(structure.metrics)
    for (const patch of structure.patches) {
      yield
      applyPatch(draft, patch, write)
    }
    events.push(...structure.events)
  }
  for (const levelId of topDown(levels)) yield* reconcileLevel(levelId)
  // Wall extraction can replace a room or change its outline. The new outlines
  // now describe every upper section, independent of which walls settled first.
  const flipped = changedRoomFloors(base, draft)
  if (supportInputsChanged(base, edits)) {
    const supportClasses = new Map(
      queryNodes<SlabNode>(nodes, { type: 'slab' })
        .filter(nativeRecord)
        .flatMap((node) =>
          node.plateRole === 'base'
            ? [[node.id, floorFootprintSupportClass(nodes, node)] as const]
            : [],
        ),
    )
    for (const node of queryNodes<SlabNode>(draft, { type: 'slab' }).filter(nativeRecord))
      if (
        node.plateRole === 'base' &&
        node.parentId &&
        floorFootprintSupportClass(draft, node) !==
          (supportClasses.get(node.id) ?? 'ground-bearing')
      )
        flipped.add(node.parentId)
  }
  for (const id of [...flipped]) {
    const lower = getLevelBelow(id, draft)
    if (lower) flipped.add(lower.id)
  }
  for (const id of topDown(flipped)) {
    levels.add(id)
    yield* reconcileLevel(id)
  }
  // The openings a stair or a lift holds as a person drew them. The drawn shape is the truth: each
  // hand-drawn surface it reaches is cut again from it, whatever the surface was cut by before.
  const drawn = queryNodes<FloorOpeningNode>(draft, { type: 'floor-opening' }).filter(
    (node) =>
      (node.source === 'stair' || node.source === 'elevator') &&
      !!node.ownerId &&
      isDrawnOwnedOpening(node),
  )
  const drawnIds = new Set<string>(drawn.map((node) => node.id))
  const legacyCutsBySurface = new Map<
    string,
    Map<
      string,
      { hole: [number, number][]; metadata: { source: 'floor-opening'; openingId: string } }
    >
  >()
  for (const node of queryNodes<FloorOpeningNode>(draft, { type: 'floor-opening' })) {
    for (const surfaceId of Object.keys({
      ...node.legacyPlateCuts,
      ...node.legacyCeilingCuts,
    })) {
      const host = draft[surfaceId]
      if (!isOpeningSurface(host) || host.boundary === 'auto') continue
      for (const hole of openingRings(host, node, draft)) {
        const byPolygon = legacyCutsBySurface.get(surfaceId) ?? new Map()
        const key = JSON.stringify(hole)
        const existing = byPolygon.get(key)
        if (!existing || node.id < existing.metadata.openingId)
          byPolygon.set(key, { hole, metadata: { source: 'floor-opening', openingId: node.id } })
        legacyCutsBySurface.set(surfaceId, byPolygon)
      }
    }
  }
  for (const levelId of levels) {
    for (const surface of queryNodes(draft, { type: ['slab', 'ceiling'], parentId: levelId })) {
      if (!isOpeningSurface(surface) || surface.boundary === 'auto' || surface.parentId !== levelId)
        continue
      const desired = [...(legacyCutsBySurface.get(surface.id)?.values() ?? [])]
      // By id, as a saved scene comes back: here the nodes are in the order they were made in.
      if (levelIds)
        desired.sort(({ metadata: a }, { metadata: b }) => a.openingId.localeCompare(b.openingId))
      const reaching = openingsForSurface(
        draft,
        levelId,
        isNativeSlab(surface) ? 'floor' : 'ceiling',
        openingIndex,
      ).filter((opening) => opening.source === 'room' || drawnIds.has(opening.id))
      if (
        desired.length === 0 &&
        reaching.length === 0 &&
        !surface.holeMetadata?.some((metadata) => metadata?.source === 'floor-opening')
      )
        continue
      // One cut per owner: a storey's floor and the one above can hold the same void twice.
      const cutsByOwner = new Map<string, SurfaceCut[]>()
      const ownerOfOpening = new Map<string, string>()
      for (const opening of reaching) {
        // A room section can surround an island. Each simple part must remain a separate cut.
        if (opening.source === 'room') {
          const parts = intersection(opening.polygon, surface.polygon)
          cutsByOwner.set(
            opening.id,
            parts.map((part) => ({
              hole: part.outer,
              metadata: { source: 'floor-opening', openingId: opening.id },
            })),
          )
          continue
        }
        const owner = `${opening.source}:${opening.ownerId}`
        ownerOfOpening.set(opening.id, owner)
        if (cutsByOwner.has(owner)) continue
        const shapes = reaching.filter(
          (other) => other.source === opening.source && other.ownerId === opening.ownerId,
        )
        // The hole names the opening of its own level first: that is the one a click reshapes.
        const named = shapes.find((other) => other.parentId === levelId) ?? opening
        const rings = shapes.flatMap((other) => openingRings(surface, other, draft))
        cutsByOwner.set(
          owner,
          intersection(rings.length === 1 ? rings[0]! : union(rings), surface.polygon).map(
            (part) => ({
              hole: part.outer,
              metadata: { source: 'floor-opening', openingId: named.id },
            }),
          ),
        )
      }
      const retained = (surface.holes ?? []).flatMap((hole, index): SurfaceCut[] => {
        const metadata = surface.holeMetadata?.[index]
        if (metadata?.source !== 'floor-opening')
          return [{ hole, metadata: metadata ?? { source: 'manual' as const } }]
        const opening = metadata.openingId ? draft[metadata.openingId] : undefined
        // An owner's cut map is complete: a surface it no longer names must heal.
        if (
          opening?.type !== 'floor-opening' ||
          opening.legacyPlateCuts ||
          opening.legacyCeilingCuts
        )
          return []
        if (!drawnIds.has(opening.id)) return [{ hole, metadata }]
        // Its owner's whole cut stands where the first of its holes stood.
        const owner = ownerOfOpening.get(opening.id)
        const cuts = owner && cutsByOwner.get(owner)
        if (!owner || !cuts) return []
        cutsByOwner.delete(owner)
        return cuts
      })
      for (const cuts of cutsByOwner.values()) retained.push(...cuts)
      const holes = [...retained, ...desired]
      if (
        !areSemanticValuesEqual(
          [surface.holes ?? [], surface.holeMetadata ?? []],
          [holes.map((entry) => entry.hole), holes.map((entry) => entry.metadata)],
        )
      )
        write(surface.id, {
          ...surface,
          holes: holes.map((entry) => entry.hole),
          holeMetadata: holes.map((entry) => entry.metadata),
        })
    }
  }
  for (const { id, data } of shaftUpdates(draft, previousNodes))
    write(id, { ...draft[id], ...data } as AnyNode)
  const patches: NodePatch[] = []
  for (const id of [...recordEdits(edits)!.keys()].sort()) {
    yield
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
      if (beforeVal !== value && !areSemanticValuesEqual(beforeVal, value)) data[key] = value
    }
    if (Object.keys(data).length)
      patches.push({ op: 'update', id: after.id, data: data as Partial<AnyNode> })
    else write(id, before)
  }
  release?.()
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
 * Returns whether the structure kernel can derive an automatic ceiling for `zone`
 * (`hasCeiling !== false` and enclosing walls form a room face).
 */
export function canDeriveRoomCeiling(nodes: SceneNodes, zone: ZoneNode): boolean {
  if (zone.hasCeiling === false || !zone.parentId || zone.polygon.length < 3) return false
  let scratchSeq = 0
  const reconciled = reconcileSceneStructure({
    nodes,
    levelIds: [zone.parentId],
    mintId: (kind) => `${kind}_scratch_${scratchSeq++}`,
  })
  return queryNodes(reconciled.nodes, { type: 'ceiling' }).some(
    (node) => node.type === 'ceiling' && node.zoneId === zone.id,
  )
}
