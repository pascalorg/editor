import {
  type AnyNodeId,
  getEffectiveNode,
  getWallMountedItemZ,
  type ItemNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect } from 'react'
import type * as THREE from 'three'
import { initializeObjectCutInvalidation } from './object-cut-invalidation'

// ============================================================================
// ITEM SYSTEM
// ============================================================================

/**
 * Per-frame wall depth for items mounted on a wall or a wall face
 * (`getWallMountedItemZ`, which core's item frame shares). The slab-
 * elevation lift for floor items lives in the generic
 * `<FloorElevationSystem>` and runs at priority 1 — it has already
 * landed `mesh.position.y` by the time this system clears the dirty
 * mark at priority 2.
 */
export const ItemSystem = () => {
  useEffect(initializeObjectCutInvalidation, [])
  const dirtyNodes = useScene((state) => state.dirtyNodes)
  const clearDirty = useScene((state) => state.clearDirty)

  useFrame(() => {
    if (dirtyNodes.size === 0) return
    const nodes = useScene.getState().nodes

    dirtyNodes.forEach((id) => {
      const node = nodes[id]
      if (node?.type !== 'item') return

      const item = node as ItemNode
      const mesh = sceneRegistry.nodes.get(id) as THREE.Object3D
      if (!mesh) return

      const host = item.parentId ? nodes[item.parentId as AnyNodeId] : undefined
      const z = getWallMountedItemZ(item, host?.type === 'wall' ? getEffectiveNode(host) : host)
      if (z !== null) mesh.position.z = z

      // Hold the mark until the model settles (loaded, terminally failed, or
      // never expected — see ItemRenderer.markSettled). Registration alone
      // isn't "built": clearing then would let scene-ready fire while GLBs are
      // still downloading and a bake would export loading placeholders.
      const settled = (mesh.userData as { itemModelSettled?: boolean }).itemModelSettled
      if (!settled) return

      clearDirty(id as AnyNodeId)
    })
  }, 2)

  return null
}
