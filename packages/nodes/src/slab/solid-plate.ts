import type { SlabNode } from '@pascal-app/core'
import type { ViewerContribution } from '@pascal-app/viewer'

/** A slab is seen from above and grows down from there. A recessed one is the floor of a pool. */
export const slabSolidPlate: ViewerContribution['solidPlate'] = (node) => {
  const { polygon, holes, elevation, thickness, recessed } = node as SlabNode
  return {
    outline: polygon,
    holes,
    low: elevation - thickness,
    high: elevation,
    face: 'top',
    floor: !recessed,
    pool: recessed,
  }
}
