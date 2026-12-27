import { GROUND_SUPPORT_ID } from '../../hooks/spatial-grid/support-host-id'
import { slabSupportsItemFootprint } from '../../lib/item-slab-support'
import { resolveLevelId } from '../../lib/node-ancestry'
import { getRenderableSlabPolygon } from '../../lib/slab-polygon'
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
  const polygons = new Map(
    slabs.map((slab) => [
      slab.id,
      getRenderableSlabPolygon(slab, {
        walls,
        siblingSlabs: slabs.filter((other) => other.id !== slab.id),
      }),
    ]),
  )
  const footprints = getStairFloorPlacedFootprints(stair, nodes)
  const supports = (slab: SlabNode, footprint: (typeof footprints)[number]) => {
    const position = footprint.position ?? stair.position
    return slabSupportsItemFootprint(slab, { ...footprint, position }, polygons.get(slab.id)!)
  }
  const elevation = (slab: SlabNode) =>
    Number.isFinite(slab.elevation ?? 0.05) ? (slab.elevation ?? 0.05) : 0
  const host = slabs.find((slab) => slab.id === stair.supportSlabId)
  if (host && footprints.some((footprint) => supports(host, footprint)))
    return stair.position[1] + elevation(host)
  const lifts = footprints.map((footprint) => {
    const supported = slabs.filter((slab) => supports(slab, footprint))
    return supported.length ? Math.max(...supported.map(elevation)) : ground
  })
  return stair.position[1] + (lifts.length ? Math.max(...lifts) : ground)
}
