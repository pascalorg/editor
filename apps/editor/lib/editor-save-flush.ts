import { acquireSceneReadOnlyLease } from '@pascal-app/core'

/**
 * What a panel working on the server copy of a project (the assistant) needs from the editor
 * showing it. The scene loader registers both for the project it shows:
 * - the flush, which writes the editor's unsaved edits first and throws when it cannot;
 * - the reload, which shows the stored project when a change reached it without the live feed.
 * A panel can also hold the project read-only: the editor showing it then only shows it.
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

// Requests holding a project read-only, and the lease taken on the editor while one shows it.
const readOnlyHolds = new Map<string, number>()
const editorLeases = new Map<string, () => void>()

// The editor showing a project is read-only exactly while something holds that project.
function syncEditorLease(sceneId: string) {
  const want = flushers.has(sceneId) && (readOnlyHolds.get(sceneId) ?? 0) > 0
  const lease = editorLeases.get(sceneId)
  if (want && !lease) editorLeases.set(sceneId, acquireSceneReadOnlyLease())
  if (!want && lease) {
    editorLeases.delete(sceneId)
    lease()
  }
}

export function registerEditorSaveFlush(sceneId: string, flush: () => Promise<void>): () => void {
  const unregister = register(flushers, sceneId, flush)
  syncEditorLease(sceneId)
  return () => {
    unregister()
    // The editor left the project: the next one it shows is not held by this one's requests.
    syncEditorLease(sceneId)
  }
}

/**
 * Holds the project read-only until the returned release is called: any editor showing it
 * meanwhile, including one that opens it again later, only shows it.
 */
export function holdEditorReadOnly(sceneId: string): () => void {
  readOnlyHolds.set(sceneId, (readOnlyHolds.get(sceneId) ?? 0) + 1)
  syncEditorLease(sceneId)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (readOnlyHolds.get(sceneId) ?? 1) - 1
    if (left > 0) readOnlyHolds.set(sceneId, left)
    else readOnlyHolds.delete(sceneId)
    syncEditorLease(sceneId)
  }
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
