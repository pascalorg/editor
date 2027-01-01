import type { AnyNode } from '@pascal-app/core'
import { evaluateRecipe, jointReach, shapeBounds } from '@pascal-app/core/procedural-items'
import { Box3, Vector3 } from 'three'

/** Metres about the parts, for a hand that is not quite on them. */
const AROUND = 0.3
const extents = new WeakMap<AnyNode, Box3>()

/** An item of a recipe, with its slides at full travel and its nested hinges in any pose. */
export function proceduralItemInteractBounds(node: AnyNode): Box3 | null {
  if (node.type !== 'procedural-item') return null
  let bounds = extents.get(node)
  if (!bounds) {
    const { min, max, motions, shapes } = evaluateRecipe(node.recipe, node.parameters)
    bounds = new Box3(new Vector3(...min), new Vector3(...max))
    const corner = new Vector3()
    for (const joint of jointReach(motions, shapes, shapeBounds)) {
      bounds.expandByPoint(corner.fromArray(joint.bounds.min))
      bounds.expandByPoint(corner.fromArray(joint.bounds.max))
    }
    extents.set(node, bounds.expandByScalar(AROUND))
  }
  return bounds
}
