import {
  type AnyNode,
  type AnyNodeId,
  getLevelElevations,
  isNativeSlab,
  levelGradeStanding,
  levelLocalToWorldXZ,
  queryNodes,
  unionPolygons,
} from '@pascal-app/core'

type Ring = [number, number][]

/**
 * World-space rings of the floor openings and slab holes on the level shown below grade, or on
 * every visible level below grade with none shown. The ground pit's dark floor is cut open there,
 * so a shaft or a pit deeper than that floor stays in view.
 */
export function groundPitOpeningRings(
  nodes: Record<AnyNodeId, AnyNode>,
  shownLevelId?: string | null,
): Ring[] {
  const elevations = getLevelElevations(nodes)
  const rings: Ring[] = []
  for (const level of queryNodes(nodes, { type: 'level' })) {
    if (level.type !== 'level' || level.visible === false) continue
    if (shownLevelId && level.id !== shownLevelId) continue
    if (levelGradeStanding(nodes, level.id) === 'at-grade') continue
    const buildingId = elevations.get(level.id)?.buildingId
    const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
    const placed = building?.type === 'building' ? building : null
    const add = (ring: ReadonlyArray<readonly [number, number]>) => {
      if (ring.length >= 3) rings.push(ring.map(([x, z]) => levelLocalToWorldXZ(placed, x, z)))
    }
    for (const opening of queryNodes(nodes, { parentId: level.id, type: 'floor-opening' })) {
      if (opening.type !== 'floor-opening' || opening.visible === false) continue
      if (opening.drawnOn !== 'ceiling') add(opening.polygon)
    }
    for (const slab of queryNodes(nodes, { parentId: level.id, type: 'slab' })) {
      if (!isNativeSlab(slab) || slab.visible === false) continue
      if (slab.recessed !== true) slab.holes?.forEach(add)
    }
  }
  return unionPolygons(rings)
}
