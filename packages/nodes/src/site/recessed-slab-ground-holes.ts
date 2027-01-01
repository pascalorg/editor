import {
  type AnyNode,
  type AnyNodeId,
  getLevelElevations,
  getRenderableSlabPolygon,
  groundOverFloor,
  isFloorPlate,
  isNativeSlab,
  levelLocalToWorldXZ,
  queryNodes,
  queryWalls,
  type Ring,
  type SlabNode,
  type TerrainField,
  terrainFieldOverLevel,
  type WallNode,
} from '@pascal-app/core'
import { groundOpeningOwner, pitFloorY } from './pit-floor'

type Nodes = Readonly<Record<string, AnyNode>>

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
    if (groundOpeningOwner(slab) !== null) return slab.polygon
    const { walls, slabs } = contextOf(levelId)
    const siblingSlabs = slabs.filter((sibling) => 'polygon' in sibling && sibling.id !== slab.id)
    const building = buildingOf(levelId)
    return getRenderableSlabPolygon(slab, { walls, siblingSlabs }).map(([x, z]) =>
      levelLocalToWorldXZ(building, x, z),
    )
  }
}

/**
 * Where a recessed slab of the lowest storey is dug into the ground, in the plan of the Site: as it is
 * drawn, and where its building stands. Null where it is not dug. Whether the ground stands over its
 * floor there is for `groundOverFloor` to say.
 */
export const recessedGroundRing = (nodes: Nodes, slab: SlabNode): Ring | null =>
  ringReader(nodes)(slab)

/**
 * Where the slabs of the scene open the ground: the {@link recessedGroundRing} of each, as far as the
 * ground stands over its floor (`pitFloorY`). A pit whose building lifts it clear opens nothing.
 */
export function getRecessedSlabGroundHoles(nodes: Nodes): Ring[] {
  const ringOf = ringReader(nodes)
  const fields = new Map<string, TerrainField | null>()
  const fieldOver = (levelId: string | null) => {
    const level = levelId ? nodes[levelId] : undefined
    if (level?.type !== 'level') return null
    let field = fields.get(level.id)
    if (field === undefined) {
      field = terrainFieldOverLevel(nodes as Record<AnyNodeId, AnyNode>, level)
      fields.set(level.id, field)
    }
    return field
  }
  return queryNodes(nodes, { type: 'slab' })
    .filter(isNativeSlab)
    .flatMap((slab) => {
      const ring = ringOf(slab)
      return ring ? groundOverFloor(ring, pitFloorY(nodes, slab), fieldOver(slab.parentId)) : []
    })
}
