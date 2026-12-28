import { GROUND_SUPPORT_ID } from '../../hooks/spatial-grid/support-host-id'
import { liftedManualSlab } from '../../lib/floor-construction-lift'
import {
  getPinnedSlopedOriginCap,
  getSlabSupportElevationForFootprint,
  selectSlabSupportForItem,
  slabSupportsItemFootprint,
} from '../../lib/item-slab-support'
import { resolveLevelId } from '../../lib/node-ancestry'
import {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  scopeSlabPolygonContext,
} from '../../lib/slab-polygon'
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
  const slabs = queryNodes<SlabNode>(nodes, { type: 'slab' })
    .filter(onLevel)
    .map((slab) => liftedManualSlab(nodes, slab))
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
  const elevationAt = (
    slab: SlabNode,
    footprint: {
      position: [number, number, number]
      dimensions: [number, number, number]
      rotation: [number, number, number]
    },
  ) => {
    const sampled = getSlabSupportElevationForFootprint(slab, footprint, polygonOf(slab))
    return Number.isFinite(sampled) ? sampled : ground
  }
  const resolvedFootprints = footprints.map((footprint) => ({
    ...footprint,
    position: (footprint.position ?? stair.position) as [number, number, number],
  }))
  const preferred = stair.supportSlabId
    ? slabs.find((s) => s.id === stair.supportSlabId)
    : undefined
  const pinnedOriginCap = preferred
    ? getPinnedSlopedOriginCap(preferred, resolvedFootprints, polygonOf, () => slabs)
    : undefined
  const resolvedSupports = resolvedFootprints.map((resolvedFootprint) => ({
    footprint: resolvedFootprint,
    slab: selectSlabSupportForItem(slabs, resolvedFootprint, polygonOf, {
      preferredSlabId: stair.supportSlabId,
      originFloorCap: pinnedOriginCap,
    }),
  }))
  if (stair.supportSlabId) {
    const prefersBase = preferred?.plateRole === 'base'
    let pinned = Number.NEGATIVE_INFINITY
    for (const { slab, footprint } of resolvedSupports) {
      if (
        slab &&
        (slab.id === stair.supportSlabId ||
          (prefersBase &&
            slab.plateRole === 'platform' &&
            slabSupportsItemFootprint(preferred, footprint, polygonOf(preferred))))
      ) {
        const elev = elevationAt(slab, footprint)
        if (elev > pinned) pinned = elev
      }
    }
    if (pinned !== Number.NEGATIVE_INFINITY) return stair.position[1] + pinned
  }
  const lifts = resolvedSupports.map(({ slab, footprint }) =>
    slab ? elevationAt(slab, footprint) : ground,
  )
  return stair.position[1] + (lifts.length ? Math.max(...lifts) : ground)
}
