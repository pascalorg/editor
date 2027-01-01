import {
  type AnyNode,
  getLevelElevations,
  getRenderableSlabPolygon,
  isFloorPlate,
  isNativeSlab,
  levelLocalToWorldXZ,
  queryNodes,
  queryWalls,
  type SlabNode,
  type SlabPolygonContext,
  type WallNode,
} from '@pascal-app/core'

/** Each recessed slab of the lowest storey, as it is drawn, where its building stands on the Site. */
export function getRecessedSlabGroundHoles(
  nodes: Record<string, AnyNode>,
): Array<Array<[number, number]>> {
  const levelIndexById = new Map<string, number>()
  let lowestLevelIndex = Number.POSITIVE_INFINITY
  for (const node of queryNodes(nodes, { type: 'level' })) {
    if (node.type !== 'level') continue
    levelIndexById.set(node.id, node.level)
    lowestLevelIndex = Math.min(lowestLevelIndex, node.level)
  }

  const buildingOf = (levelId: string | null) => {
    const buildingId = levelId ? getLevelElevations(nodes).get(levelId)?.buildingId : null
    const building = buildingId ? nodes[buildingId] : undefined
    return building?.type === 'building' ? building : null
  }

  const contexts = new Map<string | null, { walls: WallNode[]; slabs: SlabNode[] }>()
  return queryNodes(nodes, { type: 'slab' })
    .filter(isNativeSlab)
    .filter(
      (node) =>
        node.visible &&
        Array.isArray(node.polygon) &&
        node.polygon.length >= 3 &&
        (node.recessed === true || (isFloorPlate(node) && node.elevation < -1e-4)),
    )
    .filter((slab) => {
      if (!Number.isFinite(lowestLevelIndex)) return true
      const parentLevel = slab.parentId ? levelIndexById.get(slab.parentId) : undefined
      return parentLevel === lowestLevelIndex
    })
    .map((slab) => {
      const levelId = slab.parentId ?? null
      let siblings = contexts.get(levelId)
      if (!siblings) {
        siblings = {
          walls: queryWalls(nodes, levelId),
          slabs: queryNodes(nodes, { parentId: levelId, type: 'slab' }).filter(isNativeSlab),
        }
        contexts.set(levelId, siblings)
      }
      const context: SlabPolygonContext = {
        walls: siblings.walls,
        siblingSlabs: siblings.slabs.filter(
          (sibling) => 'polygon' in sibling && sibling.id !== slab.id,
        ),
      }
      const building = buildingOf(levelId)
      return getRenderableSlabPolygon(slab, context).map(([x, z]) =>
        levelLocalToWorldXZ(building, x, z),
      )
    })
}
