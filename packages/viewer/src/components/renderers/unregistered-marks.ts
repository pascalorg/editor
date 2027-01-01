import {
  type AnyNodeId,
  nodeRegistry,
  onRegistryChange,
  onSceneDirty,
  useScene,
} from '@pascal-app/core'

/**
 * A dirty mark waits for the system that rebuilds its node, and the scene counts as loading while
 * any mark waits. A kind no loaded plugin registers has no such system: its marks would hold the
 * first presentation, and every pipeline compiled behind it, for the whole session.
 *
 * Those marks are let go here, and given back if the kind registers later. The undo gives back the
 * ones still waiting: the scene outlives this renderer, and the next one has to know of them.
 */
export function releaseUnregisteredMarks(): () => void {
  const released = new Set<AnyNodeId>()
  const release = (id: AnyNodeId) => {
    const { nodes, dirtyNodes } = useScene.getState()
    const node = nodes[id]
    // A tool may mark a node it is about to create.
    if (!node || node.type === 'element-type' || nodeRegistry.forNode(node)) return
    released.add(id)
    dirtyNodes.delete(id)
  }
  for (const id of [...useScene.getState().dirtyNodes]) release(id)
  const stopMarks = onSceneDirty(release)
  const stopRegistry = onRegistryChange(() => {
    const { nodes, markDirty } = useScene.getState()
    for (const id of released) {
      const node = nodes[id]
      if (node && !nodeRegistry.forNode(node)) continue
      released.delete(id)
      if (node) markDirty(id)
    }
  })
  return () => {
    stopMarks()
    stopRegistry()
    const { nodes, markDirty } = useScene.getState()
    for (const id of released) if (nodes[id]) markDirty(id)
  }
}
