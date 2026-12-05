import { GROUND_SUPPORT_ID } from '../../hooks/spatial-grid/support-host-id'
import { liftedManualSlab } from '../../lib/floor-construction-lift'
import {
  getSlabSupportElevationForFootprint,
  selectSlabSupportForItem,
} from '../../lib/item-slab-support'
import { resolveLevelId } from '../../lib/node-ancestry'
import { getRenderableSlabPolygon } from '../../lib/slab-polygon'
import { levelBaseElevationAt } from '../../lib/terrain-support-query'
import { queryNodes } from '../../runtime/node-queries'
import type { AnyNode, SlabNode, StairNode, WallNode } from '../../schema'
import { getStairFloorPlacedFootprints } from './stair-floor-footprints'

export function stairBaseElevation(
  stair: StairNode,
  nodes: Record<string, AnyNode>,
  levelId: string | null,
) {
  const parent = stair.parentId ? nodes[stair.parentId] : undefined
  if ((stair.parentId && !parent) || (parent && parent.type !== 'level')) return stair.position[1]
  const level = parent?.type === 'level' ? parent.id : levelId
  if (!level) return stair.position[1]
  const ground = levelBaseElevationAt(nodes, level, stair.position[0], stair.position[2])
  if (stair.supportSlabId === GROUND_SUPPORT_ID) return stair.position[1] + ground
  const slabs: SlabNode[] = []
  const walls: WallNode[] = []
  for (const node of queryNodes(nodes, { type: ['slab', 'wall'] })) {
    if ((node.type !== 'slab' && node.type !== 'wall') || resolveLevelId(node, nodes) !== level)
      continue
    if (node.type === 'slab') slabs.push(liftedManualSlab(nodes, node))
    else walls.push(node)
  }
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
  const elevationAt = (
    slab: SlabNode,
    footprint: {
      position: [number, number, number]
      dimensions: [number, number, number]
      rotation: [number, number, number]
    },
  ) => {
    const sampled = getSlabSupportElevationForFootprint(slab, footprint, polygons.get(slab.id)!)
    return Number.isFinite(sampled) ? sampled : ground
  }
  const resolvedSupports = footprints.map((footprint) => {
    const resolvedFootprint = {
      ...footprint,
      position: (footprint.position ?? stair.position) as [number, number, number],
    }
    return {
      footprint: resolvedFootprint,
      slab: selectSlabSupportForItem(slabs, resolvedFootprint, (slab) => polygons.get(slab.id)!, {
        preferredSlabId: stair.supportSlabId,
      }),
    }
  })
  if (stair.supportSlabId) {
    const preferred = nodes[stair.supportSlabId]
    const prefersBase =
      preferred?.type === 'slab' && preferred.parentId === level && preferred.plateRole === 'base'
    let pinned = Number.NEGATIVE_INFINITY
    for (const { slab, footprint } of resolvedSupports) {
      if (
        slab &&
        (slab.id === stair.supportSlabId || (prefersBase && slab.plateRole === 'platform'))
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
