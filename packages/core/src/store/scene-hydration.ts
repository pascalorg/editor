import { runAsRemoteSceneChange } from './history-control'
import { currentSceneEnvironment, type SceneEnvironment } from './scene-environment'

type Hydration = { pending: number; publish: () => void }
type HydrationState = {
  pending: Hydration | null
  normalizing: Hydration | null
  tasks?: (() => void)[]
  normalizationDepth: number
}

const HYDRATION = Symbol('scene-hydration')

/** The hydration boundary of the current environment's store (scene-environment.ts). */
const stateOf = (environment: SceneEnvironment = currentSceneEnvironment()) =>
  environment.slot<HydrationState>(HYDRATION, () => ({
    pending: null,
    normalizing: null,
    normalizationDepth: 0,
  }))

export function invalidatePendingHydration() {
  stateOf().pending = null
}

export function isHydrationNormalization() {
  const state = stateOf()
  return (
    state.normalizationDepth > 0 ||
    (state.normalizing !== null && state.normalizing === state.pending)
  )
}

/** Runs synchronous post-load normalization (e.g. host default plugins) without revoking the hydration token. */
export function runAsHydrationNormalization<T>(fn: () => T): T {
  const state = stateOf()
  state.normalizationDepth++
  try {
    return fn()
  } finally {
    state.normalizationDepth--
  }
}

function finishNormalization(state: HydrationState, hydration: Hydration) {
  hydration.pending--
  if (hydration.pending === 0 && state.pending === hydration) {
    state.pending = null
    hydration.publish()
  }
}

export function runSceneHydration(normalize: () => void, publish: () => void) {
  const state = stateOf()
  const hydration = { pending: 1, publish }
  state.pending = hydration
  const previous = state.normalizing
  state.normalizing = hydration
  try {
    normalize()
  } catch (error) {
    if (state.pending === hydration) state.pending = null
    throw error
  } finally {
    state.normalizing = previous
    finishNormalization(state, hydration)
  }
}

// A local import must publish the settled document before another edit can start.
// Run its normalizers after the load leaves the document's read-only notification phase.
export function settleImportedScene(load: () => void) {
  const state = stateOf()
  const previous = state.tasks
  const tasks: (() => void)[] = []
  state.tasks = tasks
  try {
    load()
    // As on a host load, derived writes belong to the snapshot, not separate local edits.
    runAsRemoteSceneChange(() => {
      for (const task of tasks) task()
    })
  } finally {
    state.tasks = previous
  }
}

// Only normalization queued by this hydration may extend its boundary. A
// subsequent edit cancels publication even if these microtasks are still queued.
export function queueSceneNormalization(normalize: () => void) {
  const environment = currentSceneEnvironment()
  const state = stateOf(environment)
  const hydration = state.pending
  if (hydration) hydration.pending++
  const run = () => {
    // A disposed scene's queued work reaches nothing.
    if (environment.disposed) return
    environment.run(() => {
      const previous = state.normalizing
      state.normalizing = hydration
      try {
        normalize()
      } catch (error) {
        if (state.pending === hydration) state.pending = null
        throw error
      } finally {
        state.normalizing = previous
        if (hydration) finishNormalization(state, hydration)
      }
    })
  }
  if (hydration && state.tasks) state.tasks.push(run)
  else queueMicrotask(run)
}
