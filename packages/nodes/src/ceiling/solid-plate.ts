import type { ViewerContribution } from '@pascal-app/viewer'
import { ceilingRainPlate } from './rain-plate'

/** A ceiling is seen from below, and is as thick as its build-up. */
export const ceilingSolidPlate: ViewerContribution['solidPlate'] = (node, nodes) => ({
  ...ceilingRainPlate(node, nodes),
  face: 'bottom',
})
