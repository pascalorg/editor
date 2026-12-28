import { GROUND_SUPPORT_ID } from '../../hooks/spatial-grid/support-host-id'
import { floorConstructionLift, liftedManualSlab } from '../../lib/floor-construction-lift'
import { floorFinishTopAt } from '../../lib/floor-script'
import {
  getSlabSupportElevationForFootprint,
  pointInSolidSlab,
  selectSlabSupportForItem,
} from '../../lib/item-slab-support'
import { getRenderableSlabPolygon } from '../../lib/slab-polygon'
import { levelBaseElevationAt } from '../../lib/terrain-support-query'
import type { AnyNode, SlabNode, WallNode } from '../../schema'
import { isNativeSlab, isNativeWall } from '../../schema/element-base-kinds'
import { hasSlabSlope } from '../../systems/slab/slab-slope'
import type { Nodes } from './walls'

type Footprint = {
  position: [number, number, number]
  dimensions: [number, number, number]
  rotation: [number, number, number]
}

type LevelSlabs = { slabs: SlabNode[]; polygons: Map<string, [number, number][]> }

/** Per-level slabs and their rendered outlines, built once per query. */
export type SupportCache = Map<string, LevelSlabs>

function slabsOf(nodes: Nodes, levelId: string, cache: SupportCache): LevelSlabs {
  const hit = cache.get(levelId)
  if (hit) return hit
  const on = Object.values(nodes).filter((node) => node.parentId === levelId)
  const slabs = on
    .filter((node): node is SlabNode => isNativeSlab(node))
    .map((slab) => liftedManualSlab(nodes as Record<string, AnyNode>, slab))
  const walls = on.filter((node): node is WallNode => isNativeWall(node))
  const polygons = new Map(
    slabs.map((slab) => [
      slab.id,
      getRenderableSlabPolygon(slab, {
        walls,
        siblingSlabs: slabs.filter((other) => other.id !== slab.id),
      }),
    ]),
  )
  const made = { slabs, polygons }
  cache.set(levelId, made)
  return made
}

function slabSurfaceElevation(
  nodes: Nodes,
  levelId: string,
  slab: SlabNode,
  footprint: Footprint,
  renderedPolygon: [number, number][],
): number {
  const [x, , z] = footprint.position
  const finished = floorFinishTopAt(nodes as Record<string, AnyNode>, levelId, slab.id, x, z)
  return Number.isFinite(finished)
    ? finished!
    : getSlabSupportElevationForFootprint(slab, footprint, renderedPolygon)
}

/**
 * The level-local height of the floor under a floor-placed node, by the election the editor makes:
 * the slab its footprint overlaps (the one it is pinned to, else the highest), else the ground.
 */
export function floorUnder(
  node: AnyNode & { supportSlabId?: string },
  footprint: Footprint,
  nodes: Nodes,
  levelId: string,
  cache: SupportCache,
): number {
  const [x, , z] = footprint.position
  const ground = () =>
    levelBaseElevationAt(nodes as Record<string, AnyNode>, levelId, x, z) +
    floorConstructionLift(nodes, node)
  if (node.supportSlabId === GROUND_SUPPORT_ID) return ground()
  const { slabs, polygons } = slabsOf(nodes, levelId, cache)
  const winner = selectSlabSupportForItem(slabs, footprint, (slab) => polygons.get(slab.id)!, {
    preferredSlabId: node.supportSlabId,
  })
  return winner
    ? slabSurfaceElevation(nodes, levelId, winner, footprint, polygons.get(winner.id)!)
    : ground()
}

export function floorUnderFootprints(
  node: AnyNode & { supportSlabId?: string },
  footprints: readonly Footprint[],
  origin: readonly [number, number, number],
  nodes: Nodes,
  levelId: string,
  cache: SupportCache,
): number {
  const ground = () =>
    levelBaseElevationAt(nodes as Record<string, AnyNode>, levelId, origin[0], origin[2]) +
    floorConstructionLift(nodes, node)
  if (node.supportSlabId === GROUND_SUPPORT_ID || footprints.length === 0) return ground()
  const { slabs, polygons } = slabsOf(nodes, levelId, cache)
  const pinnedSlab =
    node.supportSlabId && footprints.length > 1
      ? slabs.find((slab) => slab.id === node.supportSlabId)
      : undefined
  let pinnedOriginCap: number | undefined
  if (pinnedSlab && hasSlabSlope(pinnedSlab)) {
    const pinnedOutline = polygons.get(pinnedSlab.id)!
    let originMax = Number.NEGATIVE_INFINITY
    for (const footprint of footprints) {
      if (
        !pointInSolidSlab(
          footprint.position[0],
          footprint.position[2],
          pinnedOutline,
          pinnedSlab.holes,
        )
      ) {
        continue
      }
      const elev = getSlabSupportElevationForFootprint(pinnedSlab, footprint, pinnedOutline)
      if (elev > originMax) originMax = elev
    }
    if (originMax !== Number.NEGATIVE_INFINITY) pinnedOriginCap = originMax
  }
  const supports = footprints.map((footprint) => ({
    footprint,
    slab: selectSlabSupportForItem(slabs, footprint, (slab) => polygons.get(slab.id)!, {
      preferredSlabId: node.supportSlabId,
      originFloorCap: pinnedOriginCap,
    }),
  }))
  if (node.supportSlabId) {
    const prefersBase = slabs.some((s) => s.id === node.supportSlabId && s.plateRole === 'base')
    let pinned = Number.NEGATIVE_INFINITY
    for (const { slab, footprint } of supports) {
      if (
        slab &&
        (slab.id === node.supportSlabId || (prefersBase && slab.plateRole === 'platform'))
      ) {
        const elevation = slabSurfaceElevation(
          nodes,
          levelId,
          slab,
          footprint,
          polygons.get(slab.id)!,
        )
        if (elevation > pinned) pinned = elevation
      }
    }
    if (pinned !== Number.NEGATIVE_INFINITY) return pinned
  }
  return Math.max(
    ...supports.map(({ slab, footprint }) =>
      slab
        ? slabSurfaceElevation(nodes, levelId, slab, footprint, polygons.get(slab.id)!)
        : ground(),
    ),
  )
}

/** Whether a node, or anything it hangs from, is hidden. */
export function isHidden(node: AnyNode, nodes: Nodes): boolean {
  // A scene loaded for inspection may hold nodes that contain each other.
  const passed = new Set<AnyNode>()
  for (
    let current: AnyNode | undefined = node;
    current && !passed.has(current);
    current = current.parentId ? nodes[current.parentId] : undefined
  ) {
    if (current.visible === false && current?.type !== 'site') return true
    passed.add(current)
  }
  return false
}
