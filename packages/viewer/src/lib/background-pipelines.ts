import type { Light, LightShadow, Object3D } from 'three'
import { requestViewerFrame } from './frame-demand'

/**
 * Render pipelines built off the browser's GPU thread.
 *
 * Three's WebGPU backend builds a render pipeline with `createRenderPipeline()` the first time an
 * object is drawn with a program. Chromium compiles that call on the GPU process's one main thread,
 * which every tab's drawing and video also wait on. A picture of a kind not drawn before (the
 * snapshot pass, a plan from above, a cut interior) wants dozens of them, each a quarter of a
 * second on a fast desktop: the browser stalls for their sum, every tab of it.
 * `createRenderPipelineAsync()` compiles on the browser's worker threads instead, many at once.
 *
 * {@link warmRenderPipelines} draws a frame asking for its pipelines that way. An object whose
 * pipeline is still being built is left out of the frame; when none was, the frame is complete.
 *
 * A pipeline nothing uses is also held for a while instead of released at once: a capture moves
 * the viewport's render objects to pipelines of its own, and the viewport asks for the ones it
 * had a frame later. Released in between, they were all built again.
 */

/** How long a pipeline or program nothing uses is kept, for whoever asks for it again. */
const RELEASE_HOLD_MS = 5 * 60_000

type Counted = { usedTimes: number }
type RenderObjectLike = { pipeline?: object | null }
type Backend = {
  isWebGPUBackend?: boolean
  get: (key: object) => { pipeline?: unknown }
  draw: (renderObject: RenderObjectLike, ...rest: unknown[]) => unknown
  createRenderPipeline: (renderObject: unknown, promises: Promise<unknown>[] | null) => void
}
type Pipelines = {
  _releasePipeline?: (pipeline: Counted) => void
  _releaseProgram?: (program: Counted) => void
}
type RendererLike = { backend?: Partial<Backend>; _pipelines?: Pipelines }

type State = {
  /** The builds a warm frame has asked for so far; null outside one. */
  builds: Promise<unknown>[] | null
  /** Draws a warm frame left out for want of a pipeline. */
  skipped: number
  held: Map<Counted, ReturnType<typeof setTimeout>>
}

const states = new WeakMap<object, State>()

function hold(state: State, entry: Counted, release: (entry: Counted) => void): void {
  const waiting = state.held.get(entry)
  if (waiting !== undefined) clearTimeout(waiting)
  state.held.set(
    entry,
    setTimeout(() => {
      state.held.delete(entry)
      // Asked for again meanwhile: it is in use, and its next release starts a new hold.
      if (entry.usedTimes === 0) release(entry)
    }, RELEASE_HOLD_MS),
  )
}

/**
 * Lets `renderer` build pipelines in the background ({@link warmRenderPipelines}) and keeps the
 * ones it releases for a while. A renderer on another backend, or one whose internals are not
 * the ones this reaches into, is left as it is: its frames build pipelines as they always did.
 */
export function installBackgroundPipelines(renderer: unknown): void {
  const { backend, _pipelines: pipelines } = renderer as RendererLike
  if (!backend?.isWebGPUBackend || states.has(renderer as object)) return
  const { draw, createRenderPipeline, get } = backend
  if (
    typeof draw !== 'function' ||
    typeof createRenderPipeline !== 'function' ||
    typeof get !== 'function'
  )
    return

  const state: State = { builds: null, skipped: 0, held: new Map() }
  states.set(renderer as object, state)

  // Three passes a list only from `compileAsync()`; a warm frame lends its own.
  backend.createRenderPipeline = (renderObject, promises) =>
    createRenderPipeline.call(backend, renderObject, promises ?? state.builds)

  // Three reads the built pipeline at the draw and hands `undefined` to the pass while one is
  // still building, which throws.
  backend.draw = (renderObject, ...rest) => {
    const pipeline = renderObject.pipeline
    if (pipeline && get.call(backend, pipeline).pipeline === undefined) {
      state.skipped++
      return
    }
    return draw.call(backend, renderObject, ...rest)
  }

  if (!pipelines) return
  const releasePipeline = pipelines._releasePipeline
  const releaseProgram = pipelines._releaseProgram
  if (typeof releasePipeline === 'function')
    pipelines._releasePipeline = (pipeline) =>
      hold(state, pipeline, (entry) => releasePipeline.call(pipelines, entry))
  if (typeof releaseProgram === 'function')
    pipelines._releaseProgram = (program) =>
      hold(state, program, (entry) => releaseProgram.call(pipelines, entry))
}

/** Drops what {@link installBackgroundPipelines} still holds for a renderer being disposed. */
export function disposeBackgroundPipelines(renderer: unknown): void {
  const state = states.get(renderer as object)
  if (!state) return
  for (const waiting of state.held.values()) clearTimeout(waiting)
  state.held.clear()
}

type ShadowLight = Light & { shadow?: LightShadow }

/** The cached shadow maps owed a redraw: a warm frame draws them with casters left out. */
function shadowsOwedRedraw(scene: Object3D): LightShadow[] {
  const owed: LightShadow[] = []
  scene.traverse((object) => {
    const shadow = (object as ShadowLight).shadow
    if (shadow && !shadow.autoUpdate && shadow.needsUpdate) owed.push(shadow)
  })
  return owed
}

/**
 * Runs `render` (one synchronous frame of `scene`) with its new pipelines built in the
 * background. Returns null when the frame is complete: every pipeline it wanted was there. Else
 * the frame left objects out, and the promise settles once the pipelines are built: draw it again.
 * On a renderer {@link installBackgroundPipelines} left alone the frame is drawn as ever, complete.
 */
export function warmRenderPipelines(
  renderer: unknown,
  scene: Object3D,
  render: () => void,
): Promise<void> | null {
  const state = states.get(renderer as object)
  if (!state || state.builds) {
    render()
    return null
  }
  const owed = shadowsOwedRedraw(scene)
  const builds: Promise<unknown>[] = []
  state.builds = builds
  state.skipped = 0
  try {
    render()
  } finally {
    state.builds = null
  }
  if (builds.length === 0 && state.skipped === 0) return null
  // The frame took the shadow maps' redraw with casters missing: the complete one owes it still.
  for (const shadow of owed) shadow.needsUpdate = true
  return Promise.all(builds).then(() => {
    // The viewport may have left the same objects out meanwhile.
    requestViewerFrame('pipelines-built')
  })
}
