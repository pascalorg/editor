import { type Object3D, type RenderTarget, Sphere, Vector3 } from 'three'
import type { Renderer } from 'three/webgpu'
import { requestViewerFrame } from './frame-demand'

type Loose = { [key: string]: any }

/** Time for node builds in one frame. The first one always runs, and takes some 20 ms. */
const BUILD_BUDGET_MS = 8
/** The same for what stands near a view that is about to be looked at closely: two builds. */
const NEAR_BUDGET_MS = 30
const NEAR_METRES = 30
/** How much more of it a frame has that nobody sees: the picture that stays up does not stutter. */
const UNSEEN_BUILDS = 2

/** The time for node builds that each holder leaves a frame. */
const held = new Set<{ readonly buildMs: number }>()
let hurried = 0
let skipped = 0
const compiling = new WeakMap<object, number>()
/** Counts what held the surfaces back so far: a new holder starts a new picture. */
let holds = 0

/**
 * Until the returned function is called, the surfaces of the scene that need a new program appear
 * once they have it, instead of holding up the frame that first shows them.
 *
 * For a view that moves on by itself and cannot wait, and for a scene that loads: one pipeline
 * compiled by its frame stops the GPU process for most of a second, and a first look needs fifty.
 */
export function deferNewPrograms(buildMs = BUILD_BUDGET_MS): () => void {
  const holder = { buildMs }
  held.add(holder)
  holds++
  return () => held.delete(holder)
}

/**
 * Until the returned function is called, surfaces near the eye wait less for their node build. Their
 * pipelines still compile on the side: a frame that waits for one is the freeze this module avoids.
 */
export function hurryNearPrograms(): () => void {
  hurried++
  return once(() => hurried--)
}

function once(release: () => void): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    release()
  }
}

const sphere = new Sphere()
const eye = new Vector3()
function isNear(object: Object3D & Loose, camera: Object3D): boolean {
  const bounds: Sphere | null = object.boundingSphere ?? object.geometry?.boundingSphere ?? null
  // Three computes one for everything it can leave out of a view.
  if (!bounds) return true
  sphere.copy(bounds).applyMatrix4(object.matrixWorld)
  return sphere.distanceToPoint(eye.setFromMatrixPosition(camera.matrixWorld)) < NEAR_METRES
}

/** Counts the draws left out so far. An image that is kept has to be drawn again if it moved. */
export const skippedDraws = () => skipped

/** Counts a draw that was left out by other means. */
export const countSkippedDraw = () => void skipped++

/** Runs `render` and says whether it left nothing out: only then can its image be kept. */
export function drawsWhole(render: () => void): boolean {
  const before = skipped
  render()
  return skipped === before
}

/** How many frames of a renderer are under way unseen. Another may draw a visible one inside. */
const unseen = new WeakMap<object, number>()
const isUnseen = (renderer: object) => (unseen.get(renderer) ?? 0) > 0
/** The draws that such frames left out although nothing was missing. */
let passed = 0

/**
 * Runs `render`, a frame of `renderer` that nobody sees and that is drawn for its programs only: a
 * surface of the scene that has one is left out too, or thousands of them are encoded again for each
 * new program. Says whether every draw has its program. The image is no more whole for it
 * (`drawsWhole`).
 */
export function drawsForPrograms(renderer: object, render: () => void): boolean {
  const before = skipped - passed
  const outer = unseen.get(renderer) ?? 0
  unseen.set(renderer, outer + 1)
  try {
    render()
  } finally {
    unseen.set(renderer, outer)
  }
  return skipped - passed === before
}

/** The programs of `renderer` that are on their way. Three draws nothing that waits for one, held back or not. */
export const compilingPrograms = (renderer: object) => compiling.get(renderer) ?? 0

/** The picture that each object last lacked a draw in. */
const leftOut = new WeakMap<object, number>()

/** Whether a held view still lacks a draw of `object`: a recording made now would lack it too. */
export const isLeftOut = (object: object) => held.size > 0 && leftOut.has(object)

/** The renderers that draw an effect now, and whether it has all of its pipelines so far. */
const effects = new WeakMap<object, { whole: boolean }>()

/**
 * Runs `render`, an effect of several passes that ends in `output`, without waiting for a pipeline:
 * one it lacks compiles on the side, and a frame is asked for once it is there. `output` is black
 * until every pass is made. One that is missing leaves its clear colour, which the next would read.
 */
export function drawEffectWhenCompiled(
  renderer: Pick<Renderer, 'clearColor' | 'setClearColor' | 'setRenderTarget'>,
  output: RenderTarget,
  render: () => void,
): void {
  const effect = { whole: true }
  effects.set(renderer, effect)
  try {
    render()
  } finally {
    effects.delete(renderer)
  }
  if (effect.whole) return
  renderer.setClearColor(0x00_00_00, 1)
  renderer.setRenderTarget(output)
  renderer.clearColor()
}

/** Lets `renderer` leave draws out. Call it after it initialised. */
export function installDeferredPrograms(renderer: unknown, now = () => performance.now()): void {
  const r = (renderer ?? {}) as Loose
  const { _nodes: nodes, _pipelines: pipelines, _objects: objects } = r
  if (!(r.backend?.isWebGPUBackend && nodes?.nodeBuilderCache && pipelines && objects)) return
  const { _renderObjectDirect: draw } = r
  const { updateForRender } = pipelines
  let frameId = -1
  let hold = -1
  let picture = 0
  let spent = 0
  let buildMs = BUILD_BUDGET_MS
  /** Whether a transparent surface found no time for its build in this picture, and whose turn it is. */
  let glassWaits = false
  let glassTurn = false
  /** The draw in progress, whose own render can start others. */
  let current: Loose | null = null

  const hasFailed = (renderObject: Loose) =>
    r.backend.get(pipelines.get(renderObject).pipeline).error === true

  /** Whether the draw has a node build, or gets one within the budget of the frame. */
  const isBuilt = (renderObject: Loose) => {
    if (nodes.get(renderObject).nodeBuilderState) return true
    if (nodes.nodeBuilderCache.has(nodes.getForRenderCacheKey(renderObject))) return true
    const { object, camera, material } = renderObject
    if (glassTurn && !material.transparent) return false
    const budget = hurried && isNear(object, camera) ? Math.max(NEAR_BUDGET_MS, buildMs) : buildMs
    if (spent >= budget) {
      if (material.transparent) glassWaits = true
      return false
    }
    const start = now()
    renderObject.getNodeBuilderState()
    spent += now() - start
    return true
  }

  const leaveOut = (object: object) => {
    skipped++
    leftOut.set(object, picture)
  }

  /** As three marks a recording that lacks a pipeline, so that it is made again. */
  const spoilRecording = () => {
    const bundle = r._currentRenderBundle
    if (bundle) r.backend.get(bundle).version = -1
  }

  /** Leaves out a surface whose pipeline is made or on its way. Its nodes may draw for others. */
  const passOver = (renderObject: Loose) => {
    if (pipelines.isReady(renderObject)) {
      nodes.updateBefore(renderObject)
      nodes.updateAfter(renderObject)
      passed++
    } else if (hasFailed(renderObject)) return
    leaveOut(renderObject.object)
    spoilRecording()
  }

  r._renderObjectDirect = (...args: any[]) => {
    const [object, material, scene, camera, lights, , clipping, passId] = args
    const context = r._currentRenderContext
    // Only the surfaces of the scene and their reflections have several outputs. A shadow map is
    // kept, so it cannot miss a caster, and an effect that misses its quad blanks the picture.
    if (!held.size || !context?.mrt || object.isQuadMesh) return draw.apply(r, args)
    // Three counts frames in a browser callback of its own, which a hidden tab does not get.
    if (frameId !== nodes.nodeFrame.frameId || hold !== holds) {
      frameId = nodes.nodeFrame.frameId
      hold = holds
      picture++
      spent = 0
      // Three draws the opaque surfaces first. They would take the time of every picture until the
      // last of them has its program, and a house stands without its glass and water meanwhile.
      glassTurn = glassWaits && !glassTurn
      glassWaits = false
      // One that moves cannot wait for what a loading scene would build.
      buildMs = Math.min(...[...held].map((holder) => holder.buildMs))
      if (isUnseen(r)) buildMs *= UNSEEN_BUILDS
    }
    const renderObject = objects.get(
      object,
      material,
      scene,
      camera,
      lights,
      context,
      clipping,
      passId,
    )
    if (!isBuilt(renderObject)) {
      leaveOut(object)
      // Three builds the program of a draw that has none just to free it, or its geometry, and
      // keeps what it built for whatever pass was open then. The next frame makes the draw again.
      renderObject._bindings = []
      renderObject.dispose()
      spoilRecording()
      requestViewerFrame('deferred-program')
      return
    }
    if (isUnseen(r) && pipelines.get(renderObject).pipeline) return passOver(renderObject)
    const outer = current
    current = renderObject
    try {
      draw.apply(r, args)
    } finally {
      current = outer
    }
    // One that failed to compile is never drawn, however long a picture waits for it.
    if (!pipelines.isReady(renderObject) && !hasFailed(renderObject)) leaveOut(object)
    // Another material of it may be missing from this very picture.
    else if (leftOut.get(object) !== picture) leftOut.delete(object)
  }

  pipelines.updateForRender = function (renderObject: Loose) {
    const effect = effects.get(r)
    if (renderObject !== current && !effect) return updateForRender.call(this, renderObject)
    const started: Promise<unknown>[] = []
    this.getForRender(renderObject, started)
    if (effect && !this.isReady(renderObject)) effect.whole = false
    if (!started.length) return
    const count = (change: number) => compiling.set(r, compilingPrograms(r) + change)
    count(started.length)
    for (const pipeline of started)
      void pipeline.then(() => {
        count(-1)
        requestViewerFrame('deferred-program')
      })
  }
}
