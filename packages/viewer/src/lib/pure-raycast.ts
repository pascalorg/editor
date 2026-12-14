import type { Object3D } from 'three'

export const pureRaycast = Symbol('pureRaycast')

export function markPureRaycast<T extends Object3D['raycast']>(raycast: T): T {
  Object.defineProperty(raycast, pureRaycast, { value: true })
  return raycast
}
