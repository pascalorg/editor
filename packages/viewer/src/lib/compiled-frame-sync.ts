const listeners = new Set<() => void>()
export function registerCompiledFrameSync(sync: () => void): () => void {
  listeners.add(sync)
  return () => {
    listeners.delete(sync)
  }
}
/** Synchronous captures must settle compiler presentation before cloning or drawing. */
export function syncCompiledFrames(): void {
  for (const sync of listeners) sync()
}
