import { localPipeFittingPorts as localPipeFittingPortsData } from '@pascal-app/core'
import { Vector3 } from 'three'
import type { PipeFittingNode } from './schema'

export { getPipeFittingPorts, pipeFittingLegLength, WYE_BRANCH_RAD } from '@pascal-app/core'
export function localPipeFittingPorts(node: PipeFittingNode) {
  return localPipeFittingPortsData(node).map((port) => ({
    ...port,
    position: new Vector3(...port.position),
    direction: new Vector3(...port.direction),
  }))
}
