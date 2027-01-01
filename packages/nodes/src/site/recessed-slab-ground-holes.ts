import {
  type AnyNode,
  type AnyNodeId,
  getLevelElevations,
  getRenderableSlabPolygon,
  isFloorPlate,
  isNativeSlab,
  levelLocalToWorldXZ,
  queryNodes,
  queryWalls,
  type Ring,
  type SlabNode,
  type WallNode,
} from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode>>

/**
 * The slab stands for an opening that a plugin keeps in the ground (`poolGroundOpeningFor` of its
 * metadata: a pool, or the channel between two). It hangs under a level as any slab, but its
 * outline is in the plan of the Site, where the plugin has already placed it.
 */
const drawnOnSite = (slab: SlabNode): boolean =>
  typeof (slab.metadata as Record<string, unknown> | undefined)?.poolGroundOpeningFor === 'string'

/** Reads, slab by slab, what {@link recessedGroundRing} answers in one state of a scene. */
function ringReader(nodes: Nodes): (slab: SlabNode) => Ring | null {
  const levelIndexById = new Map<string, number>()
  let lowestLevelIndex = Number.POSITIVE_INFINITY
  for (const node of queryNodes(nodes, { type: 'level' })) {
    if (node.type !== 'level') continue
    levelIndexById.set(node.id, node.level)
    lowestLevelIndex = Math.min(lowestLevelIndex, node.level)
  }
  const onLowestStorey = (levelId: string | null) =>
    !Number.isFinite(lowestLevelIndex) ||
    (levelId !== null && levelIndexById.get(levelId) === lowestLevelIndex)

  const buildingOf = (levelId: string | null) => {
    const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
    const buildingId = levelId ? elevations.get(levelId)?.buildingId : null
    const building = buildingId ? nodes[buildingId] : undefined
    return building?.type === 'building' ? building : null
  }

  const contexts = new Map<string | null, { walls: WallNode[]; slabs: SlabNode[] }>()
  const contextOf = (levelId: string | null) => {
    let context = contexts.get(levelId)
    if (!context) {
      context = {
        walls: queryWalls(nodes, levelId),
        slabs: queryNodes(nodes, { parentId: levelId, type: 'slab' }).filter(isNativeSlab),
      }
      contexts.set(levelId, context)
    }
    return context
  }

  return (slab) => {
    if (!slab.visible || !Array.isArray(slab.polygon) || slab.polygon.length < 3) return null
    if (slab.recessed !== true && !(isFloorPlate(slab) && slab.elevation < -1e-4)) return null
    const levelId = slab.parentId ?? null
    if (!onLowestStorey(levelId)) return null
    if (drawnOnSite(slab)) return slab.polygon
    const { walls, slabs } = contextOf(levelId)
    const siblingSlabs = slabs.filter((sibling) => 'polygon' in sibling && sibling.id !== slab.id)
    const building = buildingOf(levelId)
    return getRenderableSlabPolygon(slab, { walls, siblingSlabs }).map(([x, z]) =>
      levelLocalToWorldXZ(building, x, z),
    )
  }
}

/**
 * Where a recessed slab of the lowest storey opens the ground, in the plan of the Site: as it is
 * drawn, and where its building stands. Null where it opens none. The one answer for all who cut the
 * ground over it: the page, an export, a walk of either.
 */
export const recessedGroundRing = (nodes: Nodes, slab: SlabNode): Ring | null =>
  ringReader(nodes)(slab)

/** {@link recessedGroundRing} of every slab of the scene that opens the ground. */
export function getRecessedSlabGroundHoles(nodes: Nodes): Ring[] {
  const ringOf = ringReader(nodes)
  return queryNodes(nodes, { type: 'slab' })
    .filter(isNativeSlab)
    .flatMap((slab) => {
      const ring = ringOf(slab)
      return ring ? [ring] : []
    })
}
