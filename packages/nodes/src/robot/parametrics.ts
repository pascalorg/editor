import type { ParametricDescriptor } from '@pascal-app/core'
import type { RobotNode } from './schema'

/**
 * The robot's inspector is its own panel: yaw in degrees, a height above the floor, and one control
 * per moving joint, read from the resolved description.
 */
export const robotParametrics: ParametricDescriptor<RobotNode> = {
  groups: [],
  customPanel: () => import('./panel'),
}
