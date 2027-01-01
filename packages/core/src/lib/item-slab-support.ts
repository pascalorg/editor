import type { SlabNode } from '../schema'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { pointInPolygon, SUPPORT_ELEVATION_EPSILON } from '../systems/slab/slab-support'
import { itemOverlapsPolygon } from './item-polygon-overlap'

type Footprint = {
  position: [number, number, number]
  dimensions: [number, number, number]
  rotation: [number, number, number]
}

const AABB_OVERLAP_EPSILON = 0.05

const authoredElevation = (slab: SlabNode): number => slab.elevation ?? DEFAULT_SLAB_ELEVATION

export type Bounds2D = {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

export type FloorSupportFootprint = Footprint & {
  supportSlabId?: string | null
}

export type PreparedSupportSlab = {
  slab: SlabNode
  renderedPolygon: [number, number][]
  bounds: Bounds2D | null
}

type IndexedSupportSlab = {
  prepared: PreparedSupportSlab
  order: number
  bounds: Bounds2D
}

export type Bounds2DBranch<T> = Bounds2D & {
  left?: Bounds2DBranch<T>
  right?: Bounds2DBranch<T>
  entry?: T
}

export type PreparedSupportSlabIndex = {
  readonly kind: 'prepared-support-slab-index'
  readonly root: Bounds2DBranch<IndexedSupportSlab> | null
  readonly byId: ReadonlyMap<string, { prepared: PreparedSupportSlab; order: number }>
}

function unionBounds2D(entries: ReadonlyArray<{ bounds: Bounds2D }>): Bounds2D {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const { bounds } of entries) {
    if (bounds.minX < minX) minX = bounds.minX
    if (bounds.maxX > maxX) maxX = bounds.maxX
    if (bounds.minZ < minZ) minZ = bounds.minZ
    if (bounds.maxZ > maxZ) maxZ = bounds.maxZ
  }
  return { minX, maxX, minZ, maxZ }
}

function boundsArea2D(bounds: Bounds2D): number {
  return Math.max(0, bounds.maxX - bounds.minX) * Math.max(0, bounds.maxZ - bounds.minZ)
}

function boundsHalfPerimeter2D(bounds: Bounds2D): number {
  return Math.max(0, bounds.maxX - bounds.minX) + Math.max(0, bounds.maxZ - bounds.minZ)
}

/** Build a 2D BVH using SAH cost on child splits so elongated stacked boxes avoid quadratic O(N^2) scans. */
export function buildBounds2DBranch<T extends { bounds: Bounds2D; order: number }>(
  entries: readonly T[],
): Bounds2DBranch<T> {
  if (entries.length === 1) {
    const only = entries[0]!
    return { ...only.bounds, entry: only }
  }
  const whole = unionBounds2D(entries)
  if (entries.length === 2) {
    const first = entries[0]!
    const second = entries[1]!
    return {
      ...whole,
      left: { ...first.bounds, entry: first },
      right: { ...second.bounds, entry: second },
    }
  }
  const byX = [...entries].sort(
    (a, b) =>
      a.bounds.minX + a.bounds.maxX - (b.bounds.minX + b.bounds.maxX) ||
      a.bounds.minZ + a.bounds.maxZ - (b.bounds.minZ + b.bounds.maxZ) ||
      a.order - b.order,
  )
  const byZ = [...entries].sort(
    (a, b) =>
      a.bounds.minZ + a.bounds.maxZ - (b.bounds.minZ + b.bounds.maxZ) ||
      a.bounds.minX + a.bounds.maxX - (b.bounds.minX + b.bounds.maxX) ||
      a.order - b.order,
  )
  const mid = Math.floor(entries.length / 2)
  const leftX = unionBounds2D(byX.slice(0, mid))
  const rightX = unionBounds2D(byX.slice(mid))
  const leftZ = unionBounds2D(byZ.slice(0, mid))
  const rightZ = unionBounds2D(byZ.slice(mid))

  const areaCostX = boundsArea2D(leftX) + boundsArea2D(rightX)
  const areaCostZ = boundsArea2D(leftZ) + boundsArea2D(rightZ)
  let splitX: boolean
  if (Math.abs(areaCostX - areaCostZ) > 1e-9 * Math.max(1, areaCostX, areaCostZ)) {
    splitX = areaCostX < areaCostZ
  } else {
    const perimX = boundsHalfPerimeter2D(leftX) + boundsHalfPerimeter2D(rightX)
    const perimZ = boundsHalfPerimeter2D(leftZ) + boundsHalfPerimeter2D(rightZ)
    if (Math.abs(perimX - perimZ) > 1e-9 * Math.max(1, perimX, perimZ)) {
      splitX = perimX < perimZ
    } else {
      const centerSpanX =
        byX[byX.length - 1]!.bounds.minX +
        byX[byX.length - 1]!.bounds.maxX -
        (byX[0]!.bounds.minX + byX[0]!.bounds.maxX)
      const centerSpanZ =
        byZ[byZ.length - 1]!.bounds.minZ +
        byZ[byZ.length - 1]!.bounds.maxZ -
        (byZ[0]!.bounds.minZ + byZ[0]!.bounds.maxZ)
      if (Math.abs(centerSpanX - centerSpanZ) > 1e-9 * Math.max(1, centerSpanX, centerSpanZ)) {
        splitX = centerSpanX > centerSpanZ
      } else {
        splitX = whole.maxX - whole.minX >= whole.maxZ - whole.minZ
      }
    }
  }
  const chosen = splitX ? byX : byZ
  return {
    ...whole,
    left: buildBounds2DBranch(chosen.slice(0, mid)),
    right: buildBounds2DBranch(chosen.slice(mid)),
  }
}

export function createPreparedSupportSlabIndex(
  preparedSlabs: readonly PreparedSupportSlab[],
): PreparedSupportSlabIndex {
  const byId = new Map<string, { prepared: PreparedSupportSlab; order: number }>()
  const entries: IndexedSupportSlab[] = []
  for (let order = 0; order < preparedSlabs.length; order += 1) {
    const prepared = preparedSlabs[order]!
    byId.set(prepared.slab.id, { prepared, order })
    if (prepared.bounds) entries.push({ prepared, order, bounds: prepared.bounds })
  }
  return {
    kind: 'prepared-support-slab-index',
    root: entries.length > 0 ? buildBounds2DBranch(entries) : null,
    byId,
  }
}

function isPreparedSupportSlabIndex(
  value: readonly PreparedSupportSlab[] | PreparedSupportSlabIndex,
): value is PreparedSupportSlabIndex {
  return (
    !Array.isArray(value) &&
    (value as PreparedSupportSlabIndex).kind === 'prepared-support-slab-index'
  )
}

function queryPreparedSupportSlabIndex(
  index: PreparedSupportSlabIndex,
  itemBounds: Bounds2D,
  supportSlabId?: string | null,
): PreparedSupportSlab[] {
  const matches: { prepared: PreparedSupportSlab; order: number }[] = []
  const visit = (branch: Bounds2DBranch<IndexedSupportSlab>) => {
    if (!boundsOverlap(itemBounds, branch)) return
    if (branch.entry) {
      matches.push({ prepared: branch.entry.prepared, order: branch.entry.order })
      return
    }
    if (branch.left) visit(branch.left)
    if (branch.right) visit(branch.right)
  }
  if (index.root) visit(index.root)
  if (supportSlabId) {
    const preferred = index.byId.get(supportSlabId)
    if (preferred && !matches.some((entry) => entry.order === preferred.order)) {
      matches.push(preferred)
    }
  }
  if (matches.length > 1) matches.sort((a, b) => a.order - b.order)
  return matches.map((entry) => entry.prepared)
}

export function polygonBounds(polygon: ReadonlyArray<readonly [number, number]>): Bounds2D | null {
  if (polygon.length === 0) return null
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const [x, z] of polygon) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minZ, maxZ }
}

export function itemFootprintBounds(footprint: Footprint): Bounds2D {
  const [x, , z] = footprint.position
  const [dx, dy, dz] = footprint.dimensions
  const [rx, ry, rz] = footprint.rotation
  let halfX: number
  let halfZ: number
  if (rx !== 0 || rz !== 0) {
    const r = 0.5 * Math.hypot(dx, dy, dz)
    halfX = r
    halfZ = r
  } else {
    const cos = Math.abs(Math.cos(ry))
    const sin = Math.abs(Math.sin(ry))
    halfX = 0.5 * (Math.abs(dx) * cos + Math.abs(dz) * sin)
    halfZ = 0.5 * (Math.abs(dx) * sin + Math.abs(dz) * cos)
  }
  return {
    minX: x - halfX - AABB_OVERLAP_EPSILON,
    maxX: x + halfX + AABB_OVERLAP_EPSILON,
    minZ: z - halfZ - AABB_OVERLAP_EPSILON,
    maxZ: z + halfZ + AABB_OVERLAP_EPSILON,
  }
}

export function boundsOverlap(a: Bounds2D, b: Bounds2D): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ
}

export function selectFromPreparedSupportSlabs(
  preparedSlabs: readonly PreparedSupportSlab[] | PreparedSupportSlabIndex,
  footprint: FloorSupportFootprint,
  elevationOf: (slab: SlabNode) => number = authoredElevation,
): { slab: SlabNode; elevation: number } | null {
  const itemBounds = itemFootprintBounds(footprint)
  const candidates = isPreparedSupportSlabIndex(preparedSlabs)
    ? queryPreparedSupportSlabIndex(preparedSlabs, itemBounds, footprint.supportSlabId)
    : preparedSlabs.filter(
        ({ slab, bounds }) =>
          slab.id === footprint.supportSlabId ||
          (bounds !== null && boundsOverlap(itemBounds, bounds)),
      )
  if (candidates.length === 0) return null
  const slabs: SlabNode[] = []
  const renderedPolygons = new Map<string, [number, number][]>()
  for (const { slab, renderedPolygon } of candidates) {
    slabs.push(slab)
    renderedPolygons.set(slab.id, renderedPolygon)
  }
  const winner = selectSlabSupportForItem(
    slabs,
    footprint,
    (slab) => renderedPolygons.get(slab.id) ?? slab.polygon,
    { preferredSlabId: footprint.supportSlabId, elevationOf },
  )
  return winner ? { slab: winner, elevation: elevationOf(winner) } : null
}

export function slabSupportsItemFootprint(
  slab: SlabNode,
  footprint: Footprint,
  renderedPolygon: [number, number][],
): boolean {
  const { position, dimensions, rotation } = footprint
  return (
    slab.polygon.length >= 3 &&
    itemOverlapsPolygon(position, dimensions, rotation, renderedPolygon, 0.01) &&
    !(slab.holes ?? []).some(
      (hole) => hole.length >= 3 && pointInPolygon(position[0], position[2], hole),
    )
  )
}

/** Rendered polygons may come from the placement cache or a headless scene snapshot. */
export function selectSlabSupportForItem(
  slabs: Iterable<SlabNode>,
  footprint: Footprint,
  renderedPolygon: (slab: SlabNode) => [number, number][],
  options: {
    maxElevation?: number | null
    preferredSlabId?: string | null
    /** The slab's height where the item stands: a draped slab's follows the ground. */
    elevationOf?: (slab: SlabNode) => number
  } = {},
): SlabNode | undefined {
  const { maxElevation, preferredSlabId, elevationOf = authoredElevation } = options
  if (maxElevation == null && preferredSlabId === 'ground') return
  let highest: SlabNode | undefined
  let highestElevation = Number.NEGATIVE_INFINITY
  let preferred: SlabNode | undefined
  let covering: SlabNode | undefined
  let coveringElevation = Number.NEGATIVE_INFINITY
  let prefersBase = false
  for (const slab of slabs) {
    if (slab.id === preferredSlabId && slab.plateRole === 'base') prefersBase = true
    const elevation = elevationOf(slab)
    if (maxElevation != null && elevation > maxElevation + SUPPORT_ELEVATION_EPSILON) continue
    if (!slabSupportsItemFootprint(slab, footprint, renderedPolygon(slab))) continue
    if (!highest || elevation > highestElevation) {
      highest = slab
      highestElevation = elevation
    }
    if (slab.id === preferredSlabId) preferred = slab
    if (slab.plateRole === 'platform' && (!covering || elevation > coveringElevation)) {
      covering = slab
      coveringElevation = elevation
    }
  }
  if (maxElevation == null) {
    if (prefersBase && covering) return covering
    if (preferred) return preferred
  }
  return highest
}
