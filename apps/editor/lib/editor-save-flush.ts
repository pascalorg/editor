/**
 * Lets a panel write the editor's unsaved edits before it works on the server copy of the
 * scene (the assistant snapshots and edits that copy). The scene loader registers the flush
 * for the project it shows.
 */
const flushers = new Map<string, () => Promise<void>>()

export function registerEditorSaveFlush(sceneId: string, flush: () => Promise<void>): () => void {
  flushers.set(sceneId, flush)
  return () => {
    if (flushers.get(sceneId) === flush) flushers.delete(sceneId)
  }
}

/** Saves the open editor's pending edits to the scene, if that project is open. */
export async function flushEditorSave(sceneId: string): Promise<void> {
  await flushers.get(sceneId)?.()
}
