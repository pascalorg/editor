import type { BuildingNode, RockNode } from '../schema'
import { posedNode } from '../store/shown-tree'
import { getDrawnNode } from '../store/use-live-node-overrides'
import { useDrawnTransforms } from '../store/use-live-transforms'

/**
 * The rock as it is on screen mid-gesture: a footprint reshaped through the live overrides, or
 * moved whole through a live transform, which for a polygon is the distance moved. What the
 * floors cut from it must read the same, or the hole trails the stone until the drag ends.
 */
export function effectiveRock(rock: RockNode): RockNode {
  const shown = posedNode(rock)
  const moved = useDrawnTransforms.getState().get(rock.id)
  if (!moved) return shown
  const [dx, , dz] = moved.position
  return { ...shown, polygon: shown.polygon.map(([x, z]): [number, number] => [x + dx, z + dz]) }
}

/** The building as it is on screen mid-move: its live position and turn, for where it stands. */
export function effectiveBuilding(building: BuildingNode): BuildingNode {
  const shown = getDrawnNode(building)
  const moved = useDrawnTransforms.getState().get(building.id)
  if (!moved) return shown
  return {
    ...shown,
    position: moved.position,
    rotation: [shown.rotation[0], moved.rotation, shown.rotation[2]],
  }
}
