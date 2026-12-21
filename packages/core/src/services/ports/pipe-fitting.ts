import type { NodePort } from '../../registry/types'
import { type Point, scale, transformPorts } from './math'

const INCHES_TO_METERS = 0.0254

import type { PipeFittingNode } from '../../schema/nodes/pipe-fitting'

/** Hub stub length in meters — pipe fittings are stubbier than duct
 *  fittings (a 2" wye hub is ~7 cm to the collar). */
export function pipeFittingLegLength(diameterInches: number): number {
  const radius = (diameterInches * INCHES_TO_METERS) / 2
  return Math.max(0.07, radius * 2.2)
}

/** Wye branch angle — DWV wyes enter at 45°. */
export const WYE_BRANCH_RAD = Math.PI / 4

type LocalPort = { id: string; position: Point; direction: Point; diameter: number }

/**
 * Ports in the fitting's LOCAL frame (origin at the junction, before
 * `position`/`rotation`). Conventions documented on the schema: elbow
 * inlet -X / outlet at `angle`° in XZ; wye run along X with the branch
 * at 45° between +X and +Z; sanitary tee run along X, branch +Z; cross
 * run along X, two opposed branches on ±Z.
 */
export function localPipeFittingPorts(node: PipeFittingNode): LocalPort[] {
  const run = pipeFittingLegLength(
    node.fittingType === 'reducer' ? Math.max(node.diameter, node.diameter2) : node.diameter,
  )
  const inlet: LocalPort = {
    id: 'inlet',
    position: [-run, 0, 0] as Point,
    direction: [-1, 0, 0] as Point,
    diameter: node.diameter,
  }
  if (
    node.fittingType === 'end-cap' ||
    (node.fittingType === 'cleanout' && node.cleanoutStyle === 'end')
  )
    return [inlet]
  if (node.fittingType === 'elbow') {
    const theta = (node.angle * Math.PI) / 180
    const outDir = [Math.cos(theta), 0, Math.sin(theta)] as Point
    return [
      inlet,
      {
        id: 'outlet',
        position: scale(outDir, run),
        direction: outDir,
        diameter: node.diameter,
      },
    ]
  }
  const outlet: LocalPort = {
    id: 'outlet',
    position: [run, 0, 0] as Point,
    direction: [1, 0, 0] as Point,
    diameter: node.diameter,
  }
  if (node.fittingType === 'reducer') return [inlet, { ...outlet, diameter: node.diameter2 }]
  if (node.fittingType === 'coupling' || node.fittingType === 'cleanout') return [inlet, outlet]
  const branchLeg = pipeFittingLegLength(node.diameter2)
  if (node.fittingType === 'cross') {
    return [
      inlet,
      outlet,
      {
        id: 'branch',
        position: [0, 0, branchLeg] as Point,
        direction: [0, 0, 1] as Point,
        diameter: node.diameter2,
      },
      {
        id: 'branch2',
        position: [0, 0, -branchLeg] as Point,
        direction: [0, 0, -1] as Point,
        diameter: node.diameter2,
      },
    ]
  }
  const branchDir =
    node.fittingType === 'wye'
      ? ([Math.cos(WYE_BRANCH_RAD), 0, Math.sin(WYE_BRANCH_RAD)] as Point)
      : ([0, 0, 1] as Point)
  return [
    inlet,
    outlet,
    {
      id: 'branch',
      position: scale(branchDir, branchLeg),
      direction: branchDir,
      diameter: node.diameter2,
    },
  ]
}

/** `def.ports` — local ports transformed into level-local space. */
export function getPipeFittingPorts(node: PipeFittingNode): NodePort[] {
  return transformPorts(
    localPipeFittingPorts(node).map((port) => ({ ...port, system: node.system })),
    node.position,
    node.rotation,
  )
}
