import {
  localEquipmentPorts as localEquipmentPortsData,
  localRefrigerantPorts as localRefrigerantPortsData,
} from '@pascal-app/core'
import { Vector3 } from 'three'
import type { HvacEquipmentNode } from './schema'

export { getHvacEquipmentPorts } from '@pascal-app/core'
export function localEquipmentPorts(node: HvacEquipmentNode) {
  return localEquipmentPortsData(node).map((port) => ({
    ...port,
    position: new Vector3(...port.position),
    direction: new Vector3(...port.direction),
  }))
}
export function localRefrigerantPorts(node: HvacEquipmentNode) {
  return localRefrigerantPortsData(node).map((port) => ({
    ...port,
    position: new Vector3(...port.position),
    direction: new Vector3(...port.direction),
  }))
}
