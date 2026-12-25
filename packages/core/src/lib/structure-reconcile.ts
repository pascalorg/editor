import { copyRecord, finishSteps } from '../ingress/steps'
import { levelBoundaries } from '../intent/graph'
import {
  hasNodeQueries,
  indexNodeRecordSteps,
  queryNodes,
  registerNodeQueries,
} from '../runtime/node-queries'
import { editRecord, recordEdits } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId, FloorOpeningNode, SurfaceHoleMetadata } from '../schema'
import { hasNativeTrait, isNativeSlab } from '../schema/element-base-kinds'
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

function supportInputsChanged(before: SceneNodes, after: SceneNodes) {
  for (const id of recordEdits(after)?.keys() ??
    new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[id],
      next = after[id]
    if (old === next) continue
    if (hasNativeTrait(old, 'polygon') || hasNativeTrait(next, 'polygon')) {
      if (!hasNativeTrait(old, 'polygon') || !hasNativeTrait(next, 'polygon')) return true
      if (old.plateRole === 'base' || next.plateRole === 'base') {
        if (old.plateRole !== next.plateRole) return true
        if (
          old.parentId !== next.parentId ||
          !areSemanticValuesEqual(
            [old.polygon, old.holes, old.zoneIds],
            [next.polygon, next.holes, next.zoneIds],
          )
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
  const plain = !hasNodeQueries(nodes)
  const base = plain ? yield* indexNodeRecordSteps(nodes) : nodes
  const edits = editRecord(base)
  const draft = plain ? yield* copyRecord(nodes) : edits
  const release = plain
    ? registerNodeQueries(draft, (where) => queryNodes(edits, where))
    : undefined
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
  // Reconcile covering slabs before the ceilings on the level below them.
  const levels = [
    ...new Set(levelIds ?? queryNodes(base, { type: 'level' }).map((node) => node.id)),
  ].sort(
    (a, b) =>
      (nodes[b]?.type === 'level' ? nodes[b].level : 0) -
        (nodes[a]?.type === 'level' ? nodes[a].level : 0) || (a < b ? -1 : a > b ? 1 : 0),
  )
  const reconcileLevel = function* (levelId: string) {
    yield
    if (draft[levelId]?.type !== 'level') return
    const children = levelChildren(draft, levelId)
    const previousChildren = previousNodes ? levelChildren(previousNodes, levelId) : []
    const plates = children.filter((node) => hasNativeTrait(node, 'polygon'))
    for (const surface of previousChildren) {
      if (
        (surface.type !== 'ceiling' && !hasNativeTrait(surface, 'polygon')) ||
        surface.boundary !== 'auto' ||
        // A storey may be settled twice: what the first time took away nobody asked to be gone.
        nodes[surface.id]
      )
        continue
      // The rooms it was the floor or ceiling of: a porch on a plate of its own keeps its floor.
      for (const id of surfaceIntentZoneIds(surface, plates)) {
        const zone = id ? draft[id] : undefined
        if (zone?.type === 'zone')
          write(zone.id, {
            ...zone,
            [surface.type === 'ceiling' ? 'hasCeiling' : 'hasFloor']: false,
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
  for (const levelId of levels) yield* reconcileLevel(levelId)
  const flipped = new Set<string | null>()
  if (supportInputsChanged(nodes, edits)) {
    const supportClasses = new Map(
      queryNodes(nodes, { type: 'slab' })
        .filter(isNativeSlab)
        .flatMap((node) =>
          node.plateRole === 'base'
            ? [[node.id, floorFootprintSupportClass(nodes, node)] as const]
            : [],
        ),
    )
    for (const node of queryNodes(draft, { type: 'slab' }).filter(isNativeSlab))
      if (
        hasNativeTrait(node, 'polygon') &&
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
    for (const levelId of levels) if (flipped.has(levelId)) yield* reconcileLevel(levelId)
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
  const drawnIndex = drawn.length ? createFloorOpeningIndex(draft) : undefined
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
        (!hasNativeTrait(surface, 'polygon') && surface.type !== 'ceiling') ||
        surface.boundary === 'auto' ||
        surface.parentId !== levelId
      )
        continue
      const desired = [...(legacyCutsBySurface.get(surface.id)?.values() ?? [])]
      const reaching = drawnIndex
        ? openingsForSurface(
            draft,
            levelId,
            hasNativeTrait(surface, 'polygon') ? 'floor' : 'ceiling',
            drawnIndex,
          ).filter((opening) => drawnIds.has(opening.id))
        : []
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
        const owner = `${opening.source}:${opening.ownerId}`
        ownerOfOpening.set(opening.id, owner)
        if (cutsByOwner.has(owner)) continue
        const shapes = reaching.filter(
          (other) => other.source === opening.source && other.ownerId === opening.ownerId,
        )
        // The hole names the opening of its own level first: that is the one a click reshapes.
        const named = shapes.find((other) => other.parentId === levelId) ?? opening
        cutsByOwner.set(
          owner,
          intersection(
            shapes.length > 1 ? union(shapes.map((other) => other.polygon)) : opening.polygon,
            surface.polygon,
          ).map((part) => ({
            hole: part.outer,
            metadata: { source: 'floor-opening', openingId: named.id },
          })),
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
