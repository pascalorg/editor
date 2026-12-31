import {
  type AnyNode,
  type AnyNodeId,
  areSemanticValuesEqual,
  floorRoomFaces,
  getDrawnNode,
  getFloorPlacedFootprints,
  getRenderableSlabPolygon,
  getWallThickness,
  isNativeSlab,
  isNativeWall,
  nodeRegistry,
  PlanBoundsIndex,
  polygonBounds,
  prepareSlabPolygonContext,
  queryNodes,
  queryWalls,
  resolveLevelId,
  roomPolygonKey,
  type SeparatorNode,
  type SlabNode,
  SpatialGridManager,
  scopeSlabPolygonContext,
  slabPolygonContextChanges,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import { planFootprintAABB } from '@pascal-app/core/plan-footprint'

/** The same slab election in a standalone viewer as in the editor, without indexing collision meshes. */
export class DocumentSupport {
  readonly grid = new SpatialGridManager(0.5, undefined, { lazyItems: resolveLevelId })
  private readonly levels = new Map<string, PlanBoundsIndex<AnyNodeId>>()
  private readonly indexed = new Map<string, string>()
  private nodes = useScene.document.retainedView().nodes

  constructor() {
    this.reset()
  }

  reset() {
    this.levels.clear()
    this.indexed.clear()
    this.grid.clear()
    this.nodes = useScene.document.retainedView().nodes
    this.grid.bulkLoad(this.nodes)
  }

  remove(id: string) {
    const level = this.indexed.get(id)
    if (level) this.levels.get(level)?.delete(id)
    this.indexed.delete(id)
  }

  track(node: AnyNode) {
    this.remove(node.id)
    if (isNativeWall(node) && node.parentId) {
      const { start, end } = node
      const margin = getWallThickness(node) + Math.abs(node.curveOffset ?? 0)
      this.index(node.id, node.parentId, {
        minX: Math.min(start[0], end[0]) - margin,
        minZ: Math.min(start[1], end[1]) - margin,
        maxX: Math.max(start[0], end[0]) + margin,
        maxZ: Math.max(start[1], end[1]) + margin,
      })
      return
    }
    const floor = nodeRegistry.forNode(node)?.capabilities?.floorPlaced
    if (
      !floor ||
      !node.parentId ||
      !('position' in node) ||
      this.nodes[node.parentId as AnyNodeId]?.type !== 'level'
    )
      return
    const footprints = getFloorPlacedFootprints(floor, node, { nodes: this.nodes })
    if (!footprints.length) return
    const box = { minX: Infinity, minZ: Infinity, maxX: -Infinity, maxZ: -Infinity }
    for (const footprint of footprints) {
      const bounds = planFootprintAABB(
        footprint.position ?? (node.position as [number, number, number]),
        footprint.dimensions,
        footprint.rotation[1],
      )
      box.minX = Math.min(box.minX, bounds.minX)
      box.minZ = Math.min(box.minZ, bounds.minZ)
      box.maxX = Math.max(box.maxX, bounds.maxX)
      box.maxZ = Math.max(box.maxZ, bounds.maxZ)
    }
    this.index(node.id, node.parentId, box)
  }
  private index(id: AnyNodeId, level: string, box: ReturnType<typeof polygonBounds>) {
    let cells = this.levels.get(level)
    if (!cells) {
      cells = new PlanBoundsIndex()
      this.levels.set(level, cells)
    }
    cells.set(id, id, box)
    this.indexed.set(id, level)
  }

  private visit(
    node: AnyNode | undefined,
    affected: Set<AnyNodeId>,
    offset?: readonly number[],
    polygon?: SlabNode['polygon'],
  ) {
    if (!isNativeSlab(node) || !node.parentId) return
    const cells = this.levels.get(node.parentId)
    if (!cells) return
    const box = polygonBounds(polygon ?? this.grid.getRenderedSlabPolygon(node.parentId, node))
    const dx = offset?.[0] ?? 0,
      dz = offset?.[2] ?? 0
    for (const id of cells.query({
      minX: box.minX + dx,
      maxX: box.maxX + dx,
      minZ: box.minZ + dz,
      maxZ: box.maxZ + dz,
    }))
      affected.add(id)
  }

  // A split or merge can change the face datum across a room, outside the edited
  // segment's bounds. Compare closed faces only on levels with a base plate.
  private roomChanges(
    before: typeof this.nodes,
    after: typeof this.nodes,
    ids: Iterable<string>,
    affected: Set<AnyNodeId>,
  ) {
    const levels = new Set<string>()
    for (const id of ids) {
      const a = before[id as AnyNodeId],
        b = after[id as AnyNodeId]
      if (a === b) continue
      const boundary = (node?: AnyNode) =>
        isNativeWall(node) || node?.type === 'separator'
          ? [
              node.type,
              node.parentId,
              node.start,
              node.end,
              node.metadata?.roomBoundary,
              isNativeWall(node) && [node.curveOffset, node.thickness, node.justification],
            ]
          : null
      if (!areSemanticValuesEqual(boundary(a), boundary(b)))
        for (const node of [a, b]) if (node?.parentId) levels.add(node.parentId)
      if (isNativeSlab(a) || isNativeSlab(b)) {
        const base = (node?: AnyNode) =>
          isNativeSlab(node) && node.plateRole === 'base'
            ? [node.parentId, node.floorHeight, node.referenceFloorElevation]
            : null
        if (!areSemanticValuesEqual(base(a), base(b)))
          for (const node of [a, b]) if (node?.parentId) levels.add(node.parentId)
      }
    }
    for (const parentId of levels) {
      const plates = (nodes: typeof before) =>
        queryNodes(nodes, { type: 'slab', parentId })
          .filter(isNativeSlab)
          .filter((slab) => slab.plateRole === 'base')
      const old = plates(before),
        next = plates(after)
      if (!old.length && !next.length) continue
      const walls = (nodes: typeof before) => queryWalls(nodes, parentId)
      if (
        !old.length ||
        !next.length ||
        [...old, ...next].some(
          (slab) => slab.floorHeight !== undefined && slab.referenceFloorElevation === undefined,
        )
      ) {
        for (const wall of walls(after)) affected.add(wall.id)
        continue
      }
      const faces = (nodes: typeof before) =>
        floorRoomFaces([
          ...walls(nodes),
          ...queryNodes<SeparatorNode>(nodes, { type: 'separator', parentId }),
        ])
      const changed = new Map<string, ReturnType<typeof faces>[number]>()
      for (const room of [...faces(before), ...faces(after)]) {
        const key =
          roomPolygonKey(room.referencePolygon, room.holes) +
          JSON.stringify(
            room.spans.map(({ boundaryId, face, t0, t1 }) => [boundaryId, face, t0, t1]).sort(),
          )
        if (!changed.delete(key)) changed.set(key, room)
      }
      for (const room of changed.values())
        for (const span of room.spans) {
          const node = after[span.boundaryId as AnyNodeId]
          if (isNativeWall(node)) affected.add(node.id)
        }
    }
  }
  preview(
    ids: ReadonlySet<string>,
    live: Readonly<Record<AnyNodeId, AnyNode>> = this.nodes,
  ): Set<AnyNodeId> {
    const affected = new Set<AnyNodeId>()
    this.roomChanges(this.nodes, live, ids, affected)
    for (const id of ids) {
      const node = this.nodes[id as AnyNodeId]
      if (!isNativeSlab(node)) continue
      this.visit(node, affected)
      this.visit(getDrawnNode(node), affected, useDrawnTransforms.getState().get(id)?.position)
    }
    return affected
  }

  update(ids: Iterable<AnyNodeId>) {
    const before = this.nodes
    this.nodes = useScene.document.retainedView().nodes
    const affected = new Set<AnyNodeId>()
    this.roomChanges(before, this.nodes, ids, affected)
    const wallLevels = new Set<string>()
    for (const id of ids) {
      const old = before[id],
        next = this.nodes[id]
      if (old === next) continue
      this.remove(id)
      for (const node of [old, next])
        if (isNativeWall(node) && node.parentId && this.levels.has(node.parentId))
          wallLevels.add(node.parentId)
      this.visit(old, affected)
      if (
        old &&
        (isNativeSlab(old) || isNativeWall(old)) &&
        (next?.type !== old.type || old.parentId !== next.parentId)
      )
        this.grid.handleNodeDeleted(id, old.type, resolveLevelId(old, before))
      if (next && (isNativeSlab(next) || isNativeWall(next))) {
        this.grid.handleNodeCreated(next, resolveLevelId(next, this.nodes))
        this.visit(next, affected)
      }
    }
    // A wall edit can move a grounded slab's outer face without writing its polygon.
    // Compare just the wall-dependent edges in the two indexed level snapshots.
    for (const level of wallLevels) {
      const context = (nodes: typeof before) =>
        prepareSlabPolygonContext({
          walls: [...queryWalls(nodes, level)],
          siblingSlabs: [
            ...queryNodes(nodes, { type: 'slab', parentId: level }).filter(isNativeSlab),
          ],
        })
      const prior = context(before),
        current = context(this.nodes)
      const changed = slabPolygonContextChanges(prior, current)
      for (const slab of current.siblingSlabs) {
        if (slab !== before[slab.id] || !changed(slab)) continue
        const old = getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, prior))
        const next = this.grid.getRenderedSlabPolygon(level, slab)
        if (areSemanticValuesEqual(old, next)) continue
        this.visit(slab, affected, undefined, old)
        this.visit(slab, affected, undefined, next)
        affected.add(slab.id)
      }
    }
    return affected
  }
}
