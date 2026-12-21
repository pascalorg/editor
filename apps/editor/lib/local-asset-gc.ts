import { collectLocalAssetUrls, listLocalAssetUrls, sweepLocalAssetsExcept } from '@pascal-app/core'

const LOCAL_STORAGE_SCENE_KEY = 'pascal-editor-scene'
/** Must match apps/editor/app/api/scenes/route.ts listQuerySchema max. */
const SCENES_LIST_MAX = 500

type SceneGraphLike = {
  nodes?: Record<string, unknown>
  materials?: unknown
}

function collectGraphAssetUrls(graph: unknown): string[] | null {
  if (!graph || typeof graph !== 'object' || !('nodes' in graph)) return null
  const nodes = graph.nodes
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) return null
  return collectLocalAssetUrls(graph)
}

/** Asset URLs still referenced by the browser's localStorage scene, if any. */
function collectLocalStorageSceneAssetUrls(): string[] | null {
  try {
    if (typeof localStorage === 'undefined') return typeof window === 'undefined' ? [] : null
    const raw = localStorage.getItem(LOCAL_STORAGE_SCENE_KEY)
    if (raw === null) return []
    return collectGraphAssetUrls(JSON.parse(raw))
  } catch {
    return null
  }
}

/**
 * Union of asset URLs across every graph this origin can still open.
 * Returns null when the inventory cannot be proven complete — callers must
 * skip GC rather than sweep from a partial keep-set.
 */
async function collectAllPersistedAssetUrls(
  currentGraph: SceneGraphLike,
): Promise<string[] | null> {
  const currentUrls = collectGraphAssetUrls(currentGraph)
  if (currentUrls === null) return null
  const keep = new Set(currentUrls)
  const localUrls = collectLocalStorageSceneAssetUrls()
  if (localUrls === null) return null
  for (const url of localUrls) keep.add(url)

  // Server-side scenes may share the same asset:// handles after duplication.
  // If listing fails or is truncated we cannot prove the keep-set is complete.
  let list: unknown
  try {
    const res = await fetch(`/api/scenes?limit=${SCENES_LIST_MAX}`)
    if (!res.ok) return null
    list = (await res.json())?.scenes
  } catch {
    return null
  }

  if (!Array.isArray(list)) return null
  // The API has no cursor/total. A full page means older scenes were dropped
  // by `limit` — treating it as complete would delete their Files.
  if (list.length >= SCENES_LIST_MAX) return null

  for (const entry of list) {
    const id = (entry as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || !id) return null
    try {
      const res = await fetch(`/api/scenes/${encodeURIComponent(id)}`)
      if (!res.ok) return null
      const graph = (await res.json())?.graph
      const urls = collectGraphAssetUrls(graph)
      if (urls === null) return null
      for (const url of urls) keep.add(url)
    } catch {
      return null
    }
  }

  return [...keep]
}

/**
 * Explicit GC: delete IndexedDB Files that no persisted scene references.
 *
 * **Do not call this from scene mount / load.** Automatic mount-time GC races
 * keepalive flushes, other tabs, and uploads that have hit IndexedDB but are
 * not yet on a node; a sequential GET per scene also burns the shared API rate
 * bucket used by autosave (#733 review). Call only when the host can prove:
 * no in-flight writes, a complete scene inventory, and spare rate budget.
 * Pass references from any other recoverable snapshots in extraKeepUrls.
 *
 * `getLiveGraph` is re-read immediately before sweeping so both nodes and
 * unsaved material texture references survive.
 * No-ops when the full keep-set cannot be built (never partial-sweeps).
 */
export async function runLocalAssetGc(
  getLiveGraph: () => SceneGraphLike,
  extraKeepUrls: readonly string[],
): Promise<number | null> {
  if (!Array.isArray(extraKeepUrls)) return null
  const candidates = await listLocalAssetUrls()
  const keep = await collectAllPersistedAssetUrls(getLiveGraph())
  if (keep === null) return null

  // A draft may have been saved during the server requests. There must be
  // no additional inventory reads between this snapshot and the delete batch.
  const finalKeep = new Set([...keep, ...extraKeepUrls])
  const liveUrls = collectGraphAssetUrls(getLiveGraph())
  const draftUrls = collectLocalStorageSceneAssetUrls()
  if (liveUrls === null || draftUrls === null) return null
  for (const url of liveUrls) finalKeep.add(url)
  for (const url of draftUrls) finalKeep.add(url)
  return sweepLocalAssetsExcept(finalKeep, candidates)
}
