import { sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { localPose } from '../../../lib/linked-visual'
import { shadowOnlyLevels } from '../shadow-only-levels'
import type { LinkedLevelSyncState } from './types'

export function placementChecks(state: LinkedLevelSyncState) {
  const checks: (() => boolean)[] = []
  if (!state.proxyRoots.size) return checks
  const seen = new Set<THREE.Object3D>()
  for (const id of sceneRegistry.byType.level!) {
    const level = sceneRegistry.nodes.get(id)
    if (!level) continue
    const shadowOnly = shadowOnlyLevels.has(level)
    checks.push(() => shadowOnlyLevels.has(level) !== shadowOnly)
    let node: THREE.Object3D | null = state.proxyRoots.get(id) ?? level
    while (node && !seen.has(node)) {
      const current: THREE.Object3D = node
      seen.add(current)
      const { visible, parent, renderOrder } = current
      const mask = current.layers.mask
      const moved = localPose(current)
      checks.push(
        () =>
          current.visible !== visible ||
          current.layers.mask !== mask ||
          current.parent !== parent ||
          current.renderOrder !== renderOrder ||
          current.updateMatrix !== THREE.Object3D.prototype.updateMatrix ||
          moved(),
      )
      node = parent
    }
  }
  return checks
}
