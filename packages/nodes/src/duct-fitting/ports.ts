import { localFittingPorts as localFittingPortsData } from '@pascal-app/core'
import { Vector3 } from 'three'
import type { DuctFittingNode } from './schema'

export { adapterShape, fittingLegLength, getDuctFittingPorts } from '@pascal-app/core'
export function localFittingPorts(node: DuctFittingNode) {
  return localFittingPortsData(node).map((port) => ({
    ...port,
    position: new Vector3(...port.position),
    direction: new Vector3(...port.direction),
  }))
}
