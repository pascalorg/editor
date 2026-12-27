// New kind-specific modules belong in nodes. Keep viewer independent of nodes.
// The wall rebuild notifications remain viewer-owned.
const listeners = new Set<(wallId: string, roomShape: boolean) => void>()

export function notifyWallRebuilt(wallId: string, roomShape = true): void {
  for (const listener of listeners) listener(wallId, roomShape)
}

export function subscribeWallRebuilds(
  listener: (wallId: string, roomShape: boolean) => void,
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
