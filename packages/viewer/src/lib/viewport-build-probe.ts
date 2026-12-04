import type { ViewportBuildBaseline } from './viewport-telemetry'

type BuildState<Id extends string> = {
  dirtyNodes: ReadonlySet<Id>
  nodes: Readonly<Record<string, object>>
}

type Baseline = { dirty: ReadonlyMap<string, object | undefined> | null; queued: boolean }
const NOTHING_PENDING: Baseline = { dirty: null, queued: false }

/** Reads queues once per input-probing frame; snapshots only the already-dirty nodes. */
export function createViewportBuildProbe<Id extends string, State extends BuildState<Id>>(
  getState: () => State,
  hasQueuedBuilds: () => boolean,
  isPendingBuild: (id: Id, state: State) => boolean,
) {
  let queuedThisFrame = false
  return {
    baseline(): ViewportBuildBaseline {
      const state = getState()
      const queued = hasQueuedBuilds()
      if (state.dirtyNodes.size === 0 && !queued) return NOTHING_PENDING
      const dirty = state.dirtyNodes.size > 0 ? new Map<string, object | undefined>() : null
      for (const id of state.dirtyNodes) dirty?.set(id, state.nodes[id])
      return { dirty, queued }
    },
    frameStart() {
      queuedThisFrame = hasQueuedBuilds()
    },
    pendingSince(baseline: ViewportBuildBaseline) {
      const { dirty, queued } = baseline as Baseline
      // Queues already busy before the edit do not identify which work the edit added.
      if (!queued && queuedThisFrame) return true
      const state = getState()
      for (const id of state.dirtyNodes) {
        if ((!dirty?.has(id) || dirty.get(id) !== state.nodes[id]) && isPendingBuild(id, state))
          return true
      }
      return false
    },
  }
}
