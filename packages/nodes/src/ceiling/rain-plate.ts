import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  ceilingCapLift,
  resolveCeilingHeight,
} from '@pascal-app/core'
import type { RainPlate } from '@pascal-app/viewer'

/** A ceiling keeps the rain off from its underside up through its build-up. */
export function ceilingRainPlate(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): RainPlate {
  const ceiling = node as CeilingNode
  const scene = nodes as Record<AnyNodeId, AnyNode>
  const low = resolveCeilingHeight(ceiling, scene)
  const high = low + ceilingCapLift(ceiling, scene)
  return { outline: ceiling.polygon, holes: ceiling.holes, low, high }
}
