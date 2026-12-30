// Viewer-owned geometry rebuild signal for systems that mutate or replace
// meshes outside a node's own dirty mark (sibling roof clipping, parent shell
// merges, framing/elevation sync). Keeps viewer independent of `@pascal-app/nodes`.
const listeners = new Set<(nodeId: string, roomShape: boolean, poseOnly: boolean) => void>()

let legacyGeometryRevision = 0

/** Advances when meshes outside the compiler's pages are rebuilt, which costs the static scene its lists. */
export function getLegacyGeometryRevision(): number {
  return legacyGeometryRevision
}

/** For what replaces or edits mounted meshes. The notices below also report what the compiler draws. */
export function bumpLegacyGeometryRevision(): void {
  legacyGeometryRevision++
}

let nodeRebuildRevision = 0

/** Advances with each notice below. A door that has swung is one, and no `geometryRevision`. */
export function getNodeRebuildRevision(): number {
  return nodeRebuildRevision
}

export function notifyNodeGeometryRebuilt(
  nodeId: string,
  roomShape = true,
  poseOnly = false,
): void {
  nodeRebuildRevision++
  for (const listener of listeners) listener(nodeId, roomShape, poseOnly)
}

export function subscribeNodeGeometryRebuilds(
  listener: (nodeId: string, roomShape: boolean, poseOnly: boolean) => void,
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
