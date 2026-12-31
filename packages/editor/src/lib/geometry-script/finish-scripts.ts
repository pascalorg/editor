import {
  type AnyNodeId,
  type ArtifactStore,
  type CompiledGeometryScript,
  type FinishScriptHost,
  type FinishScriptInputs,
  type FinishScriptTarget,
  finishScriptWrites,
  followEdits,
  type GeometryScriptParamValue,
  getArtifactStore,
  refreshFinishScripts,
  sceneIsOpen,
  staleFinishScripts,
  useScene,
} from '@pascal-app/core'
import { compileGeometryScriptInWorker } from './client'
import { storeCompiledScript } from './store-compiled'

/**
 * Runs a finish script (a room's floor, a slab's surface, a wall's face) in the sandbox for what it
 * finishes and stores the GLB and the module text, answering the compile with the stored hashes
 * (`setRoomFloorScript`, `setSlabSurfaceScript` and `setWallFaceScript` take it with its `inputs`).
 * It stores to the project open when it is called, whichever is open once the compile ends.
 */
export async function compileAndStoreFinishScript(
  input: FinishScriptTarget & {
    code: string
    params?: Record<string, GeometryScriptParamValue>
    inputs: FinishScriptInputs
  },
  artifacts: ArtifactStore = getArtifactStore(),
): Promise<CompiledGeometryScript> {
  const { code, params, inputs } = input
  const compiled = await compileGeometryScriptInWorker({ code, params, inputs })
  return storeCompiledScript(compiled, code, artifacts, {
    nodeId: input.nodeId,
    metadata: {
      name: input.face
        ? 'Wall finish'
        : input.surface === 'ceiling'
          ? 'Ceiling finish'
          : 'Floor finish',
      mount: compiled.mount,
    },
  })
}

/** A host that reads modules from, and stores builds to, one project's artifacts throughout. */
export function finishScriptHost(artifacts: ArtifactStore): FinishScriptHost {
  return {
    readScript: (sha256) => artifacts.text(sha256),
    build: (input) => compileAndStoreFinishScript(input, artifacts),
  }
}

/** The editor tab's host for finish scripts: the sandbox compile and the scene's artifact store. */
export const editorFinishScriptHost: FinishScriptHost = {
  readScript: (sha256) => getArtifactStore().text(sha256),
  build: (input) => compileAndStoreFinishScript(input),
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
      // Each script is read, then built: the project can change between the two.
      const refresh = await refreshFinishScripts(nodes, finishScriptHost(getArtifactStore()))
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
