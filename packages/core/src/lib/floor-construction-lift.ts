import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, SlabNode } from '../schema'
import { hasNativeTrait } from '../schema/element-base-kinds'
import { sampleFenceCenterline } from '../systems/fence/fence-centerline'
import { getWallCurveFrameAt } from '../systems/wall/wall-curve'
import { footprintLift } from './floor-foundation-datum'
import { area, containsPoint, distanceToBoundary, intersection } from './polygon-boolean'

const memo = new WeakMap<object, { version: number; lifts: WeakMap<object, number> }>()
const baseSlabsMemo = new WeakMap<object, { version: number; byLevel: Map<string, SlabNode[]> }>()

const NULL_PARENT_KEY = '__root__'

function queryFloorHeightBaseSlabs(
  nodes: Readonly<Record<string, AnyNode>>,
  parentId: string | null,
): SlabNode[] {
  const bases: SlabNode[] = []
  for (const slab of queryNodes(nodes, { type: 'slab', parentId }).filter((node) =>
    hasNativeTrait(node, 'polygon'),
  )) {
    if (
      hasNativeTrait(slab, 'polygon') &&
      slab.plateRole === 'base' &&
      slab.floorHeight !== undefined &&
      slab.parentId === parentId
    ) {
      bases.push(slab)
    }
  }
  return bases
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

// Construction wholly inside a footprint keeps its authored ground-relative
// height. Deriving this translation avoids feeding lifted decks or ground-pinned
// walls back into the automatic datum that defines the footprint's lift.
export function floorConstructionLift(
  nodes: Readonly<Record<string, AnyNode>>,
  node: AnyNode,
): number {
  const version = nodeRecordVersion(nodes)
  const bases = floorHeightBaseSlabs(nodes, node.parentId, version)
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
      lift = footprintLift(nodes, base)
      break
    }
  }
  cache?.set(node, lift)
  return lift
}

export function liftedManualSlab(
  nodes: Readonly<Record<string, AnyNode>>,
  slab: SlabNode,
): SlabNode {
  if (slab.plateRole || slab.autoFromWalls || slab.boundary === 'auto') return slab
  const lift = floorConstructionLift(nodes, slab)
  return lift ? { ...slab, elevation: slab.elevation + lift } : slab
}
