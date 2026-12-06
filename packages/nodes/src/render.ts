import type { Plugin } from '@pascal-app/core'
import { renderDefinitions } from './builtin-definitions'
import { builtinPluginMetadata } from './builtin-plugin-metadata'

/** Load exactly one built-in plugin: render for viewers, builtinPlugin for editors. */
export const renderPlugin: Plugin = { ...builtinPluginMetadata, nodes: renderDefinitions }

// A viewer-only host configures its robot catalogs and reads robot descriptions from here.
export {
  configureRobotDescriptions,
  type RobotDescriptionLocation,
  type RobotDescriptionResolver,
  resolveRobotDescription,
  resolveRobotMeshUrl,
} from './robot/descriptions'
export { configureRobotExtents, type RobotStatedExtent } from './robot/host'
export { robotExtent, robotLinkFrames } from './robot/kinematics'
export { parseUrdf, type RobotDescription, type RobotJoint } from './robot/urdf'
