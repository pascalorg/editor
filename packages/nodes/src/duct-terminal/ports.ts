import { Euler, Quaternion } from 'three'
import type { DuctTerminalNode } from './schema'

export {
  COLLAR_LENGTH,
  collarPortDiameterIn,
  getDuctTerminalPorts,
  terminalSystem,
} from '@pascal-app/core'
export function mountQuaternion(mount: DuctTerminalNode['mount']): Quaternion {
  if (mount === 'ceiling') return new Quaternion().setFromEuler(new Euler(Math.PI, 0, 0))
  if (mount === 'wall') return new Quaternion().setFromEuler(new Euler(Math.PI / 2, 0, 0))
  return new Quaternion()
}
