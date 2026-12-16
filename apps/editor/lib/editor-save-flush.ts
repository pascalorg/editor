/**
 * What a panel working on the server copy of a project (the assistant) needs from the editor
 * showing it. The scene loader registers both for the project it shows:
 * - the flush, which writes the editor's unsaved edits first and throws when it cannot;
 * - the reload, which shows the stored project when a change reached it without the live feed.
 */
const flushers = new Map<string, () => Promise<void>>()
const reloaders = new Map<string, () => Promise<void>>()

function register(
  registry: Map<string, () => Promise<void>>,
  sceneId: string,
  run: () => Promise<void>,
): () => void {
  registry.set(sceneId, run)
  return () => {
    if (registry.get(sceneId) === run) registry.delete(sceneId)
  }
}

export function registerEditorSaveFlush(sceneId: string, flush: () => Promise<void>): () => void {
  return register(flushers, sceneId, flush)
}

export function registerEditorSceneReload(
  sceneId: string,
  reload: () => Promise<void>,
): () => void {
  return register(reloaders, sceneId, reload)
}

/**
 * Saves the open editor's pending edits to the project. Throws when they could not be saved, and
 * when no editor is showing the project: then nothing vouches that the stored copy is current.
 */
export async function flushEditorSave(sceneId: string): Promise<void> {
  const flush = flushers.get(sceneId)
  if (!flush) throw new Error('No editor is showing this project')
  await flush()
}

/** Has the open editor show the stored project, if an editor is showing it. */
export async function reloadEditorScene(sceneId: string): Promise<void> {
  await reloaders.get(sceneId)?.()
}
