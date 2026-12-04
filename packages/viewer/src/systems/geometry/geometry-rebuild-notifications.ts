// Viewer-owned geometry rebuild signal for systems that mutate or replace
// meshes outside a node's own dirty mark (sibling roof clipping, parent shell
// merges, framing/elevation sync). Keeps viewer independent of `@pascal-app/nodes`.
const listeners = new Set<(nodeId: string, roomShape: boolean) => void>()

export function notifyNodeGeometryRebuilt(nodeId: string, roomShape = true): void {
  for (const listener of listeners) listener(nodeId, roomShape)
}

export function subscribeNodeGeometryRebuilds(
  listener: (nodeId: string, roomShape: boolean) => void,
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// Cutters and staged openings change room inputs without editing their host node.
const roomInvalidations = new Set<(nodeId: string) => void>()
export function invalidateRoomGeometry(nodeId: string): void {
  for (const listener of roomInvalidations) listener(nodeId)
}
export function subscribeRoomGeometryInvalidations(listener: (nodeId: string) => void): () => void {
  roomInvalidations.add(listener)
  return () => {
    roomInvalidations.delete(listener)
  }
}
