import type { FloorPlacedFootprint, RobotNode } from '@pascal-app/core'
import { shippedRobotDescription } from './descriptions'
import { robotExtent } from './kinematics'
import { robotPlacement } from './stored-placement'
import type { Vec3 } from './urdf'

type RobotNodeExtent = { min: Vec3; max: Vec3; known: boolean }

/**
 * Until a robot's embodiment states its footprint, a description with no extent known
 * synchronously (a host's, a URL's, one with meshes, or any while a host resolver may answer for
 * it) stands in a 0.6 × 0.6 m box, 1 m tall, centred on the node.
 */
const FALLBACK: RobotNodeExtent = { min: [-0.3, 0, -0.3], max: [0.3, 1, 0.3], known: false }

/**
 * What the robot occupies in its own frame, posed as authored (`jointValues`): the extent of its
 * shipped description, else the fallback box. The footprint and the plan symbol both read it.
 */
export function robotNodeExtent(node: RobotNode): RobotNodeExtent {
  const description = shippedRobotDescription(node.description)
  const extent = description ? robotExtent(description, node.jointValues) : null
  return extent ? { ...extent, known: true } : FALLBACK
}

export function robotFootprint(node: RobotNode): FloorPlacedFootprint {
  const { min, max } = robotNodeExtent(node)
  const [cx, cz] = [(min[0] + max[0]) / 2, (min[2] + max[2]) / 2]
  const { position, rotation } = robotPlacement(node)
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)
  const [px, py, pz] = position
  return {
    dimensions: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    position: [px + cx * cos + cz * sin, py, pz - cx * sin + cz * cos],
    rotation: [0, rotation, 0],
  }
}
