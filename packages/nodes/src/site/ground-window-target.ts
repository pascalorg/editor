import {
  type AnyNode,
  type AnyNodeId,
  atGradeBuildingGroundBox,
  type GroundBox,
  resolveSiteTerrainVersion,
  terrainBetweenEyeAndBox,
} from '@pascal-app/core'

type Nodes = Record<AnyNodeId, AnyNode>
type View = {
  groundWindowBox: GroundBox | null
  hideLevelsAboveSelection: boolean
  gradeStanding: string
  selection: { buildingId: string | null }
}

/** Ground that hides less of a complete building than this is a grazing corner, not a hillside. */
const HILLSIDE_FRACTION = 0.2

/**
 * The box the window opens for when ground stands between the eye and it, or null.
 *
 * Tiled ground rises over and around whole buildings, so there a building standing complete is
 * tested by its at-grade levels only (a basement never opens a lasting cutout from outside) and
 * needs a real hillside in front of it.
 */
export function groundWindowTarget(
  nodes: Nodes,
  eye: [number, number, number],
  view: View,
): GroundBox | null {
  const shown = view.groundWindowBox
  if (!shown) return null
  if (resolveSiteTerrainVersion(nodes) === 1)
    return terrainBetweenEyeAndBox(nodes, eye, shown) ? shown : null
  const complete =
    !view.hideLevelsAboveSelection && Object.values(nodes).some((node) => node.type === 'level')
  const box = complete ? atGradeBuildingGroundBox(nodes, view.selection.buildingId) : shown
  if (!box) return null
  const hillsideOnly = complete || view.gradeStanding === 'at-grade'
  const options = hillsideOnly ? { minBuriedFraction: HILLSIDE_FRACTION } : undefined
  return terrainBetweenEyeAndBox(nodes, eye, box, options) ? box : null
}

export function sameGroundBox(a: GroundBox | null, b: GroundBox | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.min.every((value, axis) => value === b.min[axis]) &&
    a.max.every((value, axis) => value === b.max[axis])
  )
}
