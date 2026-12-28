import {
  type AnyNodeId,
  dirtyNodeIdsForKind,
  getDrawnNode,
  getWallMountedItemZ,
  type ItemNode,
  isNativeWall,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect } from 'react'
import { forEachDirtyMount } from '../../lib/dirty-mounts'
import { liveFrameNodes } from '../../lib/element-group-transform'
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
  const clearDirty = useScene((state) => state.clearDirty)

  useFrame(() => {
    const dirtyNodes = useScene.getState().dirtyNodes
    if (dirtyNodes.size === 0) return
    const nodes = liveFrameNodes()

    forEachDirtyMount(dirtyNodeIdsForKind(dirtyNodes, 'item', nodes), (id, mesh) => {
      const node = nodes[id]
      if (node?.type !== 'item') return

      const item = node as ItemNode

      const host = item.parentId ? nodes[item.parentId as AnyNodeId] : undefined
      const z = getWallMountedItemZ(item, isNativeWall(host) ? getDrawnNode(host) : host)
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
