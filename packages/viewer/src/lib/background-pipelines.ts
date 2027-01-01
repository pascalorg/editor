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
 * {@link warmRenderPipelines} draws a frame asking for its pipelines that way. Three leaves an
 * object out of a frame while its pipeline is not ready (`Pipelines.isReady`, asked before every
 * draw), so the frame is complete only when that answered yes for every object: that is what a
 * warm frame counts, whichever frame started the build.
 *
 * A pipeline nothing uses is also held for a while instead of released at once: a capture moves
 * the viewport's render objects to pipelines of its own, and the viewport asks for the ones it
 * had a frame later. Released in between, they were all built again.
 */

/** How long a pipeline or program nothing uses is kept, for whoever asks for it again. */
const RELEASE_HOLD_MS = 5 * 60_000
/** How long a frame waits before it is drawn again when nothing says when its pipelines come. */
const UNTRACKED_BUILD_WAIT_MS = 100

type Counted = { usedTimes: number }
type Pipeline = Counted & { cacheKey: string }
type RenderObjectLike = { pipeline?: object | null; object?: object }
type Backend = {
  isWebGPUBackend?: boolean
  get: (key: object) => { pipeline?: unknown; error?: boolean }
  createRenderPipeline: (
    renderObject: RenderObjectLike,
    promises: Promise<unknown>[] | null,
  ) => void
}
type Pipelines = {
  isReady?: (renderObject: RenderObjectLike) => boolean
  caches?: Map<string, Pipeline>
  _releasePipeline?: (pipeline: Pipeline) => void
  _releaseProgram?: (program: Counted) => void
}
type RendererLike = { backend?: Partial<Backend>; _pipelines?: Pipelines }

type State = {
  /** The list a background warm frame lends to the builds it starts; null outside one. */
  builds: Promise<unknown>[] | null
  /** The pipelines a warm frame found not ready, so their objects left out; null outside one. */
  missing: Set<object> | null
  /** Told of every object that a warm frame left out. */
  onLeftOut: ((object: object) => void) | null
  /** Objects submitted only for their pipelines, and never drawn; null outside such a frame. */
  ahead: ReadonlySet<object> | null
  /** The background builds still running, by pipeline. */
  building: Map<object, Promise<unknown>>
  held: Map<Counted, ReturnType<typeof setTimeout>>
  failed: (pipeline: object) => boolean
  /** Puts back what the install replaced. */
  restore: () => void
}

const states = new WeakMap<object, State>()

function hold<T extends Counted>(state: State, entry: T, release: (entry: T) => void): void {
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
  if (!backend?.isWebGPUBackend || !pipelines || states.has(renderer as object)) return
  const { createRenderPipeline, get } = backend
  const { isReady, _releasePipeline: releasePipeline, _releaseProgram: releaseProgram } = pipelines
  if (
    typeof createRenderPipeline !== 'function' ||
    typeof get !== 'function' ||
    // Without it nothing tells a complete frame from one with objects left out.
    typeof isReady !== 'function'
  )
    return

  const state: State = {
    builds: null,
    missing: null,
    onLeftOut: null,
    ahead: null,
    building: new Map(),
    held: new Map(),
    failed: (pipeline) => get.call(backend, pipeline).error === true,
    restore: () => {
      backend.createRenderPipeline = createRenderPipeline
      pipelines.isReady = isReady
      pipelines._releasePipeline = releasePipeline
      pipelines._releaseProgram = releaseProgram
    },
  }
  states.set(renderer as object, state)

  // Three passes a list only from `compileAsync()`; a background warm frame lends its own.
  backend.createRenderPipeline = (renderObject, promises) => {
    const ahead = renderObject.object && state.ahead?.has(renderObject.object)
    const list = promises ?? (ahead ? [] : state.builds)
    const before = list ? list.length : 0
    createRenderPipeline.call(backend, renderObject, list)
    const pipeline = renderObject.pipeline
    const build = list && list.length > before ? list[list.length - 1] : undefined
    if (!pipeline || !build) return
    state.building.set(pipeline, build)
    const settled = () => {
      if (state.building.get(pipeline) === build) state.building.delete(pipeline)
    }
    build.then(settled, settled)
  }

  // Three asks this before every draw and leaves the object out on a no.
  pipelines.isReady = (renderObject) => {
    if (renderObject.object && state.ahead?.has(renderObject.object)) return false
    const ready = isReady.call(pipelines, renderObject)
    if (!ready && state.missing && renderObject.pipeline) {
      state.missing.add(renderObject.pipeline)
      if (renderObject.object) state.onLeftOut?.(renderObject.object)
    }
    return ready
  }

  if (typeof releasePipeline === 'function') {
    const release = (pipeline: Pipeline) => {
      // Three forgets whichever pipeline is under the key. By the end of a hold that can be another
      // one, which its next user would then build again.
      const current = pipelines.caches?.get(pipeline.cacheKey)
      releasePipeline.call(pipelines, pipeline)
      if (current && current !== pipeline) pipelines.caches!.set(pipeline.cacheKey, current)
    }
    pipelines._releasePipeline = (pipeline) => {
      // One that failed to build is never drawn: keeping it only keeps the failure.
      if (state.failed(pipeline)) release(pipeline)
      else hold(state, pipeline, release)
    }
  }
  if (typeof releaseProgram === 'function')
    pipelines._releaseProgram = (program) =>
      hold(state, program, (entry) => releaseProgram.call(pipelines, entry))
}

/**
 * Hands a renderer about to be disposed back as {@link installBackgroundPipelines} found it:
 * what the disposal releases is released at once, and no hold outlives the renderer.
 */
export function disposeBackgroundPipelines(renderer: unknown): void {
  const state = states.get(renderer as object)
  if (!state) return
  state.restore()
  for (const waiting of state.held.values()) clearTimeout(waiting)
  state.held.clear()
  state.building.clear()
  states.delete(renderer as object)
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
 * Runs `render` (one synchronous frame of `scene`) and says whether the frame is complete.
 * Returns null when it is: every object's pipeline was ready. Else the frame left objects out,
 * and the promise settles once the pipelines it lacked are built (draw the frame again), or
 * rejects when one of them could not be built.
 *
 * With `background` (the default) the pipelines the frame is first to ask for are built off the
 * GPU thread; without it they are built as the frame draws, as every frame builds them. Either
 * way a pipeline an earlier frame left building counts as lacking until it is ready.
 * `onLeftOut` is told of every object the frame leaves out. With `putOffShadows` the cached shadow
 * maps that are owed a redraw stay owed: a frame that nobody sees does not need them.
 * On a renderer {@link installBackgroundPipelines} left alone the frame is drawn as ever, complete.
 */
export function warmRenderPipelines(
  renderer: unknown,
  scene: Object3D,
  render: () => void,
  {
    background = true,
    onLeftOut,
    putOffShadows = false,
  }: {
    background?: boolean
    onLeftOut?: (object: object) => void
    putOffShadows?: boolean
  } = {},
): Promise<void> | null {
  const owed = shadowsOwedRedraw(scene)
  if (putOffShadows) for (const shadow of owed) shadow.needsUpdate = false
  let built: Promise<void> | null = null
  try {
    built = drawWithPipelines(renderer, render, background, onLeftOut)
  } finally {
    // One drawn with casters missing is owed to the complete frame, like one that was put off.
    if (built || putOffShadows) for (const shadow of owed) shadow.needsUpdate = true
  }
  if (!built) return null
  // The viewport may have left the same objects out meanwhile.
  return built.then(() => requestViewerFrame('pipelines-built'))
}

/**
 * {@link warmRenderPipelines} for draws that share no pipeline with the viewport and redraw no
 * shadow map: nothing on screen waits for these pipelines, so no frame is asked for.
 */
export function drawWithPipelines(
  renderer: unknown,
  render: () => void,
  background = true,
  onLeftOut: ((object: object) => void) | null = null,
): Promise<void> | null {
  const state = states.get(renderer as object)
  if (!state || state.missing) {
    render()
    return null
  }
  const missing = new Set<object>()
  state.missing = missing
  state.onLeftOut = onLeftOut
  state.builds = background ? [] : null
  try {
    render()
  } finally {
    state.missing = null
    state.onLeftOut = null
    state.builds = null
  }
  if (missing.size === 0) return null
  const lacking = [...missing]
  const builds = lacking.flatMap((pipeline) => state.building.get(pipeline) ?? [])
  // A pipeline nothing here is building (three's own `compileAsync`, say) gives no promise to
  // wait on: the caller's next frame asks again.
  const built: Promise<unknown> = builds.length
    ? Promise.all(builds)
    : new Promise((resolve) => setTimeout(resolve, UNTRACKED_BUILD_WAIT_MS))
  return built.then(() => {
    // Three resolves a failed build like a finished one and only marks the pipeline.
    const failed = lacking.filter((pipeline) => state.failed(pipeline)).length
    if (failed > 0)
      throw new Error(
        `${failed} render pipeline${failed === 1 ? '' : 's'} could not be built: the frame cannot be drawn complete.`,
      )
  })
}

/**
 * Runs `render`, one synchronous frame, and has the pipelines of `objects` built in the background
 * for a later one. `submit` puts them in the scene for the length of the frame, which leaves them
 * out of the picture whether their pipelines are ready or not. Where nothing can tell the two
 * apart they are not submitted.
 */
export function buildPipelinesAhead<T>(
  renderer: unknown,
  objects: ReadonlySet<object>,
  render: () => T,
  submit: () => () => void,
): T {
  const state = states.get(renderer as object)
  if (!state || state.ahead || !objects.size) return render()
  const withdraw = submit()
  state.ahead = objects
  try {
    return render()
  } finally {
    state.ahead = null
    withdraw()
  }
}
