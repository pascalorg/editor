import { verticalLevelIndexes } from '../../intent/level-index'
import { isDeckSlab } from '../../lib/deck-framing'
import { liftedManualSlab } from '../../lib/floor-construction-lift'
import { resolveLevelId } from '../../lib/node-ancestry'
import { isFloorPlate } from '../../lib/plate-surface'
import { difference } from '../../lib/polygon-boolean'
import {
  getRenderableSlabPolygon,
  type PreparedSlabPolygonContext,
  prepareSlabPolygonContext,
  scopeSlabPolygonContext,
  slabPolygonContextChanges,
  slabUsesRenderedPolygon,
} from '../../lib/slab-polygon'
import {
  isLevelAtSiteDatum,
  isLevelBaseConsumer,
  levelBaseElevationAt,
} from '../../lib/terrain-support'
import { capabilityOf, nodeRegistry } from '../../registry/registry'
import { roomBoundaryKinds, roomBoundaryMode } from '../../registry/room-boundaries'
import { queryNodes } from '../../runtime/node-queries'
import type { AnyNode, AnyNodeId, LevelNode, SlabNode, WallNode, ZoneNode } from '../../schema'
import { isNativeSlab, isNativeStair, isNativeWall } from '../../schema/element-base-kinds'
import { getLevelBelow, getLevelElevations } from '../../services/storey'
import useLiveTerrain from '../../store/use-live-terrain'
import useScene from '../../store/use-scene'
import { hasSlabSlope, normalizeSlabSlopeDirection } from '../../systems/slab/slab-slope'
import { DEFAULT_WALL_THICKNESS } from '../../systems/wall/wall-footprint'

function slabSlopeEffectiveChanged(a: SlabNode, b: SlabNode): boolean {
  const aSloped = hasSlabSlope(a)
  const bSloped = hasSlabSlope(b)
  if (aSloped !== bSloped) return true
  if (!aSloped || !bSloped) return false
  return (
    normalizeSlabSlopeDirection(a.slope!.direction) !==
      normalizeSlabSlopeDirection(b.slope!.direction) ||
    Math.abs(a.slope!.pitch - b.slope!.pitch) > 1e-9
  )
}

import { getFloorPlacedFootprints } from './floor-placed-elevation'
import { gridChanged, gridInputs, gridOf } from './grid-inputs'
import {
  itemOverlapsPolygon,
  spatialGridManager,
  wallOverlapsPolygon,
} from './spatial-grid-manager'
import { GROUND_SUPPORT_ID } from './support-host-id'

export {
  findLevelAncestorId,
  resolveBuildingForLevel,
  resolveLevelId,
} from '../../lib/node-ancestry'

// Call this once at app initialization. Returns an unsubscribe function that
// detaches the scene-store listener (useful when the editor is unmounted so
// the spatial grid singleton does not hold stale references to old scenes).
export function initSpatialGridSync(): () => void {
  const store = useScene
  // 1. Initial sync - process all existing nodes
  const state = store.document.retainedView()
  const syncBatch = (
    nodes: Record<string, AnyNode>,
    previous: Record<string, AnyNode>,
    ids: Iterable<string>,
  ) => {
    const items: AnyNode[] = []
    const install = (node: AnyNode) => {
      const before = previous[node.id]
      const level = resolveLevelId(node, nodes)
      if (before?.type === node.type && resolveLevelId(before, previous) === level)
        spatialGridManager.handleNodeUpdated(node, level)
      else spatialGridManager.handleNodeCreated(node, level)
    }
    for (const id of ids) {
      const before = previous[id],
        after = nodes[id]
      if (
        before &&
        (before.type !== after?.type ||
          resolveLevelId(before, previous) !== resolveLevelId(after, nodes))
      )
        spatialGridManager.handleNodeDeleted(id, before.type, resolveLevelId(before, previous))
      if (after?.type === 'item') items.push(after)
      else if (after) install(after)
    }
    // Dictionary order is independent of ancestry, even within a closed packet.
    for (const item of items) install(item)
  }
  syncBatch(
    state.nodes,
    {},
    queryNodes(state.nodes, { type: gridInputs().indexed }).map((node) => node.id),
  )

  // 2. Then subscribe to future changes
  const markDirty = (id: AnyNodeId) => store.getState().markDirty(id)
  const preparedContextsByLevel = new Map<string, PreparedSlabPolygonContext>()

  // Staged writes are visible to later settlers. Rebuild once on rollback, even if
  // a listener threw halfway through a batch or an item changed hosts twice.
  const restoreGrid = () => {
    const { nodes } = store.document.retainedView()
    preparedContextsByLevel.clear()
    spatialGridManager.clear()
    syncBatch(
      nodes,
      {},
      queryNodes(nodes, { type: gridInputs().indexed }).map((node) => node.id),
    )
  }

  // Subscribe to all changes
  const unsubscribeScene = store.subscribeChanges((state, prevState, changedIds) => {
    if (state.nodes === prevState.nodes) return
    store.document.onRollback(restoreGrid)
    spatialGridManager.syncObstacles(state.nodes, changedIds)
    if (store.document.isPublishingBatch) {
      // A packet contains complete groups. Previously published hosts already have
      // their support closure, and the loader marks new geometry dirty once.
      syncBatch(state.nodes, prevState.nodes, changedIds)
      preparedContextsByLevel.clear()
      return
    }
    // A bulk slab change (scene load/reload, paste, import) used to run
    // markNodesOverlappingSlab per slab — two full node scans each, O(slabs ×
    // nodes). Above the threshold, dirty every possible slab dependent once (a
    // superset of the per-slab result) and skip the per-slab scans below.
    const bulkSlabs =
      countBulkSlabChanges(state.nodes, prevState.nodes, changedIds) >= BULK_SLAB_CHANGE_THRESHOLD
    if (bulkSlabs) markAllSlabDependents(state.nodes, markDirty)
    const changedSlabContextLevels = new Set<string>()
    const changedRoomSupportLevels = new Set<string>()
    const changedRoomBoundaryWallIds = new Set<AnyNodeId>()
    const changedRoomPolygonsByLevel = new Map<
      string,
      Array<{
        polygon: [number, number][]
        minX: number
        maxX: number
        minZ: number
        maxZ: number
      }>
    >()
    const recordRoomZone = (zone: ZoneNode, nodesRecord: Record<string, AnyNode>) => {
      for (const wallId of zone.boundaryWallIds ?? []) {
        changedRoomBoundaryWallIds.add(wallId as AnyNodeId)
      }
      if (zone.polygon.length < 3) return
      const levelId = resolveLevelId(zone, nodesRecord)
      let minX = Number.POSITIVE_INFINITY
      let maxX = Number.NEGATIVE_INFINITY
      let minZ = Number.POSITIVE_INFINITY
      let maxZ = Number.NEGATIVE_INFINITY
      for (const [x, z] of zone.polygon) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (z < minZ) minZ = z
        if (z > maxZ) maxZ = z
      }
      let list = changedRoomPolygonsByLevel.get(levelId)
      if (!list) {
        list = []
        changedRoomPolygonsByLevel.set(levelId, list)
      }
      list.push({ polygon: zone.polygon, minX, maxX, minZ, maxZ })
    }
    const checkSlabContext = (id: string) => {
      const previous = prevState.nodes[id as AnyNodeId]
      const next = state.nodes[id as AnyNodeId]
      if (previous === next) return
      const boundaryChanged = gridChanged(previous, next, 'outline')
      const beforeRoom = previous?.type === 'zone' ? previous : undefined
      const afterRoom = next?.type === 'zone' ? next : undefined
      const roomChanged =
        gridChanged(previous, next, 'room') ||
        beforeRoom?.floor?.elevation !== afterRoom?.floor?.elevation
      if (
        roomChanged &&
        (roomBoundaryMode(previous) === 'line' || roomBoundaryMode(next) === 'line')
      ) {
        if (previous) changedRoomSupportLevels.add(resolveLevelId(previous, prevState.nodes))
        if (next) changedRoomSupportLevels.add(resolveLevelId(next, state.nodes))
      } else if (
        !roomChanged &&
        beforeRoom &&
        afterRoom &&
        beforeRoom.boundaryWallIds !== afterRoom.boundaryWallIds
      ) {
        // Only the boundary list changed (room detection re-lists a room's walls when one of
        // them moves): a wall that stays on it bounds the same room as before, so only walls
        // joining or leaving it are dirty. Re-dirtying the whole list and every wall the
        // unchanged polygon touches rebuilt most of a house's walls after a one-wall move.
        const before = new Set(beforeRoom.boundaryWallIds ?? [])
        const after = new Set(afterRoom.boundaryWallIds ?? [])
        for (const id of before) if (!after.has(id)) changedRoomBoundaryWallIds.add(id as AnyNodeId)
        for (const id of after) if (!before.has(id)) changedRoomBoundaryWallIds.add(id as AnyNodeId)
      } else if (roomChanged) {
        if (beforeRoom) recordRoomZone(beforeRoom, prevState.nodes)
        if (
          afterRoom &&
          (!beforeRoom ||
            afterRoom.polygon !== beforeRoom.polygon ||
            afterRoom.parentId !== beforeRoom.parentId ||
            afterRoom.boundaryWallIds !== beforeRoom.boundaryWallIds)
        ) {
          recordRoomZone(afterRoom, state.nodes)
        }
      }
      if (!boundaryChanged) return
      if (previous) changedSlabContextLevels.add(resolveLevelId(previous, prevState.nodes))
      if (next) changedSlabContextLevels.add(resolveLevelId(next, state.nodes))
    }

    for (const id of changedIds) checkSlabContext(id)

    for (const wallId of changedRoomBoundaryWallIds) {
      if (roomBoundaryMode(state.nodes[wallId]) === 'body') markDirty(wallId)
    }

    if (changedRoomSupportLevels.size || changedRoomPolygonsByLevel.size) {
      const affectedRoomLevels = new Set([
        ...changedRoomSupportLevels,
        ...changedRoomPolygonsByLevel.keys(),
      ])
      // Whatever a room ends at with its body, a plugin's partition as much as a wall. One whose
      // shape comes from a file, a script or a mesh has no line to read.
      const type = roomBoundaryKinds('body')
      const bodies = (where: { parentId?: string } = {}) =>
        queryNodes<WallNode>(state.nodes, { type, ...where } as { type: 'wall'[] }).filter(
          (node) => 'start' in node && 'end' in node,
        )
      const hasNonLevel = [...affectedRoomLevels].some(
        (levelId) => state.nodes[levelId as AnyNodeId]?.type !== 'level',
      )
      const wallsToCheck = hasNonLevel
        ? bodies().filter((node) => affectedRoomLevels.has(resolveLevelId(node, state.nodes)))
        : [...affectedRoomLevels].flatMap((parentId) => bodies({ parentId }))
      for (const wall of wallsToCheck) {
        const levelId = resolveLevelId(wall, state.nodes)
        if (changedRoomSupportLevels.has(levelId)) {
          markDirty(wall.id)
          continue
        }
        const polygons = changedRoomPolygonsByLevel.get(levelId)
        if (!polygons) continue
        const thickness = wall.thickness ?? DEFAULT_WALL_THICKNESS
        const pad = thickness + Math.abs(wall.curveOffset ?? 0) + 0.05
        const wallMinX = Math.min(wall.start[0], wall.end[0]) - pad
        const wallMaxX = Math.max(wall.start[0], wall.end[0]) + pad
        const wallMinZ = Math.min(wall.start[1], wall.end[1]) - pad
        const wallMaxZ = Math.max(wall.start[1], wall.end[1]) + pad
        for (const entry of polygons) {
          if (
            wallMaxX < entry.minX ||
            wallMinX > entry.maxX ||
            wallMaxZ < entry.minZ ||
            wallMinZ > entry.maxZ
          ) {
            continue
          }
          if (
            wallOverlapsPolygon(
              {
                start: wall.start,
                end: wall.end,
                curveOffset: wall.curveOffset ?? 0,
                // Small face margin catches walls whose inner face coincides with the room polygon.
                thickness: thickness + 0.02,
                justification: wall.justification,
              },
              entry.polygon,
            )
          ) {
            markDirty(wall.id)
            break
          }
        }
      }
    }

    // Install before removing, as in a batch that replaces a host and its contents.
    for (const adding of [true, false]) {
      const nodes = adding ? state.nodes : prevState.nodes
      const other = adding ? prevState.nodes : state.nodes
      for (const id of changedIds) {
        if (!nodes[id] || other[id]) continue
        // Its storey may have let go of it in the write before the one that deletes it.
        const source = adding || nodes[id].parentId ? nodes : store.nodesBeforeEdit()
        const node = source[id] ?? nodes[id]
        const levelId = resolveLevelId(node, source)
        if (adding) spatialGridManager.handleNodeCreated(node, levelId)
        else spatialGridManager.handleNodeDeleted(id, node.type, levelId)
        if (!bulkSlabs && isNativeSlab(node)) {
          markNodesOverlappingSlab(node, state.nodes, markDirty, source)
          markCoveringDependentsBelow(levelId, state.nodes, markDirty)
        }
        if (node.type === 'zone' && node.floor?.script)
          markNodesOverlappingPolygon(levelId, node.polygon, state.nodes, markDirty)
        if ((node?.type === 'site' ? node : undefined)?.terrain)
          markTerrainSupportDependents(state.nodes, markDirty)
      }
    }

    // Detect updated nodes (items with position/rotation/parentId/side changes, slabs with polygon/elevation changes)
    for (const id of changedIds) {
      const node = state.nodes[id]
      if (!node) continue
      const prev = prevState.nodes[id as AnyNode['id']]
      if (!prev || prev.type !== node.type) continue

      if (gridChanged(prev, node, 'placement')) {
        spatialGridManager.handleNodeUpdated(node, resolveLevelId(node, state.nodes))
        if ('scale' in node && 'scale' in prev && !arraysEqual(node.scale, prev.scale))
          markDirty(node.id)
      }
      if (isNativeSlab(node) && isNativeSlab(prev)) {
        if (!bulkSlabs) {
          markSlabChangeDependents(
            prev as SlabNode,
            node as SlabNode,
            state.nodes,
            markDirty,
            prevState.nodes,
          )
        }
      } else if (node.type === 'zone' && prev.type === node.type) {
        // A room's floor script is the surface what stands on the room rests on.
        if (
          (node.floor?.script || prev.floor?.script) &&
          (node.floor?.script !== prev.floor?.script ||
            node.polygon !== prev.polygon ||
            node.holes !== prev.holes)
        ) {
          const levelId = resolveLevelId(node, state.nodes)
          markNodesOverlappingPolygon(levelId, prev.polygon, state.nodes, markDirty)
          if (node.polygon !== prev.polygon)
            markNodesOverlappingPolygon(levelId, node.polygon, state.nodes, markDirty)
        }
      } else if (node.type === 'level' && prev.type === node.type) {
        if (
          node.height !== prev.height ||
          node.baseElevation !== prev.baseElevation ||
          node.level !== prev.level
        ) {
          markLevelHeightDependents(node as LevelNode, state.nodes, markDirty)
          markLevelHeightDependents(prev as LevelNode, prevState.nodes, markDirty)
        }
      } else if (node.type === 'site' && prev.type === node.type) {
        // Object identity, not deep equality: the store is
        // immutable-by-convention, so a sculpt commit necessarily produces a new
        // `terrain` object and an unrelated site edit (polygon, name) keeps the
        // old one. The same reasoning `terrain-source`'s field cache is keyed on.
        if (node.terrain !== prev.terrain) {
          markTerrainSupportDependents(state.nodes, markDirty)
        }
      }
    }

    // Unchanged slabs can lose an adopted wall band or a sibling seam. Their
    // stored polygons cannot identify objects standing on the former boundary.
    if (changedSlabContextLevels.size === 0) return
    const beforeContext = slabBoundaryContext(
      prevState.nodes,
      changedSlabContextLevels,
      preparedContextsByLevel,
    )
    const afterContext = slabBoundaryContext(state.nodes, changedSlabContextLevels, beforeContext)
    for (const [levelId, context] of afterContext) {
      preparedContextsByLevel.set(levelId, context.prepared)
      const previousContext = beforeContext.get(levelId)
      if (!previousContext || context.slabs.length === 0) continue
      const slabMayChange = slabPolygonContextChanges(previousContext.prepared, context.prepared)
      let consumers: AnyNode[] | undefined
      for (const slab of context.slabs) {
        const previous = prevState.nodes[slab.id]
        if (!isNativeSlab(previous)) continue
        if (
          slab.parentId !== previous.parentId ||
          slab.polygon !== previous.polygon ||
          slab.elevation !== previous.elevation ||
          slabSlopeEffectiveChanged(slab, previous) ||
          slab.holes !== previous.holes
        )
          continue
        if (!slabUsesRenderedPolygon(slab) && !slabUsesRenderedPolygon(previous)) continue
        const constructionChanged =
          slab.recessed !== previous.recessed || slab.thickness !== previous.thickness
        if (!constructionChanged && !slabMayChange(slab)) continue
        const beforePolygon = cachedSlabPolygon(previous, previousContext)
        const afterPolygon = cachedSlabPolygon(slab, context)
        if (
          beforePolygon.length === afterPolygon.length &&
          beforePolygon.every((point, i) => arraysEqual(point, afterPolygon[i]!))
        )
          continue
        // Support only changed in the gained/lost bands, not across the slab interior.
        const changedBands = [
          ...difference(beforePolygon, afterPolygon).map((part) => part.outer),
          ...difference(afterPolygon, beforePolygon).map((part) => part.outer),
        ]
        if (changedBands.length === 0) continue
        consumers ??= levelSupportConsumers(state.nodes, levelId)
        for (const polygon of changedBands) {
          markNodesOverlappingPolygon(levelId, polygon, state.nodes, markDirty, consumers)
        }
      }
    }
  })

  // Live terrain is deliberately not written into `useScene` per dab: doing so
  // would encode the whole field, flood history, and wake every scene subscriber.
  // Reuse the committed-terrain dependency sweep against the transient field
  // instead. Dirty marks coalesce in their Set until the next frame, while an
  // `end` notification also restores every dependent after an abandoned stroke.
  const unsubscribeLiveTerrain = useLiveTerrain.subscribe(() => {
    markTerrainSupportDependents(store.document.retainedView().nodes, markDirty)
  })

  return () => {
    unsubscribeScene()
    unsubscribeLiveTerrain()
  }
}

/**
 * Bulk slab-change guard. A scene load, reload, paste or import changes tens to
 * thousands of slabs in one store write, and scanning every node twice per slab
 * is O(slabs × nodes): a 4,600-slab scene blocked the main thread for ~5 s on
 * every load. When at least this many slabs are added, removed or reshaped in
 * one write, `markAllSlabDependents` dirties every node any slab could affect,
 * once, and the per-slab scans are skipped. The marks are a superset of the
 * per-slab result — and `setScene` marks every node dirty right after `set()`
 * regardless — so load-time behaviour is unchanged; the saving is the scans.
 */
export const BULK_SLAB_CHANGE_THRESHOLD = 32

export function countBulkSlabChanges(
  nodes: Record<string, AnyNode>,
  prevNodes: Record<string, AnyNode>,
  changedIds?: Iterable<string>,
): number {
  let count = 0
  const ids = changedIds ?? new Set([...Object.keys(nodes), ...Object.keys(prevNodes)])
  for (const id of ids) {
    const before = prevNodes[id],
      after = nodes[id]
    if ((isNativeSlab(before) || isNativeSlab(after)) && gridChanged(before, after, 'placement'))
      count++
  }
  return count
}

/**
 * Every node a slab change can dirty, without looking at any slab: walls and
 * ceilings (overlap and covering-below rules), stairs (deck attachment) and
 * level-hosted floor-placed kinds (the generic re-elevation sweep).
 */
export function markAllSlabDependents(
  nodes: Record<string, AnyNode>,
  markDirty: (id: AnyNodeId) => void,
) {
  for (const node of supportCandidates(nodes)) {
    const follows = gridOf(node)?.follows
    if (follows?.includes('covering') || follows?.includes('floor')) {
      markDirty(node.id)
      continue
    }
    const floorPlaced = capabilityOf(node, 'floorPlaced')
    if (!floorPlaced) continue
    if (floorPlaced.applies && !floorPlaced.applies(node)) continue
    const parentId = node.parentId as AnyNodeId | null
    const parent = parentId ? nodes[parentId] : null
    if (parent && parent.type !== 'level') continue
    markDirty(node.id)
  }
}

function arraysEqual(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/**
 * A level's stored height moved: plane-bound walls follow the new plane,
 * stair rise re-derives, and ceilings/fences re-resolve their clamp — mark
 * them all so their systems rebuild. Restacking the level containers alone
 * leaves their geometry stale.
 */
export function markLevelHeightDependents(
  level: LevelNode,
  nodes: Record<string, AnyNode>,
  markDirty: (id: AnyNodeId) => void,
) {
  const elevations = getLevelElevations(nodes)
  const changed = elevations.get(level.id)
  const vertical = verticalLevelIndexes(nodes)
  for (const [id, datum] of elevations) {
    if (datum.buildingId !== changed?.buildingId || datum.ordinal < changed.ordinal) continue
    for (const wallId of vertical.topLevel.get(id) ?? []) markDirty(wallId as AnyNodeId)
  }
  for (const childId of level.children) {
    const child = nodes[childId]
    if (!child) continue
    if (gridOf(child)?.follows?.includes('level')) {
      markDirty(child.id)
    }
  }
}

/**
 * A deck slab's walking surface moved: stairs attached to it via
 * `deckSlabId` derive their rise from that elevation, so their geometry
 * (and rise-derived affordances) must rebuild.
 */
export function markDeckAttachedStairs(
  slabId: string | ((deckId: string) => boolean),
  nodes: Record<string, AnyNode>,
  markDirty: (id: AnyNodeId) => void,
) {
  for (const node of queryNodes(nodes, { type: 'stair' })) {
    if (
      isNativeStair(node) &&
      node.deckSlabId &&
      (typeof slabId === 'function' ? slabId(node.deckSlabId) : node.deckSlabId === slabId)
    ) {
      markDirty(node.id)
    }
  }
}

/**
 * Dirty every consumer of a slab's top or underside. Kept pure so committed
 * scene writes and live handle previews use the same dependency boundary.
 */
export function markSlabChangeDependents(
  previous: SlabNode,
  next: SlabNode,
  nodes: Record<string, AnyNode>,
  markDirty: (id: AnyNodeId) => void,
  previousNodes = nodes,
) {
  const supportChanged =
    next.parentId !== previous.parentId ||
    next.polygon !== previous.polygon ||
    next.elevation !== previous.elevation ||
    slabSlopeEffectiveChanged(next, previous) ||
    next.holes !== previous.holes

  // A slab's surface script is the surface what stands on the slab rests on.
  if (supportChanged || next.surfaceScript !== previous.surfaceScript) {
    markNodesOverlappingSlab(previous, nodes, markDirty, previousNodes)
    markNodesOverlappingSlab(next, nodes, markDirty)
  }
  if (
    liftedManualSlab(nodes, next).elevation !==
      liftedManualSlab(previousNodes, previous).elevation ||
    slabSlopeEffectiveChanged(next, previous) ||
    (next.polygon !== previous.polygon && (hasSlabSlope(next) || hasSlabSlope(previous)))
  ) {
    markDeckAttachedStairs(next.id, nodes, markDirty)
  }
  if (
    (next.plateRole === 'base' || previous.plateRole === 'base') &&
    (next.plateRole !== previous.plateRole ||
      next.floorHeight !== previous.floorHeight ||
      next.referenceFloorElevation !== previous.referenceFloorElevation ||
      next.polygon !== previous.polygon)
  ) {
    const baseLevelId = resolveLevelId(next, nodes)
    if (baseLevelId) {
      markDeckAttachedStairs(
        (deckId) => {
          const deck = nodes[deckId] as Partial<SlabNode> | undefined
          return Boolean(
            deck &&
              !deck.plateRole &&
              !deck.autoFromWalls &&
              resolveLevelId(deck as AnyNode, nodes) === baseLevelId,
          )
        },
        nodes,
        markDirty,
      )
    }
  }
  if (
    supportChanged ||
    next.thickness !== previous.thickness ||
    next.floorHeight !== previous.floorHeight ||
    next.recessed !== previous.recessed
  ) {
    const nextLevelId = resolveLevelId(next, nodes)
    markCoveringDependentsBelow(nextLevelId, nodes, markDirty)
    if (next.parentId !== previous.parentId) {
      const previousLevelId = resolveLevelId(previous, previousNodes)
      if (previousLevelId !== nextLevelId) {
        markCoveringDependentsBelow(previousLevelId, nodes, markDirty)
      }
    }
  }
}

/**
 * The sculpted ground moved: every node the terrain *supports* must re-elevate.
 *
 * The other rules in this file gate on a footprint overlapping the changed
 * surface. Terrain has no such gate — a stroke rewrites a field that spans the
 * whole lot, and the resolver samples it at each node's own XZ — so the sweep is
 * every floor-placed node on a storey at grade, plus every wall whose explicit
 * terrain infill samples that field. During a live stroke it fires per dab, but
 * dirty ids coalesce in a Set until the frame systems consume them; the scene
 * graph itself is still written only once on commit.
 *
 * Without this a sculpt silently desyncs the scene from its own ground. Nothing
 * re-runs `getFloorPlacedElevation`, so the React commit that rebinds a node
 * group's base Y leaves it there: a column that was resting on a hillside drops
 * to the datum and stays buried under the terrain it used to stand on.
 *
 * Gated on `isLevelAtSiteDatum` — the same predicate `terrainSupportLift` uses to
 * decide whether it drapes at all, so the two cannot disagree about which storey
 * is on the ground.
 */
const terrainPlateDependents = new WeakMap<object, Set<string>>()

export function markTerrainSupportDependents(
  nodes: Record<string, AnyNode>,
  markDirty: (id: AnyNodeId) => void,
) {
  const plates = queryNodes(nodes, { type: 'slab' })
    .filter((node) => isNativeSlab(node))
    .filter(
      (node): node is SlabNode =>
        isFloorPlate(node) &&
        !node.recessed &&
        (node.elevation - node.thickness > 1e-4 || node.elevation < -1e-4),
    )
  const previous = terrainPlateDependents.get(nodes) ?? new Set<string>()
  const active = new Set<string>()
  for (const plate of plates) {
    if (
      plate.elevation < -1e-4 ||
      plate.polygon.some(([x, z], i) => {
        const [endX, endZ] = plate.polygon[(i + 1) % plate.polygon.length]!
        const count = Math.max(1, Math.ceil(Math.hypot(endX - x, endZ - z) / 0.25))
        for (let j = 0; j <= count; j++)
          if (
            plate.elevation - plate.thickness >
            levelBaseElevationAt(
              nodes,
              resolveLevelId(plate, nodes),
              x + ((endX - x) * j) / count,
              z + ((endZ - z) * j) / count,
            ) +
              1e-4
          )
            return true
        return false
      })
    )
      active.add(plate.id)
  }
  terrainPlateDependents.set(nodes, active)
  // Retain one sweep of former dependents when a dab closes their last ground gap.
  const affected = plates.filter((plate) => active.has(plate.id) || previous.has(plate.id))
  const gradeLevels = new Map<string, boolean>()
  const isGrade = (levelId: string) => {
    let cached = gradeLevels.get(levelId)
    if (cached === undefined) {
      cached = isLevelAtSiteDatum(nodes, levelId)
      gradeLevels.set(levelId, cached)
    }
    return cached
  }

  for (const node of supportCandidates(nodes)) {
    if (isNativeSlab(node)) {
      // A deck's posts run down to the ground under each, on whatever storey it stands.
      if (isDeckSlab(node, (id) => nodes[id])) {
        markDirty(node.id)
        continue
      }
      const level = nodes[resolveLevelId(node, nodes)]
      if (
        node.plateRole === 'base' &&
        node.foundation?.type === 'solid' &&
        (isGrade(resolveLevelId(node, nodes)) ||
          (level?.type === 'level' ? level : undefined)?.level === 0)
      ) {
        markDirty(node.id)
        continue
      }
      if (
        (node.fillToTerrain === true || (node.elevation > 0 && affected.includes(node))) &&
        isGrade(resolveLevelId(node, nodes))
      )
        markDirty(node.id)
      continue
    }

    if (isNativeWall(node)) {
      if (
        node.supportSlabId !== GROUND_SUPPORT_ID &&
        node.fillToTerrain !== true &&
        !affected.some(
          (plate) => plate.parentId === node.parentId && wallOverlapsPolygon(node, plate.polygon),
        )
      )
        continue
      if (!isGrade(resolveLevelId(node, nodes))) continue
      markDirty(node.id)
      continue
    }

    const floorPlaced = capabilityOf(node, 'floorPlaced')
    if (!floorPlaced) {
      // A kind whose geometry builder resolved its own origin from the ground
      // (`ctx.levelBaseAt`) has that ground baked into its meshes, so it has to
      // rebuild even though nothing about the node changed. This is the
      // invalidation half of the builder seam: without it a fence keeps the
      // hillside it was built on and floats after the next stroke. Kinds that
      // are `floorPlaced` need no entry here — the sweep below already covers
      // them, through a mesh transform rather than a rebuild.
      if (isLevelBaseConsumer(node.type) && isGrade(resolveLevelId(node, nodes))) {
        markDirty(node.id)
      }
      continue
    }
    if (floorPlaced.applies && !floorPlaced.applies(node)) continue
    // Items hosted on a shelf or table inherit Y from the parent group; only
    // level-parented nodes read the ground. Mirrors the resolver's own gate.
    const parentId = node.parentId as AnyNodeId | null
    const parent = parentId ? nodes[parentId] : null
    if (parent && parent.type !== 'level') continue
    if (!isGrade(resolveLevelId(node, nodes))) continue
    markDirty(node.id)
  }
}

/**
 * A slab on `slabLevelId` was created/deleted or changed shape/placement:
 * the covering bound (slab underside) over the level BELOW moved, so that
 * level's plane-bound walls and clamped ceilings must rebuild. So must the ceilings of its own.
 */
export function markCoveringDependentsBelow(
  slabLevelId: string,
  nodes: Record<string, AnyNode>,
  markDirty: (id: AnyNodeId) => void,
) {
  for (const id of verticalLevelIndexes(nodes).topLevel.get(slabLevelId) ?? []) {
    if (isNativeWall(nodes[id])) markDirty(id as AnyNodeId)
  }
  // The storey's own base plates carry the plane its ceilings hang under.
  const hangingOn = (parentId: string) =>
    queryNodes(nodes, { type: gridInputs().hanging, parentId })
  for (const { id } of hangingOn(slabLevelId)) markDirty(id)
  const below = getLevelBelow(slabLevelId, nodes)
  if (!below) return
  for (const childId of below.children) {
    const child = nodes[childId]
    if (child && gridOf(child)?.follows?.includes('covering')) {
      markDirty(child.id)
    }
  }
  // Through a void a ceiling of a given height may reach up from any storey further down.
  for (let level = getLevelBelow(below.id, nodes); level; level = getLevelBelow(level.id, nodes))
    for (const node of hangingOn(level.id))
      if ('height' in node && node.height != null) markDirty(node.id)
}

function renderableSlabPolygon(slab: SlabNode, nodes: Record<string, AnyNode>) {
  if (!slabUsesRenderedPolygon(slab)) return slab.polygon
  const slabLevelId = resolveLevelId(slab, nodes)
  const levelWalls: WallNode[] = []
  const siblingSlabs: SlabNode[] = []
  const candidates =
    nodes[slabLevelId]?.type === 'level'
      ? queryNodes(nodes, { type: ['wall', 'slab'], parentId: slabLevelId })
      : queryNodes(nodes, { type: ['wall', 'slab'] })
  for (const node of candidates) {
    if (isNativeWall(node) && resolveLevelId(node, nodes) === slabLevelId) {
      levelWalls.push(node as WallNode)
    } else if (
      isNativeSlab(node) &&
      node.id !== slab.id &&
      resolveLevelId(node, nodes) === slabLevelId
    ) {
      siblingSlabs.push(node as SlabNode)
    }
  }
  const prepared = prepareSlabPolygonContext({ walls: levelWalls, siblingSlabs })
  return getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, prepared))
}

/**
 * Mark all floor items and walls that may be affected by a slab change as dirty.
 */
function markNodesOverlappingSlab(
  slab: SlabNode,
  nodes: Record<string, AnyNode>,
  markDirty: (id: AnyNodeId) => void,
  contextNodes = nodes,
) {
  if (slab.polygon.length < 3) return
  const slabLevelId = resolveLevelId(slab, contextNodes)
  const renderedPolygon = renderableSlabPolygon(slab, contextNodes)

  markNodesOverlappingPolygon(slabLevelId, renderedPolygon, nodes, markDirty)
}

function markNodesOverlappingPolygon(
  slabLevelId: string,
  renderedPolygon: [number, number][],
  nodes: Record<string, AnyNode>,
  markDirty: (id: AnyNodeId) => void,
  candidates: Iterable<AnyNode> = levelSupportConsumers(nodes, slabLevelId),
) {
  if (renderedPolygon.length < 3) return
  let polyMinX = Infinity
  let polyMaxX = -Infinity
  let polyMinZ = Infinity
  let polyMaxZ = -Infinity
  for (let i = 0; i < renderedPolygon.length; i++) {
    const pt = renderedPolygon[i]!
    if (pt[0] < polyMinX) polyMinX = pt[0]
    if (pt[0] > polyMaxX) polyMaxX = pt[0]
    if (pt[1] < polyMinZ) polyMinZ = pt[1]
    if (pt[1] > polyMaxZ) polyMaxZ = pt[1]
  }
  for (const node of candidates) {
    if (isNativeWall(node)) {
      const wall = node as WallNode
      if (resolveLevelId(node, nodes) !== slabLevelId) continue
      const pad = Math.abs(wall.curveOffset ?? 0) + (wall.thickness ?? 0.2) + 0.05
      if (
        Math.max(wall.start[0], wall.end[0]) + pad < polyMinX ||
        Math.min(wall.start[0], wall.end[0]) - pad > polyMaxX ||
        Math.max(wall.start[1], wall.end[1]) + pad < polyMinZ ||
        Math.min(wall.start[1], wall.end[1]) - pad > polyMaxZ
      ) {
        continue
      }
      if (
        wallOverlapsPolygon(
          {
            start: wall.start,
            end: wall.end,
            curveOffset: wall.curveOffset ?? 0,
            thickness: wall.thickness,
            justification: wall.justification,
          },
          renderedPolygon,
        )
      ) {
        markDirty(node.id)
      }
      continue
    }
    // Generic floor-placed sweep: any registry kind that opts in via
    // `capabilities.floorPlaced` (item / shelf / column / spawn / …)
    // re-elevates through `<FloorElevationSystem>` when a slab below
    // changes. We dirty-mark when the kind's footprint overlaps the
    // changed slab so the system picks it up next frame.
    const floorPlaced = capabilityOf(node, 'floorPlaced')
    if (!floorPlaced) continue
    if (floorPlaced.applies && !floorPlaced.applies(node)) continue
    const parentId = node.parentId as AnyNodeId | null
    const parent = parentId ? nodes[parentId] : null
    if (parent && parent.type !== 'level') continue
    if (resolveLevelId(node, nodes) !== slabLevelId) continue
    const position = (node as { position?: [number, number, number] }).position
    if (!position) continue
    for (const footprint of getFloorPlacedFootprints(floorPlaced, node, { nodes })) {
      const pos = footprint.position ?? position
      const reach = Math.hypot(footprint.dimensions[0], footprint.dimensions[2]) * 0.5 + 0.02
      if (
        pos[0] + reach < polyMinX ||
        pos[0] - reach > polyMaxX ||
        pos[2] + reach < polyMinZ ||
        pos[2] - reach > polyMaxZ
      ) {
        continue
      }
      if (
        itemOverlapsPolygon(pos, footprint.dimensions, footprint.rotation, renderedPolygon, 0.01)
      ) {
        markDirty(node.id)
        break
      }
    }
  }
}

type SlabBoundaryContext = {
  walls: WallNode[]
  slabs: SlabNode[]
  prepared: PreparedSlabPolygonContext
  polygons: Map<string, [number, number][]>
}

function slabBoundaryContext(
  nodes: Record<string, AnyNode>,
  levels: Set<string>,
  previousPrepared?: Map<string, PreparedSlabPolygonContext | SlabBoundaryContext>,
) {
  const contexts = new Map<string, SlabBoundaryContext>()
  const hasNonLevel = [...levels].some((levelId) => nodes[levelId]?.type !== 'level')
  const rawByLevel = new Map<string, { walls: WallNode[]; slabs: SlabNode[] }>()
  for (const levelId of levels) rawByLevel.set(levelId, { walls: [], slabs: [] })
  if (hasNonLevel) {
    for (const node of queryNodes(nodes, { type: ['wall', 'slab'] })) {
      if (!isNativeWall(node) && !isNativeSlab(node)) continue
      const levelId = resolveLevelId(node, nodes)
      const bucket = rawByLevel.get(levelId)
      if (!bucket) continue
      if (isNativeWall(node)) bucket.walls.push(node)
      else bucket.slabs.push(node)
    }
  } else {
    for (const levelId of levels) {
      const bucket = rawByLevel.get(levelId)!
      for (const node of queryNodes(nodes, { type: ['wall', 'slab'], parentId: levelId })) {
        if (isNativeWall(node)) bucket.walls.push(node)
        else if (isNativeSlab(node)) bucket.slabs.push(node)
      }
    }
  }
  for (const [levelId, { walls, slabs }] of rawByLevel) {
    const prevEntry = previousPrepared?.get(levelId)
    const prev = prevEntry && 'prepared' in prevEntry ? prevEntry.prepared : prevEntry
    const prepared = prepareSlabPolygonContext({ walls, siblingSlabs: slabs }, prev)
    contexts.set(levelId, { walls, slabs, prepared, polygons: new Map() })
  }
  return contexts
}

function cachedSlabPolygon(slab: SlabNode, context: SlabBoundaryContext) {
  let polygon = context.polygons.get(slab.id)
  if (!polygon) {
    polygon = getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, context.prepared))
    context.polygons.set(slab.id, polygon)
  }
  return polygon
}

function levelSupportConsumers(nodes: Record<string, AnyNode>, levelId: string) {
  return queryNodes(nodes, {
    type: gridInputs().consumers,
    parentId: nodes[levelId]?.type === 'level' ? levelId : undefined,
  })
}

function supportCandidates(nodes: Record<string, AnyNode>) {
  const kinds = new Set(gridInputs().support)
  // Geometry may start sampling terrain long after plugin registration.
  for (const [kind] of nodeRegistry.kindEntries()) if (isLevelBaseConsumer(kind)) kinds.add(kind)
  return queryNodes(nodes, { type: [...kinds] })
}
