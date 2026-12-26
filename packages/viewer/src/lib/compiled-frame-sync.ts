type CompiledFrames = {
  sync(): void
  settle(signal?: AbortSignal): Promise<void>
  pending(): number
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
