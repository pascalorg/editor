import { liftedManualSlab } from '../../lib/floor-construction-lift'
import {
  getPinnedSlopedOriginCap,
  getSlabMinElevationForFootprint,
  getSlabSupportElevationForFootprint,
  pointInSolidSlab,
  selectSlabSupportForItem,
  shouldIgnoreCompetingOriginSlab,
  slabSupportsItemFootprint,
} from '../../lib/item-slab-support'
import { resolveLevelId as resolveNodeLevelId } from '../../lib/node-ancestry'
import { PlanBoundsIndex, polygonBounds } from '../../lib/plan-bounds-index'
import { type PlanAabb, planFootprintAABB, planFootprintCorners } from '../../lib/plan-footprint'
import {
  getRenderableSlabPolygon,
  type PreparedSlabPolygonContext,
  prepareSlabPolygonContext,
  scopeSlabPolygonContext,
  slabUsesRenderedPolygon,
} from '../../lib/slab-polygon'
import { levelBaseElevationAt } from '../../lib/terrain-support'
import { floorPlacedCollides } from '../../registry'
import { capabilityOf, getRegistryVersion } from '../../registry/registry'
import { queryNodes, queryWalls, roomById } from '../../runtime/node-queries'
import { changedNodeKeys, editRecord } from '../../runtime/record-edits'
import type { AnyNode, AnyNodeId, CeilingNode, ItemNode, SlabNode, WallNode } from '../../schema'
import { getScaledDimensions, isLowProfileItemSurface } from '../../schema'
import { isNativeSlab, isNativeWall } from '../../schema/element-base-kinds'
import { getWallTop, getWallTopLine, getWallTopRange } from '../../services/storey'
import useLiveNodeOverrides, { getEffectiveNode } from '../../store/use-live-node-overrides'
import useLiveTerrain from '../../store/use-live-terrain'
import useLiveTransforms, { type LiveTransform } from '../../store/use-live-transforms'
import useScene from '../../store/use-scene'
import {
  getSlabElevationAtPoint,
  hasSlabSlope,
  intersectRayWithSlabPlane,
} from '../../systems/slab/slab-slope'
import {
  computeWallSlabSupport,
  pointInPolygon,
  SUPPORT_ELEVATION_EPSILON,
  type WallSlabSupport,
  wallOverlapsPolygon,
} from '../../systems/slab/slab-support'
import { DEFAULT_WALL_THICKNESS } from '../../systems/wall/wall-footprint'
import type { WallJustification } from '../../systems/wall/wall-frame'
import type { WallTopLine } from '../../systems/wall/wall-top'
import { getFloorPlacedFootprints } from './floor-placed-elevation'
import { gridInputs, gridOf } from './grid-inputs'
import { SpatialGrid } from './spatial-grid'
import { WallSpatialGrid } from './wall-spatial-grid'

export { itemOverlapsPolygon } from '../../lib/item-polygon-overlap'

export {
  computeWallSlabElevation,
  computeWallSlabSupport,
  pointInPolygon,
  SUPPORT_ELEVATION_EPSILON,
  type WallOverlapInput,
  type WallSlabSupport,
  type WallSlabSupportSegment,
  wallOverlapsPolygon,
} from '../../systems/slab/slab-support'

// ============================================================================
// GEOMETRY HELPERS (delegate to pure plan-footprint — one source with MCP/editor)
// ============================================================================

export {
  type PlanAabb,
  type PlanVec2,
  planFootprintAABB,
  planFootprintCorners,
} from '../../lib/plan-footprint'

/**
 * Compute the 4 XZ footprint corners of an item given its position, dimensions, and Y rotation.
 */
function getItemFootprint(
  position: [number, number, number],
  dimensions: [number, number, number],
  rotation: [number, number, number],
  inset = 0,
): Array<[number, number]> {
  return planFootprintCorners(position, dimensions, rotation[1], inset)
}

/**
 * Axis-aligned XZ extent of a footprint at `position`, rotated by `yRot`. The
 * rotated width/depth is the same conservative bound the floor-placement draft
 * uses, so a draft and an existing node are compared with identical math.
 */
function footprintBoundsXZ(
  position: [number, number, number],
  dimensions: [number, number, number],
  yRot: number,
): PlanAabb {
  return planFootprintAABB(position, dimensions, yRot)
}

type ItemLocalBounds = {
  min: [number, number, number]
  max: [number, number, number]
}

type ItemParentAabb = {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
}

function getItemLocalBounds(item: ItemNode): ItemLocalBounds {
  const [width, height, depth] = getScaledDimensions(item)
  const minZ = item.asset.attachTo === 'wall-side' ? -depth : -depth / 2
  const maxZ = item.asset.attachTo === 'wall-side' ? 0 : depth / 2
  return {
    min: [-width / 2, 0, minZ],
    max: [width / 2, height, maxZ],
  }
}

function getItemParentAabb(item: ItemNode): ItemParentAabb {
  const bounds = getItemLocalBounds(item)
  const corners: Array<[number, number, number]> = [
    [bounds.min[0], bounds.min[1], bounds.min[2]],
    [bounds.min[0], bounds.min[1], bounds.max[2]],
    [bounds.min[0], bounds.max[1], bounds.min[2]],
    [bounds.min[0], bounds.max[1], bounds.max[2]],
    [bounds.max[0], bounds.min[1], bounds.min[2]],
    [bounds.max[0], bounds.min[1], bounds.max[2]],
    [bounds.max[0], bounds.max[1], bounds.min[2]],
    [bounds.max[0], bounds.max[1], bounds.max[2]],
  ]
  const yRot = item.rotation[1] ?? 0
  const cos = Math.cos(yRot)
  const sin = Math.sin(yRot)

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY

  for (const [cx, cy, cz] of corners) {
    const rotatedX = cx * cos + cz * sin
    const rotatedZ = -cx * sin + cz * cos
    const worldX = rotatedX + item.position[0]
    const worldY = cy + item.position[1]
    const worldZ = rotatedZ + item.position[2]
    minX = Math.min(minX, worldX)
    minY = Math.min(minY, worldY)
    minZ = Math.min(minZ, worldZ)
    maxX = Math.max(maxX, worldX)
    maxY = Math.max(maxY, worldY)
    maxZ = Math.max(maxZ, worldZ)
  }

  return { minX, maxX, minY, maxY, minZ, maxZ }
}

function intervalsOverlap(minA: number, maxA: number, minB: number, maxB: number, epsilon = 1e-4) {
  return minA < maxB - epsilon && maxA > minB + epsilon
}

function expandIgnoredNodeIds(
  ignoreIds: readonly string[] | undefined,
  nodes: Record<string, AnyNode>,
): Set<string> {
  const ignored = new Set(ignoreIds ?? [])
  const queue = [...ignored]

  while (queue.length > 0) {
    const id = queue.pop()!
    const node = nodes[id]
    const children = (node as { children?: unknown } | undefined)?.children
    if (!Array.isArray(children)) continue
    for (const childId of children) {
      if (typeof childId !== 'string' || ignored.has(childId)) continue
      ignored.add(childId)
      queue.push(childId)
    }
  }

  return ignored
}

/** One slab overlapping a queried footprint, as seen by support election. */
export type SlabSupportCandidate = {
  slabId: string
  elevation: number
}

export type ItemSlabSupport = {
  elevation: number
  /** The winning slab, or null when no slab overlaps the footprint. */
  slabId: string | null
}

export type PointedSupportSurface = ItemSlabSupport & {
  /**
   * Level-local XZ where the ray meets the pointed surface's plane, or
   * null when the ray never reaches it (grazing / aimed above the base).
   * This is the plan point the pointer actually indicates: unlike a grid
   * event-plane hit — whose XZ shifts with whatever height the event
   * plane currently rides at — it depends only on the ray and the
   * aimed-at surface, so election/preview at this point cannot flip when
   * the event plane changes storey.
   */
  point: [number, number] | null
}

/**
 * What a manager reads besides its own index: the scene's nodes and the live previews (field
 * overrides, translation deltas, terrain sculpting) that support queries honour mid-drag.
 */
export type SpatialGridSource = {
  nodes(): Record<string, AnyNode>
  overrides(): ReadonlyMap<string, unknown>
  transforms(): ReadonlyMap<string, LiveTransform>
  effective<T extends { id: string }>(node: T): T
  terrain(): ReturnType<typeof useLiveTerrain.getState> | undefined
}

/** The editor's store and its live previews: the singleton manager's source. */
export const liveSpatialGridSource: SpatialGridSource = {
  nodes: () => useScene.document.retainedView().nodes,
  overrides: () => useLiveNodeOverrides.getState().overrides,
  transforms: () => useLiveTransforms.getState().transforms,
  effective: getEffectiveNode,
  terrain: () => useLiveTerrain.getState(),
}

const NO_PREVIEWS = new Map<string, never>()

/** A fixed set of nodes, without previews: what a detached scene's support queries read. */
export function snapshotSpatialGridSource(nodes: () => Record<string, AnyNode>): SpatialGridSource {
  return {
    nodes,
    overrides: () => NO_PREVIEWS,
    transforms: () => NO_PREVIEWS,
    effective: (node) => node,
    terrain: () => undefined,
  }
}

export class SpatialGridManager {
  private readonly floorGrids = new Map<string, SpatialGrid>() // levelId -> grid
  private readonly wallGrids = new Map<string, WallSpatialGrid>() // levelId -> wall grid
  private readonly walls = new Map<string, WallNode>() // wallId -> wall data (for length calculations)
  private readonly slabsByLevel = new Map<string, Map<string, SlabNode>>() // levelId -> (slabId -> slab)
  private readonly ceilingGrids = new Map<string, SpatialGrid>() // ceilingId -> grid
  private readonly ceilings = new Map<string, CeilingNode>() // ceilingId -> ceiling data
  private readonly itemCeilingMap = new Map<string, string>() // itemId -> ceilingId (reverse lookup)

  private readonly cellSize: number
  private readonly source: SpatialGridSource
  /**
   * Item collision cells (floor, wall, ceiling) are only built when a placement query needs
   * them: support queries read slabs, walls and ceilings. The editor's manager keeps them live.
   */
  private itemsIndexed: boolean
  private readonly levelIdOf: ((node: AnyNode, nodes: Record<string, AnyNode>) => string) | null

  constructor(
    cellSize = 0.5,
    source: SpatialGridSource = liveSpatialGridSource,
    options: { lazyItems?: (node: AnyNode, nodes: Record<string, AnyNode>) => string } = {},
  ) {
    this.cellSize = cellSize
    this.source = source
    this.levelIdOf = options.lazyItems ?? null
    this.itemsIndexed = !options.lazyItems
  }

  private ensureItemIndex() {
    if (this.itemsIndexed || !this.levelIdOf) return
    this.itemsIndexed = true
    const nodes = this.source.nodes()
    for (const node of queryNodes(nodes, { type: 'item' }))
      this.handleNodeCreated(node, this.levelIdOf(node, nodes))
  }

  private dropItemIndex() {
    if (!this.levelIdOf || !this.itemsIndexed) return
    this.itemsIndexed = false
    this.floorGrids.clear()
    this.wallGrids.clear()
    this.ceilingGrids.clear()
    this.itemCeilingMap.clear()
  }

  /** Indexes `nodes` at once: support structures only, caches dropped once rather than per node. */
  bulkLoad(nodes: Record<string, AnyNode>) {
    const levelIdOf = this.levelIdOf
    if (!levelIdOf) throw new Error('bulkLoad is for snapshot managers')
    for (const node of queryNodes(nodes, {
      type: gridInputs().hosts,
    })) {
      if (isNativeSlab(node)) this.getSlabMap(levelIdOf(node, nodes)).set(node.id, node)
      else if (isNativeWall(node)) this.walls.set(node.id, node)
      else if (node.type === 'ceiling') this.ceilings.set(node.id, node)
    }
    this.renderedSlabPolygons.clear()
    this.preparedSlabContexts.clear()
    this.supportInputsRevision += 1
  }

  /**
   * Brings a snapshot manager from `before` to `after` in place. Returns false, changing nothing,
   * when a rebuild is simpler and exact: many changes, or a node changing kind or level.
   */
  syncSnapshot(before: Record<string, AnyNode>, after: Record<string, AnyNode>): boolean {
    const levelIdOf = this.levelIdOf
    if (!levelIdOf) return false
    const changed: string[] = []
    for (const id of changedNodeKeys(before, after)) {
      if (after[id] !== before[id]) {
        changed.push(id)
        if (changed.length > 256) return false
      }
    }
    for (const id of changed) {
      const previous = before[id]
      const next = after[id]
      if (
        previous &&
        next &&
        (previous.type !== next.type || levelIdOf(previous, before) !== levelIdOf(next, after))
      )
        return false
    }
    for (const id of changed) {
      const previous = before[id]
      const next = after[id]
      const changedNode = next ?? previous
      // Slabs maintain their own support grid.
      if (changedNode && !isNativeSlab(changedNode) && gridOf(changedNode)?.changes?.placement)
        this.dropItemIndex()
      if (previous && !next) this.handleNodeDeleted(id, previous.type, levelIdOf(previous, before))
      else if (!previous && next) this.handleNodeCreated(next, levelIdOf(next, after))
      else if (next) this.handleNodeUpdated(next, levelIdOf(next, after))
    }
    return true
  }

  private getFloorGrid(levelId: string): SpatialGrid {
    if (!this.floorGrids.has(levelId)) {
      this.floorGrids.set(levelId, new SpatialGrid({ cellSize: this.cellSize }))
    }
    return this.floorGrids.get(levelId)!
  }

  private getWallGrid(levelId: string): WallSpatialGrid {
    if (!this.wallGrids.has(levelId)) {
      this.wallGrids.set(levelId, new WallSpatialGrid())
    }
    return this.wallGrids.get(levelId)!
  }

  private getWall(wallId: string): WallNode | undefined {
    const fromScene = this.source.nodes()[wallId as AnyNodeId]
    if (isNativeWall(fromScene)) {
      this.walls.set(wallId, fromScene as WallNode)
      return fromScene as WallNode
    }
    return this.walls.get(wallId)
  }

  private getWallLength(wallId: string): number {
    const wall = this.getWall(wallId)
    if (!wall) return 0
    const dx = wall.end[0] - wall.start[0]
    const dy = wall.end[1] - wall.start[1]
    return Math.hypot(dx, dy)
  }

  private getWallHeight(wallId: string, t: number): number {
    const wall = this.getWall(wallId)
    if (!wall) return 0
    const nodes = this.source.nodes()
    const levelId = resolveNodeLevelId(wall, nodes)
    const support =
      wall.base?.value != null
        ? { elevation: wall.base.value }
        : this.getSlabSupportForWall(
            levelId,
            wall.start,
            wall.end,
            wall.curveOffset ?? 0,
            wall.thickness,
            wall.supportSlabId ?? null,
            undefined,
            wall.supportOffset,
            wall.justification,
          )
    return getWallTop(wall, levelId, nodes, support.elevation, t) - support.elevation
  }

  private getCeilingGrid(ceilingId: string): SpatialGrid {
    if (!this.ceilingGrids.has(ceilingId)) {
      this.ceilingGrids.set(ceilingId, new SpatialGrid({ cellSize: this.cellSize }))
    }
    return this.ceilingGrids.get(ceilingId)!
  }

  private getSlabMap(levelId: string): Map<string, SlabNode> {
    if (!this.slabsByLevel.has(levelId)) {
      this.slabsByLevel.set(levelId, new Map())
    }
    return this.slabsByLevel.get(levelId)!
  }

  /**
   * Per-slab RENDERED polygon cache (`getRenderableSlabPolygon`). Item
   * support queries run per frame and the projection scans the level's
   * walls + sibling slabs, so the result is cached per slab id and
   * dropped for the whole level whenever a slab or wall on that level
   * flows through the manager's create/update/delete handlers.
   */
  private readonly renderedSlabPolygons = new Map<string, Array<[number, number]>>()
  private readonly preparedSlabContexts = new Map<string, PreparedSlabPolygonContext>()

  private readonly slabCells = new Map<string, PlanBoundsIndex<SlabNode>>()

  private slabCandidates(levelId: string, slabs: Map<string, SlabNode>, bounds: PlanAabb) {
    // Live translations can cross cells without changing the committed index.
    if (this.levelHasLivePreview(levelId)) return slabs.values()
    let cells = this.slabCells.get(levelId)
    if (!cells) {
      cells = new PlanBoundsIndex()
      for (const slab of slabs.values())
        cells.set(slab.id, slab, polygonBounds(this.getRenderedSlabPolygon(levelId, slab)))
      this.slabCells.set(levelId, cells)
    }
    return cells.query(bounds)
  }

  private invalidateRenderedSlabPolygons(levelId: string) {
    this.slabCells.delete(levelId)
    this.supportInputsRevision += 1
    this.preparedSlabContexts.delete(levelId)
    const slabMap = this.slabsByLevel.get(levelId)
    if (!slabMap) return
    for (const slabId of slabMap.keys()) this.renderedSlabPolygons.delete(slabId)
  }

  /**
   * True while a slab or wall on `levelId` has a live preview: group drags
   * publish translated slab polygons and wall endpoints to
   * `useLiveNodeOverrides`, and the slab move tool / room-preset stamp
   * publish a translation DELTA to `useLiveTransforms` — either way the
   * scene store commits only on release, so the committed cache and index
   * would elect support against pre-drag footprints (items and walls
   * visibly drop to ground mid-preview). Support queries then read
   * live-effective records and skip the rendered-polygon cache.
   */
  private levelHasLivePreview(levelId: string): boolean {
    const nodes = this.source.nodes()
    const structuralOnLevel = (id: string) => {
      const node = nodes[id as AnyNodeId]
      if (!node || (!isNativeSlab(node) && !isNativeWall(node))) return false
      return resolveNodeLevelId(node, nodes) === levelId
    }
    const overrides = this.source.overrides()
    for (const id of overrides.keys()) {
      if (structuralOnLevel(id)) return true
    }
    const transforms = this.source.transforms()
    for (const id of transforms.keys()) {
      if (structuralOnLevel(id)) return true
    }
    return false
  }

  /**
   * The live-effective slab record: field overrides merged, then the
   * `useLiveTransforms` DELTA (slab publishers — move tool, room-preset
   * stamp — store a translation, not an absolute position) applied to the
   * polygon, holes, and elevation. Mapping happens exactly ONCE at each
   * public query's loop entry: `slabSupportsFootprint` /
   * `getRenderedSlabPolygon` take the already-effective record and must
   * never re-map, or the delta would apply twice.
   */
  private effectiveSlabRecord(slab: SlabNode): SlabNode {
    let effective = this.source.effective(slab)
    const live = this.source.transforms().get(slab.id)
    if (live) {
      const [dx, dy, dz] = live.position
      if (dx !== 0 || dy !== 0 || dz !== 0) {
        effective = {
          ...effective,
          polygon: effective.polygon.map(([x, z]) => [x + dx, z + dz] as [number, number]),
          holes: (effective.holes || []).map((hole) =>
            hole.map(([x, z]) => [x + dx, z + dz] as [number, number]),
          ),
          elevation: (effective.elevation ?? 0.05) + dy,
        }
      }
    }
    return liftedManualSlab(this.source.nodes(), effective)
  }

  getRenderedSlabPolygon(levelId: string, slab: SlabNode): Array<[number, number]> {
    if (!slabUsesRenderedPolygon(slab)) return slab.polygon
    const live = this.levelHasLivePreview(levelId)
    if (!live) {
      const cached = this.renderedSlabPolygons.get(slab.id)
      if (cached) return cached
      let prepared = this.preparedSlabContexts.get(levelId)
      if (!prepared) {
        prepared = prepareSlabPolygonContext({
          walls: this.getLevelWallNodes(levelId),
          siblingSlabs: [...this.getSlabMap(levelId).values()],
        })
        this.preparedSlabContexts.set(levelId, prepared)
      }
      const polygon = getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, prepared))
      this.renderedSlabPolygons.set(slab.id, polygon)
      return polygon
    }

    const siblingSlabs: SlabNode[] = []
    for (const other of this.getSlabMap(levelId).values()) {
      if (other.id !== slab.id) siblingSlabs.push(this.effectiveSlabRecord(other))
    }
    const walls = this.getLevelWallNodes(levelId).map((wall) => this.source.effective(wall))
    const prepared = prepareSlabPolygonContext({ walls, siblingSlabs })
    return getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, prepared))
  }

  /**
   * Support test shared by election, candidate listing, and persisted-host
   * validation: the footprint overlaps the slab's RENDERED polygon (what
   * users see — matching the wall election in `computeWallSlabSupport`),
   * with the center-point hole veto kept against the stored holes (holes
   * are data, never render-offset).
   */
  private slabSupportsFootprint(
    levelId: string,
    slab: SlabNode,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
  ): boolean {
    return slabSupportsItemFootprint(
      slab,
      { position, dimensions, rotation },
      this.getRenderedSlabPolygon(levelId, slab),
    )
  }

  handleNodeCreated(node: AnyNode, levelId: string) {
    this.indexNode(node, levelId, false)
  }

  handleNodeUpdated(node: AnyNode, levelId: string) {
    this.indexNode(node, levelId, true)
  }

  private indexNode(node: AnyNode, levelId: string, updating: boolean) {
    if (isNativeSlab(node)) {
      this.getSlabMap(levelId).set(node.id, node as SlabNode)
      this.invalidateRenderedSlabPolygons(levelId)
    } else if (node.type === 'ceiling') {
      this.ceilings.set(node.id, node as CeilingNode)
    } else if (isNativeWall(node)) {
      const wall = node as WallNode
      this.walls.set(wall.id, wall)
      this.invalidateRenderedSlabPolygons(levelId)
    } else if (node.type === 'item' && this.itemsIndexed) {
      const item = node as ItemNode
      if (item.asset.attachTo === 'wall' || item.asset.attachTo === 'wall-side') {
        // Remove old placement and re-insert
        if (updating) this.getWallGrid(levelId).removeByItemId(item.id)
        const wallId = item.parentId
        if (wallId && this.walls.has(wallId)) {
          const wallLength = this.getWallLength(wallId)
          if (wallLength > 0) {
            const [width, height] = getScaledDimensions(item)
            const halfW = width / wallLength / 2
            // Calculate t from local X position (position[0] is distance along wall)
            const t = item.position[0] / wallLength
            // position[1] is the bottom of the item
            this.getWallGrid(levelId).insert({
              itemId: item.id,
              wallId,
              tStart: t - halfW,
              tEnd: t + halfW,
              yStart: item.position[1],
              yEnd: item.position[1] + height,
              attachType: item.asset.attachTo as 'wall' | 'wall-side',
              side: item.side,
            })
          }
        }
      } else if (item.asset.attachTo === 'ceiling') {
        // Remove from old ceiling grid
        const oldCeilingId = this.itemCeilingMap.get(item.id)
        if (updating && oldCeilingId) {
          this.getCeilingGrid(oldCeilingId).remove(item.id)
          this.itemCeilingMap.delete(item.id)
        }
        // Insert into new ceiling grid
        const ceilingId = item.parentId
        if (ceilingId && this.ceilings.has(ceilingId)) {
          this.getCeilingGrid(ceilingId).insert(
            item.id,
            item.position,
            getScaledDimensions(item),
            item.rotation,
          )
          this.itemCeilingMap.set(item.id, ceilingId)
        }
      } else if (!item.asset.attachTo) {
        if ((item.metadata?.bim as { layer?: string } | undefined)?.layer === 'context') {
          // Surrounding terrain and streets are reference surfaces. Their bounding
          // box must not block furniture placement throughout the entire building.
          this.getFloorGrid(levelId).remove(item.id)
          return
        }
        const grid = this.getFloorGrid(levelId)
        grid[updating ? 'update' : 'insert'](
          item.id,
          item.position,
          getScaledDimensions(item),
          item.rotation,
        )
      }
    }
  }

  handleNodeDeleted(nodeId: string, nodeType: string, levelId: string) {
    if (nodeType === 'slab') {
      // Invalidate before removal so the deleted slab's own cache entry
      // (still keyed in the level map here) is dropped with its siblings'.
      this.invalidateRenderedSlabPolygons(levelId)
      this.getSlabMap(levelId).delete(nodeId)
    } else if (nodeType === 'ceiling') {
      this.ceilings.delete(nodeId)
      this.ceilingGrids.delete(nodeId)
    } else if (nodeType === 'wall') {
      this.walls.delete(nodeId)
      this.invalidateRenderedSlabPolygons(levelId)
      // Remove all items attached to this wall from the spatial grid
      const removedItemIds = this.getWallGrid(levelId).removeWall(nodeId)
      return removedItemIds // Caller can use this to delete the items from scene
    } else if (nodeType === 'item' && this.itemsIndexed) {
      this.getFloorGrid(levelId).remove(nodeId)
      this.getWallGrid(levelId).removeByItemId(nodeId)
      // Also clean up ceiling grid
      const oldCeilingId = this.itemCeilingMap.get(nodeId)
      if (oldCeilingId) {
        this.getCeilingGrid(oldCeilingId).remove(nodeId)
        this.itemCeilingMap.delete(nodeId)
      }
    }
    return []
  }

  private readonly obstacles = new Map<
    string,
    PlanBoundsIndex<{ id: string; bounds: PlanAabb[] }>
  >()
  private obstacleNodes?: Record<string, AnyNode>
  private obstacleVersion = -1

  private updateObstacle(levelId: string, node: AnyNode, nodes: Record<string, AnyNode>) {
    const index = this.obstacles.get(levelId)
    if (!index) return
    const placement = capabilityOf(node, 'floorPlaced')
    if (
      !placement ||
      !floorPlacedCollides(placement, node) ||
      (placement.applies && !placement.applies(node)) ||
      (node.type === 'item' && isLowProfileItemSurface(node))
    ) {
      index.delete(node.id)
      return
    }
    const bounds = getFloorPlacedFootprints(placement, node, { nodes }).map((footprint) =>
      footprintBoundsXZ(
        footprint.position ?? (node as { position: [number, number, number] }).position,
        footprint.dimensions,
        Array.isArray(footprint.rotation) ? (footprint.rotation[1] ?? 0) : 0,
      ),
    )
    if (!bounds.length) {
      index.delete(node.id)
      return
    }
    index.set(
      node.id,
      { id: node.id, bounds },
      polygonBounds(
        bounds.flatMap((b) => [
          [b.minX, b.minZ],
          [b.maxX, b.maxZ],
        ]),
      ),
    )
  }

  syncObstacles(nodes: Record<string, AnyNode>, ids: Iterable<string>) {
    const before = this.obstacleNodes
    this.obstacleNodes = nodes
    if (!before || !this.obstacles.size) return
    const affected = new Set<string>()
    const descendants = new Set<string>()
    for (const id of ids) {
      affected.add(id)
      // Footprint providers can read assembly parts. Refresh both owners on a transfer.
      for (const source of [before, nodes]) {
        let parent = source[id]?.parentId
        while (parent && source[parent]?.type !== 'level' && !affected.has(parent)) {
          affected.add(parent)
          parent = source[parent]?.parentId
        }
      }
      if (before[id]?.parentId !== nodes[id]?.parentId && before[id] && nodes[id])
        descendants.add(id)
    }
    for (const id of descendants) {
      for (const source of [before, nodes]) {
        for (const child of queryNodes(source, { parentId: id })) {
          affected.add(child.id)
          descendants.add(child.id)
        }
      }
    }
    for (const id of affected) {
      const old = before[id],
        node = nodes[id]
      if (old) this.obstacles.get(resolveNodeLevelId(old, before))?.delete(id)
      if (node) this.updateObstacle(resolveNodeLevelId(node, nodes), node, nodes)
    }
  }

  private floorObstacles(levelId: string, nodes: Record<string, AnyNode>) {
    if (this.obstacleVersion !== getRegistryVersion()) {
      this.obstacleVersion = getRegistryVersion()
      this.obstacles.clear()
    }
    if (this.obstacleNodes !== nodes) {
      this.syncObstacles(
        nodes,
        this.obstacleNodes && this.obstacles.size ? changedNodeKeys(this.obstacleNodes, nodes) : [],
      )
    }
    const cached = this.obstacles.get(levelId)
    if (cached) return cached
    const index = new PlanBoundsIndex<{ id: string; bounds: PlanAabb[] }>()
    this.obstacles.set(levelId, index)
    const seen = new Set<string>()
    const queue = queryNodes(nodes, { parentId: levelId === 'default' ? null : levelId })
    for (const node of queue) {
      if (seen.has(node.id) || node?.type === 'level') continue
      seen.add(node.id)
      this.updateObstacle(levelId, node, nodes)
      if ('children' in node && node.children?.length)
        for (const id of node.children) if (nodes[id]) queue.push(nodes[id]!)
    }
    return index
  }

  // Query methods
  canPlaceOnFloor(
    levelId: string,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
    ignoreIds?: string[],
  ) {
    return this.canPlaceOnFloorFootprints(levelId, [{ position, dimensions, rotation }], ignoreIds)
  }

  canPlaceOnFloorFootprints(
    levelId: string,
    footprints: readonly {
      position: [number, number, number]
      dimensions: [number, number, number]
      rotation: [number, number, number]
    }[],
    ignoreIds?: string[],
  ) {
    const nodes = this.source.nodes()
    const ignoreSet = expandIgnoredNodeIds(ignoreIds, nodes)
    const draftBounds = footprints.map((footprint) =>
      footprintBoundsXZ(footprint.position, footprint.dimensions, footprint.rotation[1] ?? 0),
    )
    for (let i = 0; i < draftBounds.length; i += 1) {
      const a = draftBounds[i]!
      for (let j = i + 1; j < draftBounds.length; j += 1) {
        const b = draftBounds[j]!
        if (
          intervalsOverlap(a.minX, a.maxX, b.minX, b.maxX) &&
          intervalsOverlap(a.minZ, a.maxZ, b.minZ, b.maxZ)
        ) {
          return { valid: false, conflictIds: [] }
        }
      }
    }

    // A floor placement conflicts with any other COLLIDING floor-resting node,
    // not just items — every kind whose `floorPlaced.collides` is set (item /
    // shelf / column / cabinet / stair) contributes its footprint(s) as an
    // obstacle. Each candidate's XZ extent is read from the same declarative
    // footprint the elevation + sync paths use, so adding a colliding kind
    // needs no change here.
    const index = this.floorObstacles(levelId, nodes)
    const conflicts: string[] = []
    const seen = new Set<string>()
    for (const draft of draftBounds)
      for (const { id, bounds } of index.query(draft)) {
        if (ignoreSet.has(id) || seen.has(id)) continue
        if (
          bounds.some(
            (b) =>
              intervalsOverlap(draft.minX, draft.maxX, b.minX, b.maxX) &&
              intervalsOverlap(draft.minZ, draft.maxZ, b.minZ, b.maxZ),
          )
        ) {
          seen.add(id)
          conflicts.push(id)
        }
      }

    return { valid: conflicts.length === 0, conflictIds: conflicts }
  }

  /**
   * Check if an item can be placed on a wall
   * @param levelId - the level containing the wall
   * @param wallId - the wall to check
   * @param localX - X position in wall-local space (distance from wall start)
   * @param localY - Y position (height from floor)
   * @param dimensions - item dimensions [width, height, depth]
   * @param attachType - 'wall' (needs both sides) or 'wall-side' (needs one side)
   * @param side - which side for 'wall-side' items
   * @param ignoreIds - item IDs to ignore in collision check
   */
  canPlaceOnWall(
    levelId: string,
    wallId: string,
    localX: number,
    localY: number,
    dimensions: [number, number, number],
    attachType: 'wall' | 'wall-side' = 'wall',
    side?: 'front' | 'back',
    ignoreIds?: string[],
  ) {
    this.ensureItemIndex()
    const wallLength = this.getWallLength(wallId)
    if (wallLength === 0) {
      return { valid: false, conflictIds: [] }
    }
    const [itemWidth, itemHeight] = dimensions
    // Convert local X position to parametric t (0-1)
    const tCenter = localX / wallLength
    const halfW = itemWidth / wallLength / 2
    const tStart = Math.max(0, Math.min(1, tCenter - halfW))
    const tEnd = Math.max(0, Math.min(1, tCenter + halfW))
    const hStart = this.getWallHeight(wallId, tStart)
    const hEnd = this.getWallHeight(wallId, tEnd)
    const hCenter = this.getWallHeight(wallId, tCenter)
    const wallHeight = Math.min(hStart, hEnd, hCenter)

    const baseResult = this.getWallGrid(levelId).canPlaceOnWall(
      wallId,
      wallLength,
      wallHeight,
      tCenter,
      itemWidth,
      localY,
      itemHeight,
      attachType,
      side,
      ignoreIds,
    )

    if (!baseResult.valid) return baseResult

    const nodes = this.source.nodes()
    const ignoreSet = new Set(ignoreIds ?? [])
    const draftBounds = {
      minX: localX - itemWidth / 2,
      maxX: localX + itemWidth / 2,
      minY: baseResult.adjustedY,
      maxY: baseResult.adjustedY + itemHeight,
    }

    const conflicts: string[] = []
    for (const item of queryNodes<ItemNode>(nodes, { type: 'item', parentId: wallId })) {
      if (!(item.asset.attachTo === 'wall' || item.asset.attachTo === 'wall-side')) continue
      if (ignoreSet.has(item.id)) continue

      if (attachType === 'wall-side' && item.asset.attachTo === 'wall-side' && side && item.side) {
        if (side !== item.side) continue
      }

      const bounds = getItemParentAabb(item)
      if (
        intervalsOverlap(draftBounds.minX, draftBounds.maxX, bounds.minX, bounds.maxX) &&
        intervalsOverlap(draftBounds.minY, draftBounds.maxY, bounds.minY, bounds.maxY)
      ) {
        conflicts.push(item.id)
      }
    }

    return {
      ...baseResult,
      valid: conflicts.length === 0,
      conflictIds: conflicts,
    }
  }

  getWallForItem(levelId: string, itemId: string): string | undefined {
    this.ensureItemIndex()
    return this.getWallGrid(levelId).getWallForItem(itemId)
  }

  /**
   * Get the total slab elevation at a given (x, z) position on a level.
   * Returns the highest slab elevation if the point is inside any slab polygon (but not in any holes), otherwise 0.
   */
  getSlabElevationAt(levelId: string, x: number, z: number): number {
    const slabMap = this.slabsByLevel.get(levelId)
    if (!slabMap) return 0

    let maxElevation = 0
    for (const stored of slabMap.values()) {
      const slab = this.effectiveSlabRecord(stored)
      if (slab.polygon.length >= 3 && pointInPolygon(x, z, slab.polygon)) {
        // Check if point is in any hole
        let inHole = false
        const holes = slab.holes || []
        for (const hole of holes) {
          if (hole.length >= 3 && pointInPolygon(x, z, hole)) {
            inHole = true
            break
          }
        }

        if (!inHole) {
          const elevation = getSlabElevationAtPoint(slab, x, z)
          if (elevation > maxElevation) {
            maxElevation = elevation
          }
        }
      }
    }
    return maxElevation
  }

  /**
   * Get the slab elevation for an item using its full footprint (bounding box).
   * Thin wrapper over {@link getSlabSupportForItem} for callers (and tests)
   * that only need the number.
   */
  getSlabElevationForItem(
    levelId: string,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
    maxElevation?: number | null,
  ): number {
    return this.getSlabSupportForItem(levelId, position, dimensions, rotation, maxElevation)
      .elevation
  }

  /**
   * Elect the supporting slab for a footprint: the highest-elevation slab
   * whose RENDERED polygon the footprint overlaps (center-point hole veto
   * applies). Returns `{ elevation: 0, slabId: null }` when nothing
   * overlaps.
   *
   * `maxElevation` is the pointer-decided cap: when set, only slabs whose
   * walking surface sits at or below `maxElevation +
   * SUPPORT_ELEVATION_EPSILON` may win — a deck hanging above the surface
   * the cursor ray actually hit never captures the election.
   */
  getSlabSupportForItem(
    levelId: string,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
    maxElevation?: number | null,
  ): ItemSlabSupport {
    const slabMap = this.slabsByLevel.get(levelId)
    if (!slabMap) return { elevation: 0, slabId: null }

    const footprint = { position, dimensions, rotation }
    const winner = selectSlabSupportForItem(
      Array.from(
        this.slabCandidates(levelId, slabMap, footprintBoundsXZ(position, dimensions, rotation[1])),
        (slab) => this.effectiveSlabRecord(slab),
      ),
      footprint,
      (slab) => this.getRenderedSlabPolygon(levelId, slab),
      { maxElevation },
    )
    return winner
      ? {
          elevation: getSlabSupportElevationForFootprint(
            winner,
            footprint,
            this.getRenderedSlabPolygon(levelId, winner),
          ),
          slabId: winner.id,
        }
      : { elevation: 0, slabId: null }
  }

  /**
   * The walking surface the pointer actually points at: the nearest slab
   * plane the ray crosses INSIDE that slab's rendered polygon (hole veto
   * applies), or the level base (`elevation: 0, slabId: null`) when it
   * crosses none. Ray origin/direction are level-local. Deliberately a
   * point test, not a footprint test — it answers "which surface is under
   * the cursor", which then caps the footprint election so a deck hanging
   * above the aimed-at floor never lifts the placement. `point` is the
   * ray's crossing of that surface's plane — the stable plan point
   * callers should elect/preview at (see {@link PointedSupportSurface}).
   */
  getPointedSupportSurface(
    levelId: string,
    rayOrigin: [number, number, number],
    rayDirection: [number, number, number],
  ): PointedSupportSurface {
    const slabMap = this.slabsByLevel.get(levelId)
    const [ox, oy, oz] = rayOrigin
    const [dx, dy, dz] = rayDirection

    let best: { t: number; elevation: number; slabId: string } | null = null
    if (slabMap) {
      for (const stored of slabMap.values()) {
        const slab = this.effectiveSlabRecord(stored)
        if (slab.polygon.length < 3) continue
        const hit = intersectRayWithSlabPlane(slab, rayOrigin, rayDirection)
        if (!hit) continue
        if (best && hit.t >= best.t) continue
        const rendered = this.getRenderedSlabPolygon(levelId, slab)
        if (rendered.length < 3 || !pointInPolygon(hit.x, hit.z, rendered)) continue
        let inHole = false
        for (const hole of slab.holes || []) {
          if (hole.length >= 3 && pointInPolygon(hit.x, hit.z, hole)) {
            inHole = true
            break
          }
        }
        if (inHole) continue
        best = { t: hit.t, elevation: hit.y, slabId: slab.id }
      }
    }
    if (best) {
      return {
        elevation: best.elevation,
        slabId: best.slabId,
        point: [ox + dx * best.t, oz + dz * best.t],
      }
    }
    if (Math.abs(dy) < 1e-9) return { elevation: 0, slabId: null, point: null }
    const tBase = -oy / dy
    return {
      elevation: 0,
      slabId: null,
      point: tBase > 0 ? [ox + dx * tBase, oz + dz * tBase] : null,
    }
  }

  /**
   * All slabs supporting a footprint, one entry per overlapping slab
   * (highest elevation first; slab id breaks ties deterministically).
   * Commit-side ambiguity check: persist a `supportSlabId` only when the
   * candidates carry ≥ 2 distinct elevations.
   */
  getSupportCandidatesForFootprint(
    levelId: string,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
  ): SlabSupportCandidate[] {
    const slabMap = this.slabsByLevel.get(levelId)
    if (!slabMap) return []

    const footprint = { position, dimensions, rotation }
    const rawCandidates: Array<{
      slab: SlabNode
      renderedPolygon: [number, number][]
      elevation: number
      containsOrigin: boolean
    }> = []
    let originFloorElevation = Number.NEGATIVE_INFINITY
    for (const stored of this.slabCandidates(
      levelId,
      slabMap,
      footprintBoundsXZ(position, dimensions, rotation[1]),
    )) {
      const slab = this.effectiveSlabRecord(stored)
      if (!this.slabSupportsFootprint(levelId, slab, position, dimensions, rotation)) continue
      const renderedPolygon = this.getRenderedSlabPolygon(levelId, slab)
      const containsOrigin = pointInSolidSlab(position[0], position[2], renderedPolygon, slab.holes)
      const elevation = getSlabSupportElevationForFootprint(slab, footprint, renderedPolygon)
      if (containsOrigin && elevation > originFloorElevation) originFloorElevation = elevation
      rawCandidates.push({ slab, renderedPolygon, elevation, containsOrigin })
    }
    const candidates: SlabSupportCandidate[] = []
    for (const { slab, renderedPolygon, elevation, containsOrigin } of rawCandidates) {
      if (
        originFloorElevation !== Number.NEGATIVE_INFINITY &&
        hasSlabSlope(slab) &&
        !containsOrigin &&
        getSlabMinElevationForFootprint(slab, footprint, renderedPolygon) >
          originFloorElevation + SUPPORT_ELEVATION_EPSILON
      ) {
        continue
      }
      candidates.push({ slabId: slab.id, elevation })
    }
    candidates.sort(
      (a, b) =>
        b.elevation - a.elevation || (a.slabId < b.slabId ? -1 : a.slabId > b.slabId ? 1 : 0),
    )
    return candidates
  }

  getEffectiveSlabById(levelId: string, slabId: string): SlabNode | undefined {
    const stored = this.slabsByLevel.get(levelId)?.get(slabId)
    return stored ? this.effectiveSlabRecord(stored) : undefined
  }

  getRenderedSlabPolygonById(levelId: string, slabId: string): [number, number][] | undefined {
    const stored = this.slabsByLevel.get(levelId)?.get(slabId)
    if (!stored) return undefined
    const slab = this.effectiveSlabRecord(stored)
    return this.getRenderedSlabPolygon(levelId, slab)
  }

  getPinnedSlopedOriginCap(
    levelId: string,
    slabId: string,
    footprints: readonly {
      position: [number, number, number]
      dimensions: [number, number, number]
      rotation: [number, number, number]
    }[],
  ): number | undefined {
    const slabMap = this.slabsByLevel.get(levelId)
    const stored = slabMap?.get(slabId)
    if (!slabMap || !stored || footprints.length <= 1) return undefined
    const host = this.effectiveSlabRecord(stored)
    return getPinnedSlopedOriginCap(
      host,
      footprints,
      (slab) => this.getRenderedSlabPolygon(levelId, slab),
      (fp) =>
        Array.from(
          this.slabCandidates(
            levelId,
            slabMap,
            footprintBoundsXZ(fp.position, fp.dimensions, fp.rotation[1]),
          ),
          (candidate) => this.effectiveSlabRecord(candidate),
        ),
    )
  }

  /**
   * Elevation of a persisted support host for a footprint, or null when
   * the slab no longer exists on the level or no longer overlaps the
   * footprint (same overlap test as election). Deliberately read-only: a
   * host reshaped away is NOT cleared — callers fall back to election and
   * the stale reference resumes hosting if the slab's polygon returns.
   * Slab deletion is the only writer (`deleteNodesAction` strips it).
   */
  getHostSlabElevationForFootprint(
    levelId: string,
    slabId: string,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
    maxElevation?: number | null,
  ): number | null {
    const slabMap = this.slabsByLevel.get(levelId)
    const stored = slabMap?.get(slabId)
    if (!slabMap || !stored) return null
    const slab = this.effectiveSlabRecord(stored)
    if (!this.slabSupportsFootprint(levelId, slab, position, dimensions, rotation)) return null
    const footprint = { position, dimensions, rotation }
    const renderedPolygon = this.getRenderedSlabPolygon(levelId, slab)
    const supportElevation = getSlabSupportElevationForFootprint(slab, footprint, renderedPolygon)
    if (
      hasSlabSlope(slab) &&
      !pointInSolidSlab(position[0], position[2], renderedPolygon, slab.holes)
    ) {
      const slabMin = getSlabMinElevationForFootprint(slab, footprint, renderedPolygon)
      let originFloorElevation = Number.NEGATIVE_INFINITY
      for (const otherStored of this.slabCandidates(
        levelId,
        slabMap,
        footprintBoundsXZ(position, dimensions, rotation[1]),
      )) {
        const other = this.effectiveSlabRecord(otherStored)
        if (other.id === slab.id) continue
        if (!this.slabSupportsFootprint(levelId, other, position, dimensions, rotation)) continue
        const otherPolygon = this.getRenderedSlabPolygon(levelId, other)
        if (!pointInSolidSlab(position[0], position[2], otherPolygon, other.holes)) continue
        const otherMin = getSlabMinElevationForFootprint(other, footprint, otherPolygon)
        const otherElevation = getSlabSupportElevationForFootprint(other, footprint, otherPolygon)
        if (
          shouldIgnoreCompetingOriginSlab(
            otherMin,
            otherElevation,
            slabMin,
            supportElevation,
            maxElevation,
          )
        ) {
          continue
        }
        if (otherElevation > originFloorElevation) originFloorElevation = otherElevation
      }
      if (
        originFloorElevation !== Number.NEGATIVE_INFINITY &&
        slabMin > originFloorElevation + SUPPORT_ELEVATION_EPSILON
      ) {
        return null
      }
    }
    return supportElevation
  }

  /**
   * Get the slab elevation for a wall by checking if it overlaps with any slab polygon (excluding holes).
   * Returns the highest slab elevation found, or 0 if none.
   *
   * Accepts an optional `curveOffset` so curved walls evaluate overlap
   * against their actual centerline samples, not just the chord.
   */
  getSlabElevationForWall(
    levelId: string,
    start: [number, number],
    end: [number, number],
    curveOffset = 0,
    thickness = DEFAULT_WALL_THICKNESS,
    preferredSlabId?: string | null,
    justification?: WallJustification,
  ): number {
    return this.getSlabSupportForWall(
      levelId,
      start,
      end,
      curveOffset,
      thickness,
      preferredSlabId,
      undefined,
      0,
      justification,
    ).elevation
  }

  getSlabSupportForWall(
    levelId: string,
    start: [number, number],
    end: [number, number],
    curveOffset = 0,
    thickness = DEFAULT_WALL_THICKNESS,
    preferredSlabId?: string | null,
    maxElevation?: number | null,
    supportOffset = 0,
    justification?: WallJustification,
  ): WallSlabSupport {
    // Sampled at the wall's own start point — the same anchor the mesh is
    // positioned at, so the resolver and the renderer cannot disagree about
    // where the ground is under this wall.
    const levelBase = levelBaseElevationAt(this.source.nodes(), levelId, start[0], start[1])

    const slabMap = this.slabsByLevel.get(levelId)
    if (!slabMap) {
      const elevation = levelBase + supportOffset
      return {
        elevation,
        electedSlabId: null,
        baseElevation: elevation,
        baseSegments: [{ start: 0, end: 1, elevation }],
        faceDatum: { a: [{ start: 0, end: 1, elevation }], b: [{ start: 0, end: 1, elevation }] },
        faceBottom: { a: [{ start: 0, end: 1, elevation }], b: [{ start: 0, end: 1, elevation }] },
      }
    }

    const inputs = this.getSupportInputs(levelId, slabMap)

    const support = computeWallSlabSupport(
      { start, end, curveOffset, thickness, justification, supportOffset },
      inputs.slabs,
      inputs.walls,
      preferredSlabId,
      maxElevation,
      levelBase,
      inputs.supportNodes,
      inputs.baseAt,
      inputs.terrainPlates.some((slab) =>
        wallOverlapsPolygon({ start, end, curveOffset, thickness, justification }, slab.polygon),
      )
        ? this.source.terrain()
        : undefined,
    )
    return support
  }

  /**
   * Effective slab and wall records for a level, held BY IDENTITY. A single
   * viewer pass queries support once per wall, and each query used to derive
   * both arrays afresh — mapping every wall on the level through
   * `getEffectiveNode` — which also defeated the rendered-polygon memo
   * downstream in `computeWallSlabSupport`. Rebuilt only when the scene
   * nodes, either live-preview store, or the manager's own slab/wall
   * bookkeeping changes.
   */
  private supportInputsRevision = 0
  private readonly supportInputs = new Map<
    string,
    {
      revision: number
      nodes: object
      overrides: object
      transforms: object
      terrainPlates: SlabNode[]
      baseAt: (x: number, z: number) => number
      slabs: SlabNode[]
      walls: WallNode[]
      supportNodes: Record<string, AnyNode>
      supportSnapshot: readonly AnyNode[]
      hasFloorHeightBase: boolean
    }
  >()

  private getSupportInputs(levelId: string, slabMap: Map<string, SlabNode>) {
    const nodes = this.source.nodes()
    const overrides = this.source.overrides()
    const transforms = this.source.transforms()
    const cached = this.supportInputs.get(levelId)
    if (
      cached &&
      cached.revision === this.supportInputsRevision &&
      cached.nodes === nodes &&
      cached.overrides === overrides &&
      cached.transforms === transforms
    ) {
      return cached
    }

    const slabs = [...slabMap.values()].map((slab) => {
      const effective = this.effectiveSlabRecord(slab)
      const lifted = liftedManualSlab(nodes, slab)
      return lifted === slab
        ? effective
        : { ...effective, elevation: effective.elevation - (lifted.elevation - slab.elevation) }
    })
    const hasFloorHeightBase = slabs.some(
      (slab) => slab.plateRole === 'base' && slab.floorHeight !== undefined,
    )
    const walls = this.getLevelWallNodes(levelId).map((wall) => this.source.effective(wall))
    const hasPreviews = overrides.size > 0 || transforms.size > 0
    const supportSnapshot: AnyNode[] = []
    const supportNodes: Record<string, AnyNode> = !hasPreviews
      ? nodes
      : hasFloorHeightBase
        ? editRecord(nodes)
        : {}
    for (const slab of slabs)
      for (const id of slab.zoneIds ?? []) {
        const zone = roomById(nodes, id)
        if (zone) {
          const eff = hasPreviews ? this.source.effective(zone) : zone
          if (hasPreviews) supportNodes[id] = eff
          supportSnapshot.push(eff)
        }
      }
    for (const node of queryNodes(nodes, { parentId: levelId, type: ['separator', 'zone'] })) {
      const eff = hasPreviews ? this.source.effective(node) : node
      if (hasPreviews) supportNodes[node.id] = eff
      supportSnapshot.push(eff)
    }
    for (const node of queryNodes(nodes, { type: ['site', 'building', 'level'] })) {
      if (hasPreviews) supportNodes[node.id] = node
      supportSnapshot.push(node)
    }

    // Preserve cached array/record identities across unrelated scene edits (e.g., item moves,
    // paint updates, edits on other levels) so `computeWallSlabSupport`'s WeakMap memo holds.
    if (
      cached &&
      !hasFloorHeightBase &&
      !cached.hasFloorHeightBase &&
      cached.slabs.length === slabs.length &&
      cached.slabs.every((prev, i) => prev === slabs[i]) &&
      cached.walls.length === walls.length &&
      cached.walls.every((prev, i) => {
        const cur = walls[i]!
        return (
          prev === cur ||
          (prev.id === cur.id &&
            prev.parentId === cur.parentId &&
            prev.start[0] === cur.start[0] &&
            prev.start[1] === cur.start[1] &&
            prev.end[0] === cur.end[0] &&
            prev.end[1] === cur.end[1] &&
            prev.curveOffset === cur.curveOffset &&
            prev.thickness === cur.thickness &&
            prev.justification === cur.justification &&
            prev.supportOffset === cur.supportOffset &&
            prev.height === cur.height &&
            prev.supportSlabId === cur.supportSlabId &&
            (prev.metadata?.roomBoundary === false) === (cur.metadata?.roomBoundary === false))
        )
      }) &&
      cached.supportSnapshot.length === supportSnapshot.length &&
      cached.supportSnapshot.every((prev, i) => prev === supportSnapshot[i])
    ) {
      cached.revision = this.supportInputsRevision
      cached.nodes = nodes
      cached.overrides = overrides
      cached.transforms = transforms
      cached.baseAt = (x: number, z: number) => levelBaseElevationAt(nodes, levelId, x, z)
      return cached
    }

    const next = {
      revision: this.supportInputsRevision,
      nodes,
      overrides,
      transforms,
      terrainPlates: slabs.filter(
        (slab) =>
          slab.boundary === 'auto' &&
          !slab.recessed &&
          (slab.elevation - slab.thickness > 1e-4 || slab.elevation < -1e-4),
      ),
      baseAt: (x: number, z: number) => levelBaseElevationAt(nodes, levelId, x, z),
      slabs,
      supportNodes,
      supportSnapshot,
      hasFloorHeightBase,
      walls,
    }
    this.supportInputs.set(levelId, next)
    return next
  }

  /**
   * Walls on a level, resolved fresh from the scene store (the manager's
   * own wall map is only maintained on create/delete, not on updates).
   * Cached per scene `nodes` record so per-pointer-tick callers
   * (door/window move) don't rescan the node map.
   */
  private readonly levelWallsCache = new WeakMap<object, Map<string, WallNode[]>>()

  private getLevelWallNodes(levelId: string): WallNode[] {
    const nodes = this.source.nodes()
    let byLevel = this.levelWallsCache.get(nodes)
    if (!byLevel) {
      byLevel = new Map()
      this.levelWallsCache.set(nodes, byLevel)
    }
    const cached = byLevel.get(levelId)
    if (cached) return cached

    const walls = nodes[levelId]?.type === 'level' ? queryWalls(nodes, levelId) : []
    byLevel.set(levelId, walls)
    return walls
  }

  /**
   * Check if an item can be placed on a ceiling.
   * Validates that the footprint is within the ceiling polygon (but not in any holes) and doesn't overlap other ceiling items.
   */
  canPlaceOnCeiling(
    ceilingId: string,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
    ignoreIds?: string[],
  ): { valid: boolean; conflictIds: string[] } {
    this.ensureItemIndex()
    const ceiling = this.ceilings.get(ceilingId)
    if (!ceiling || ceiling.polygon.length < 3) {
      return { valid: false, conflictIds: [] }
    }

    // Check that the item footprint is entirely within the ceiling polygon
    const corners = getItemFootprint(position, dimensions, rotation)
    for (const [cx, cz] of corners) {
      if (!pointInPolygon(cx, cz, ceiling.polygon)) {
        return { valid: false, conflictIds: [] }
      }
    }

    // Check if item center is in any hole (if so, it cannot be placed)
    const [centerX, , centerZ] = position
    const holes = ceiling.holes || []
    for (const hole of holes) {
      if (hole.length >= 3 && pointInPolygon(centerX, centerZ, hole)) {
        return { valid: false, conflictIds: [] }
      }
    }

    const nodes = this.source.nodes()
    const ignoreSet = new Set(ignoreIds ?? [])
    const [width, , depth] = dimensions
    const yRot = rotation[1] ?? 0
    const cos = Math.abs(Math.cos(yRot))
    const sin = Math.abs(Math.sin(yRot))
    const rotatedW = width * cos + depth * sin
    const rotatedD = width * sin + depth * cos
    const draftBounds = {
      minX: position[0] - rotatedW / 2,
      maxX: position[0] + rotatedW / 2,
      minZ: position[2] - rotatedD / 2,
      maxZ: position[2] + rotatedD / 2,
    }

    const conflicts: string[] = []
    for (const item of queryNodes<ItemNode>(nodes, { type: 'item', parentId: ceilingId })) {
      if (item.asset.attachTo !== 'ceiling') continue
      if (ignoreSet.has(item.id)) continue

      const bounds = getItemParentAabb(item)
      if (
        intervalsOverlap(draftBounds.minX, draftBounds.maxX, bounds.minX, bounds.maxX) &&
        intervalsOverlap(draftBounds.minZ, draftBounds.maxZ, bounds.minZ, bounds.maxZ)
      ) {
        conflicts.push(item.id)
      }
    }

    return { valid: conflicts.length === 0, conflictIds: conflicts }
  }

  clearLevel(levelId: string) {
    this.obstacles.delete(levelId)
    this.invalidateRenderedSlabPolygons(levelId)
    this.floorGrids.delete(levelId)
    this.wallGrids.delete(levelId)
    this.slabsByLevel.delete(levelId)
  }

  clear() {
    this.obstacles.clear()
    this.obstacleNodes = undefined
    this.slabCells.clear()
    this.floorGrids.clear()
    this.wallGrids.clear()
    this.walls.clear()
    this.slabsByLevel.clear()
    this.ceilingGrids.clear()
    this.ceilings.clear()
    this.itemCeilingMap.clear()
    this.renderedSlabPolygons.clear()
    this.preparedSlabContexts.clear()
    this.supportInputs.clear()
    this.supportInputsRevision += 1
  }
}

// Singleton instance
export const spatialGridManager = new SpatialGridManager()

const activeGrids: Array<() => SpatialGridManager> = []

/**
 * The manager support queries read: the editor's singleton, or, inside `withSpatialGrid`, the one
 * a detached scene builds from its own nodes (scene runtime).
 */
export function activeSpatialGrid(): SpatialGridManager {
  return activeGrids.at(-1)?.() ?? spatialGridManager
}

export function withSpatialGrid<T>(grid: () => SpatialGridManager, run: () => T): T {
  activeGrids.push(grid)
  try {
    return run()
  } finally {
    activeGrids.pop()
  }
}

/** A manager indexed over `nodes()` as they are now, without previews. */
export function createSnapshotSpatialGrid(
  nodes: () => Record<string, AnyNode>,
  levelIdOf: (node: AnyNode, nodes: Record<string, AnyNode>) => string,
): SpatialGridManager {
  const grid = new SpatialGridManager(0.5, snapshotSpatialGridSource(nodes), {
    lazyItems: levelIdOf,
  })
  grid.bulkLoad(nodes())
  return grid
}

type NodesStore = { getState(): { nodes: Record<string, AnyNode> } }
const supportIndexes = new WeakMap<
  object,
  { nodes: Record<string, AnyNode>; grid: SpatialGridManager }
>()

/**
 * The support index of a store's saved nodes, kept per store and brought up to date in place on
 * each use (`syncSnapshot`), rebuilt only when that is simpler: what reconciliation queries.
 */
export function supportIndexOf(
  store: NodesStore,
  levelIdOf: (node: AnyNode, nodes: Record<string, AnyNode>) => string,
): SpatialGridManager {
  const nodes = store.getState().nodes
  const cached = supportIndexes.get(store)
  if (cached?.nodes === nodes) return cached.grid
  if (cached?.grid.syncSnapshot(cached.nodes, nodes)) {
    cached.nodes = nodes
    return cached.grid
  }
  const grid = createSnapshotSpatialGrid(() => store.getState().nodes, levelIdOf)
  supportIndexes.set(store, { nodes, grid })
  return grid
}

/** Level-local Y where the rendered wall mesh begins. */
export function getWallBaseElevationForNodes(
  wall: WallNode,
  nodes: Record<string, AnyNode>,
): number {
  if (wall.base?.value != null) return wall.base.value
  const levelId = resolveNodeLevelId(wall, nodes)
  return activeSpatialGrid().getSlabSupportForWall(
    levelId,
    wall.start,
    wall.end,
    wall.curveOffset ?? 0,
    wall.thickness,
    wall.supportSlabId ?? null,
    undefined,
    wall.supportOffset,
    wall.justification,
  ).elevation
}

/**
 * Effective (extruded) height of a wall resolved from a nodes record:
 * {@link getWallTop} minus the singleton manager's slab election — so the
 * value always agrees with the rendered wall. One shared resolver for the
 * editor overlays (measurement label, action menu, side handles) that used
 * to copy this derivation locally.
 *
 * `t` (0 at the start, 1 at the end) picks a point on a sloped top. Without it
 * the lower end answers: the height the whole wall clears, which is what
 * plugins pinned to the public API (written before sloped tops) test against.
 */
export function getWallEffectiveHeightForNodes(
  wall: WallNode,
  nodes: Record<string, AnyNode>,
  t?: number,
): number {
  const levelId = resolveNodeLevelId(wall, nodes)
  const base = wallElectedBase(wall, levelId, nodes)
  const top =
    t === undefined
      ? getWallTopRange(wall, levelId, nodes, base).low
      : getWallTop(wall, levelId, nodes, base, t)
  return top - base
}

/** The wall's top all along it, over its elected base. */
export function getWallTopLineForNodes(
  wall: WallNode,
  nodes: Record<string, AnyNode>,
): WallTopLine {
  const levelId = resolveNodeLevelId(wall, nodes)
  return getWallTopLine(wall, levelId, nodes, wallElectedBase(wall, levelId, nodes))
}

const wallElectedBase = (wall: WallNode, levelId: string, nodes: Record<string, AnyNode>) =>
  wall.base?.value ??
  activeSpatialGrid().getSlabSupportForWall(
    levelId,
    wall.start,
    wall.end,
    wall.curveOffset ?? 0,
    wall.thickness,
    wall.supportSlabId ?? null,
    undefined,
    wall.supportOffset,
    wall.justification,
  ).elevation
