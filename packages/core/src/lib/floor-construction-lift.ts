import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, SlabNode } from '../schema'
import { hasNativeTrait, isNativeSlab } from '../schema/element-base-kinds'
import { sampleFenceCenterline } from '../systems/fence/fence-centerline'
import { getWallCurveFrameAt } from '../systems/wall/wall-curve'
import { footprintLift } from './floor-foundation-datum'
import {
  type Bounds2D,
  type Bounds2DBranch,
  boundsOverlap,
  buildBounds2DBranch,
  polygonBounds,
} from './item-slab-support'
import { area, containsPoint, distanceToBoundary, intersection } from './polygon-boolean'
import { automaticRoomBaseElevations } from './room-floor-feasibility'
import { isDrapedSurface } from './site-flatwork'

const memo = new WeakMap<object, { version: number; lifts: WeakMap<object, number> }>()
const baseSlabsMemo = new WeakMap<object, { version: number; byLevel: Map<string, SlabNode[]> }>()

const NULL_PARENT_KEY = '__root__'

/** A base plate given a height of its own: what lifts the construction standing on it. */
function isFloorHeightBase(node: AnyNode): node is SlabNode {
  return (
    hasNativeTrait(node, 'polygon') && node.plateRole === 'base' && node.floorHeight !== undefined
  )
}

function queryFloorHeightBaseSlabs(
  nodes: Readonly<Record<string, AnyNode>>,
  parentId: string | null,
): SlabNode[] {
  return queryNodes(nodes, { type: 'slab', parentId }).filter(isFloorHeightBase)
}

function floorHeightBaseSlabs(
  nodes: Readonly<Record<string, AnyNode>>,
  parentId: string | null,
  version: number | undefined,
): SlabNode[] {
  if (version === undefined) return queryFloorHeightBaseSlabs(nodes, parentId)
  let entry = baseSlabsMemo.get(nodes)
  if (!entry || entry.version !== version) {
    entry = { version, byLevel: new Map() }
    baseSlabsMemo.set(nodes, entry)
  }
  const key = parentId ?? NULL_PARENT_KEY
  let bases = entry.byLevel.get(key)
  if (!bases) {
    bases = queryFloorHeightBaseSlabs(nodes, parentId)
    entry.byLevel.set(key, bases)
  }
  return bases
}

type IndexedBaseSlab = { slab: SlabNode; order: number; bounds: Bounds2D }

/** The base plates of one level that lift what stands on them, found by plan bounds. */
export type BaseSlabIndex = {
  readonly slabs: readonly SlabNode[]
  readonly root: Bounds2DBranch<IndexedBaseSlab> | null
}

export function createBaseSlabIndex(levelSlabs: readonly AnyNode[]): BaseSlabIndex {
  const slabs = levelSlabs.filter(isFloorHeightBase)
  const entries = slabs.flatMap((slab, order): IndexedBaseSlab[] => {
    const bounds = polygonBounds(slab.polygon)
    return bounds ? [{ slab, order, bounds }] : []
  })
  return { slabs, root: entries.length > 0 ? buildBounds2DBranch(entries) : null }
}

function planBoundsOf(node: AnyNode): Bounds2D | null | undefined {
  if (hasNativeTrait(node, 'polygon')) return polygonBounds(node.polygon)
  if (hasNativeTrait(node, 'joins') || node.type === 'fence') return undefined
  if (!('position' in node) || !Array.isArray(node.position)) return undefined
  const [x, , z] = node.position as [number, number, number]
  return { minX: x, maxX: x, minZ: z, maxZ: z }
}

/** The indexed base plates a node may stand on, in their level's order. */
function basesUnder(index: BaseSlabIndex, node: AnyNode): readonly SlabNode[] {
  const bounds = planBoundsOf(node)
  if (bounds === undefined) return index.slabs
  if (!bounds || !index.root) return []
  const padded: Bounds2D = {
    minX: bounds.minX - 1e-4,
    maxX: bounds.maxX + 1e-4,
    minZ: bounds.minZ - 1e-4,
    maxZ: bounds.maxZ + 1e-4,
  }
  const matches: IndexedBaseSlab[] = []
  const visit = (branch: Bounds2DBranch<IndexedBaseSlab>) => {
    if (!boundsOverlap(padded, branch)) return
    if (branch.entry) {
      matches.push(branch.entry)
      return
    }
    if (branch.left) visit(branch.left)
    if (branch.right) visit(branch.right)
  }
  visit(index.root)
  return matches.sort((a, b) => a.order - b.order).map((entry) => entry.slab)
}

/** Each base plate's lift, worked out once, with its level's automatic floors read once. */
export function createBaseLiftLookup(
  nodes: Readonly<Record<string, AnyNode>>,
): (base: SlabNode) => number {
  const lifts = new Map<string, number>()
  const levels = new Map<string, ReadonlyMap<string, number>>()
  const placementsForLevel = (levelId: string) => {
    let placements = levels.get(levelId)
    if (!placements) {
      placements = automaticRoomBaseElevations(nodes, levelId)
      levels.set(levelId, placements)
    }
    return placements
  }
  return (base) => {
    let lift = lifts.get(base.id)
    if (lift === undefined) {
      lift = footprintLift(nodes, base, placementsForLevel)
      lifts.set(base.id, lift)
    }
    return lift
  }
}

// Construction wholly inside a footprint keeps its authored ground-relative
// height. Deriving this translation avoids feeding lifted decks or ground-pinned
// walls back into the automatic datum that defines the footprint's lift.
// A pass over many nodes gives its level's base plates and their lifts: a record
// without a version has no memo, and would be read whole again for every node.
export function floorConstructionLift(
  nodes: Readonly<Record<string, AnyNode>>,
  node: AnyNode,
  candidateBaseSlabs?: BaseSlabIndex,
  getBaseLift: (base: SlabNode) => number = (base) => footprintLift(nodes, base),
): number {
  // A draped surface follows the ground itself, not the house lifted over it.
  if (isNativeSlab(node) && isDrapedSurface(node)) return 0
  const version = nodeRecordVersion(nodes)
  const bases = candidateBaseSlabs
    ? basesUnder(candidateBaseSlabs, node).filter((base) => base.parentId === node.parentId)
    : floorHeightBaseSlabs(nodes, node.parentId, version)
  if (bases.length === 0) return 0
  let cache: WeakMap<object, number> | undefined
  if (version !== undefined) {
    let cacheEntry = memo.get(nodes)
    if (!cacheEntry || cacheEntry.version !== version) {
      cacheEntry = { version, lifts: new WeakMap() }
      memo.set(nodes, cacheEntry)
    }
    cache = cacheEntry.lifts
    const hit = cache.get(node)
    if (hit !== undefined) return hit
  }
  let lift = 0
  for (const base of bases) {
    const polygon = [{ outer: base.polygon, holes: [] }]
    const inside = (point: [number, number]) =>
      containsPoint(polygon, point) || distanceToBoundary(polygon, point) < 1e-6
    let covered = false
    if (hasNativeTrait(node, 'polygon'))
      covered =
        area(intersection(polygon, node.polygon)) >=
        area([{ outer: node.polygon, holes: [] }]) - 1e-6
    else if (hasNativeTrait(node, 'joins'))
      covered = Array.from({ length: node.curveOffset ? 33 : 3 }, (_, i) => {
        const p = getWallCurveFrameAt(node, i / (node.curveOffset ? 32 : 2)).point
        return inside([p.x, p.y])
      }).every(Boolean)
    else if (node.type === 'fence')
      covered = sampleFenceCenterline(node, 64).every((point) => inside([point.x, point.y]))
    else if ('position' in node && Array.isArray(node.position))
      covered = inside([node.position[0], node.position[2]])
    if (covered) {
      lift = getBaseLift(base)
      break
    }
  }
  cache?.set(node, lift)
  return lift
}

export function liftedManualSlab(
  nodes: Readonly<Record<string, AnyNode>>,
  slab: SlabNode,
  candidateBaseSlabs?: BaseSlabIndex,
  getBaseLift?: (base: SlabNode) => number,
): SlabNode {
  if (slab.plateRole || slab.autoFromWalls || slab.boundary === 'auto') return slab
  const lift = floorConstructionLift(nodes, slab, candidateBaseSlabs, getBaseLift)
  return lift ? { ...slab, elevation: slab.elevation + lift } : slab
}
