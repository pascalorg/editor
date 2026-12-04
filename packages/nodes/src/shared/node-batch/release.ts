import { sceneRegistry } from '@pascal-app/core'

const listeners = new Set<(nodeId: string) => void>()

/** The node batch listens here; kept apart from `system.tsx` so renderers can import it. */
export function subscribeBatchReleases(listener: (nodeId: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * A renderer whose meshes start or stop moving inside a frame (a procedural
 * motion) reports it here: the node draws itself, then rejoins once quiet.
 */
export function releaseFromBatch(nodeId: string): void {
  for (const listener of listeners) listener(nodeId)
}

/**
 * Hides a node's 3D object for an in-flight preview ghost while releasing it
 * from the node batch first so no packed instance stays drawn. Restoring reveals
 * the object and re-queues it so cancelling never strands the node unbatched.
 */
export function hideNodeForPreview(nodeId: string): () => void {
  releaseFromBatch(nodeId)
  const object = sceneRegistry.nodes.get(nodeId)
  if (object) object.visible = false
  let restored = false
  return () => {
    if (restored) return
    restored = true
    const current = sceneRegistry.nodes.get(nodeId)
    if (current) current.visible = true
    releaseFromBatch(nodeId)
  }
}
