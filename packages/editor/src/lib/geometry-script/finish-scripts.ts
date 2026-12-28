import {
  type AnyNodeId,
  type CompiledGeometryScript,
  type FinishScriptHost,
  type FinishScriptInputs,
  type FinishScriptTarget,
  finishScriptWrites,
  followEdits,
  GEOMETRY_SCRIPT_MIME_TYPES,
  type GeometryScriptParamValue,
  getArtifactStore,
  refreshFinishScripts,
  sceneIsOpen,
  staleFinishScripts,
  useScene,
} from '@pascal-app/core'
import { publishVisualLods, storedVisualCosts } from '@pascal-app/core/schema'
import { compileGeometryScriptInWorker } from './client'

/**
 * Runs a finish script (a room's floor, a slab's surface, a wall's face) in the sandbox for what it
 * finishes and stores the GLB and the module text, answering the compile with the stored hashes
 * (`setRoomFloorScript`, `setSlabSurfaceScript` and `setWallFaceScript` take it with its `inputs`).
 */
export async function compileAndStoreFinishScript(
  input: FinishScriptTarget & {
    code: string
    params?: Record<string, GeometryScriptParamValue>
    inputs: FinishScriptInputs
  },
): Promise<CompiledGeometryScript> {
  const {
    glb,
    sidecars,
    geometry: _geometry,
    ...compiled
  } = await compileGeometryScriptInWorker({
    code: input.code,
    params: input.params,
    inputs: input.inputs,
  })
  const context = {
    nodeId: input.nodeId,
    metadata: { name: input.face ? 'Wall finish' : 'Floor finish', mount: compiled.mount },
  }
  const store = getArtifactStore()
  const [sha256, manifest] = await Promise.all([
    store.put(compiled.sha256, glb, 'model/gltf-binary', context),
    publishVisualLods(compiled.manifest, sidecars, (hash, data) =>
      store.put(hash, data, 'model/gltf-binary', context),
    ),
    store.put(
      compiled.script,
      new TextEncoder().encode(input.code),
      GEOMETRY_SCRIPT_MIME_TYPES.three,
      context,
    ),
  ])
  return {
    ...compiled,
    manifest: storedVisualCosts(manifest, sha256, store.storedByteLength),
    sha256,
  }
}

/** The editor tab's host for finish scripts: the sandbox compile and the scene's artifact store. */
export const editorFinishScriptHost: FinishScriptHost = {
  readScript: (sha256) => getArtifactStore().text(sha256),
  build: compileAndStoreFinishScript,
}

/** The module text of a finish script, read back from the artifact store. */
export function finishScriptCode(sha256: string): Promise<string | null> {
  return getArtifactStore().text(sha256)
}

const SETTLE_MS = 150

/**
 * Keeps every finish script built for what it finishes: after a scene change settles, each script
 * whose room's floor the structure re-derived, whose slab was reshaped, or whose wall face changed,
 * runs again in the sandbox. The new build joins the originating edit only while that edit
 * is current and the target still matches the build inputs. Undo brings back
 * the room, slab or wall and the script built for it together.
 */
export function initFinishScriptRefresh(): () => void {
  let running = false
  let again: object | undefined
  let stopped = false

  const run = async (token: object) => {
    if (running) {
      again = token
      return
    }
    const current = () => !stopped && token === useScene.editToken()
    running = true
    try {
      const nodes = useScene.document.retainedView().nodes
      if (staleFinishScripts(nodes).length === 0) return
      const refresh = await refreshFinishScripts(nodes, editorFinishScriptHost)
      while (current() && !sceneIsOpen()) await new Promise((resolve) => setTimeout(resolve, 50))
      if (!current()) return
      for (const { nodeId, face, error } of refresh.failed)
        console.error(
          `[finish script] ${nodeId}${face ? ` face ${face}` : ''} could not be rebuilt: ${error}`,
        )
      const writes = finishScriptWrites(useScene.document.retainedView().nodes, refresh.rebuilt)
      if (writes.length === 0) return
      useScene.amendHistory(() => {
        useScene
          .getState()
          .updateNodes(writes.map(({ id, data }) => ({ id: id as AnyNodeId, data })))
      }, true)
    } finally {
      running = false
      const next = again
      again = undefined
      if (next && !stopped && next === useScene.editToken()) void run(next)
    }
  }

  const stop = followEdits({
    delay: SETTLE_MS,
    // Not `before.nodes !== current.nodes`: each would copy the whole scene to be compared.
    follows: ({ patch }) =>
      patch.nodeCreates.length + patch.nodeUpdates.length + patch.nodeDeletes.length > 0,
    run: (token) => void run(token),
  })
  return () => {
    stopped = true
    stop()
  }
}
