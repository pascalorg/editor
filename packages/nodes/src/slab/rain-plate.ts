import type { AnyNode, SlabNode } from '@pascal-app/core'
import type { RainPlate } from '@pascal-app/viewer'

/**
 * A floor slab keeps the rain off the storey under it. The top of its shelter is slightly below its
 * walkable face, so that roof terraces and balconies still get wet while the rooms below stay dry.
 */
export function slabRainPlate(node: AnyNode): RainPlate {
  const { polygon, holes, elevation = 0, thickness } = node as SlabNode
  return {
    outline: polygon,
    holes,
    low: elevation - (thickness > 0 ? thickness : 0.3),
    high: elevation - 0.04,
    floor: true,
  }
}
