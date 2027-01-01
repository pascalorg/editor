import type { Object3D } from 'three'

type CompiledFrames = {
  sync(): void
  settle(signal?: AbortSignal): Promise<void>
  pending(): number
  /** The same without what a drag in hand rebuilds at each step. */
  pendingBesideDrag?(): number
  storeyGroup?(levelId: string): Object3D | undefined
  compiledRoot?(): Object3D | undefined
}
const listeners = new Set<CompiledFrames>()
export function registerCompiledFrameSync(frames: CompiledFrames): () => void {
  listeners.add(frames)
  return () => {
    listeners.delete(frames)
  }
}
export function pendingCompiledFrameCount(): number {
  let count = 0
  for (const frames of listeners) count += frames.pending()
  return count
}
/** For what must go on during a drag, which keeps `pendingCompiledFrameCount` above zero. */
export function pendingFramesBesideDrag(): number {
  let count = 0
  for (const frames of listeners) count += (frames.pendingBesideDrag ?? frames.pending)()
  return count
}
/**
 * Captures await all load chunks and worker publications before reading the scene. Rejects if it is
 * replaced meanwhile, or when the caller gives up.
 */
export async function settleCompiledFrames(signal?: AbortSignal): Promise<void> {
  await Promise.all([...listeners].map((frames) => frames.settle(signal)))
  syncCompiledFrames()
}
/** Apply presentation changes after settling geometry, before cloning or drawing. */
export function syncCompiledFrames(): void {
  for (const frames of listeners) frames.sync()
}
/** Compiled storey groups (`compiled-storey:<levelId>`) across live compiler instances. */
export function compiledStoreyGroups(levelId: string): Object3D[] {
  const groups: Object3D[] = []
  for (const frames of listeners) {
    const group = frames.storeyGroup?.(levelId)
    if (group) groups.push(group)
  }
  return groups
}
/** Compiled root groups (`engine.compiledRoot`) holding compiled stand-ins and storeys. */
export function compiledRoots(): Object3D[] {
  const roots: Object3D[] = []
  for (const frames of listeners) {
    const root = frames.compiledRoot?.()
    if (root) roots.push(root)
  }
  return roots
}
