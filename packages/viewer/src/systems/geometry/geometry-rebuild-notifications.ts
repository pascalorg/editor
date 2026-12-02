// Viewer-owned geometry rebuild signal for systems that mutate or replace
// meshes outside a node's own dirty mark (sibling roof clipping, parent shell
// merges, framing/elevation sync). Keeps viewer independent of `@pascal-app/nodes`.
const listeners = new Set<(nodeId: string) => void>()

export function notifyNodeGeometryRebuilt(nodeId: string): void {
  for (const listener of listeners) listener(nodeId)
}

export function subscribeNodeGeometryRebuilds(listener: (nodeId: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
