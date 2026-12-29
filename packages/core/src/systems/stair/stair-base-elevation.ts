import { GROUND_SUPPORT_ID } from '../../hooks/spatial-grid/support-host-id'
import { slabSupportsItemFootprint } from '../../lib/item-slab-support'
import { resolveLevelId } from '../../lib/node-ancestry'
import {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  scopeSlabPolygonContext,
} from '../../lib/slab-polygon'
import { slabTerrainHeightAt } from '../../lib/slab-terrain'
import { levelBaseElevationAt } from '../../lib/terrain-support-query'
import { levelById, queryNodes, queryWalls } from '../../runtime/node-queries'
import type { AnyNode, SlabNode, StairNode } from '../../schema'
import { nativeRecord } from '../../schema/element-base-kinds'
import { getStairFloorPlacedFootprints } from './stair-floor-footprints'

export function stairBaseElevation(
  stair: StairNode,
  nodes: Record<string, AnyNode>,
  levelId: string | null,
) {
  const parent = levelById(nodes, stair.parentId)
  if (stair.parentId && !parent) return stair.position[1]
  const level = parent?.id ?? levelId
  if (!level) return stair.position[1]
  const ground = levelBaseElevationAt(nodes, level, stair.position[0], stair.position[2])
  if (stair.supportSlabId === GROUND_SUPPORT_ID) return stair.position[1] + ground
  const onLevel = (node: AnyNode) => nativeRecord(node) && resolveLevelId(node, nodes) === level
  const slabs = queryNodes<SlabNode>(nodes, { type: 'slab' }).filter(onLevel)
  const walls = queryWalls(nodes).filter(onLevel)
  const context = prepareSlabPolygonContext({ walls, siblingSlabs: slabs })
  const polygons = new Map<string, [number, number][]>()
  const polygonOf = (slab: SlabNode) => {
    let polygon = polygons.get(slab.id)
    if (!polygon) {
      polygon = getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, context))
      polygons.set(slab.id, polygon)
    }
    return polygon
  }
  const footprints = getStairFloorPlacedFootprints(stair, nodes)
  const supports = (slab: SlabNode, footprint: (typeof footprints)[number]) => {
    const position = footprint.position ?? stair.position
    return slabSupportsItemFootprint(slab, { ...footprint, position }, polygonOf(slab))
  }
  const elevation = (slab: SlabNode) => {
    const sampled = slabTerrainHeightAt(slab, nodes, stair.position[0], stair.position[2])
    return Number.isFinite(sampled) ? sampled : 0
  }
  const host = slabs.find((slab) => slab.id === stair.supportSlabId)
  if (host && footprints.some((footprint) => supports(host, footprint)))
    return stair.position[1] + elevation(host)
  // The highest floor under a flight carries it, so the lower ones need no outline.
  const highestFirst = [...slabs].sort((a, b) => elevation(b) - elevation(a))
  const lifts = footprints.map((footprint) => {
    const support = highestFirst.find((slab) => supports(slab, footprint))
    return support ? elevation(support) : ground
  })
  return stair.position[1] + (lifts.length ? Math.max(...lifts) : ground)
}
