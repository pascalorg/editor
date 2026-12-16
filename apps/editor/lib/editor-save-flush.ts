import { acquireSceneReadOnlyLease } from '@pascal-app/core'

/**
 * What a panel working on the server copy of a project (the assistant) needs from the editor
 * showing it. The scene loader registers both for the project it shows:
 * - the flush, which writes the editor's unsaved edits first and throws when it cannot;
 * - the reload, which shows the stored project when a change reached it without the live feed.
 * While the flush is registered, a panel can also hold the editor read-only for that project.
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

const readOnlyHolds = new Map<string, Set<() => void>>()

export function registerEditorSaveFlush(sceneId: string, flush: () => Promise<void>): () => void {
  const unregister = register(flushers, sceneId, flush)
  return () => {
    unregister()
    // The editor left the project: what held it read-only no longer applies to what comes next.
    for (const release of [...(readOnlyHolds.get(sceneId) ?? [])]) release()
  }
}

/**
 * Keeps the editor showing the project read-only until the returned release is called, or until
 * the editor leaves the project, whichever comes first. Holds nothing when no editor shows it.
 */
export function holdEditorReadOnly(sceneId: string): () => void {
  if (!flushers.has(sceneId)) return () => {}
  const releaseLease = acquireSceneReadOnlyLease()
  let holds = readOnlyHolds.get(sceneId)
  if (!holds) {
    holds = new Set()
    readOnlyHolds.set(sceneId, holds)
  }
  const release = () => {
    const current = readOnlyHolds.get(sceneId)
    if (!current?.delete(release)) return
    if (current.size === 0) readOnlyHolds.delete(sceneId)
    releaseLease()
  }
  holds.add(release)
  return release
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
