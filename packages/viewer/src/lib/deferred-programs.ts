import { type Object3D, Sphere, Vector3 } from 'three'
import { requestViewerFrame } from './frame-demand'

type Loose = { [key: string]: any }

/** Time for node builds in one frame. The first one always runs, and takes some 20 ms. */
const BUILD_BUDGET_MS = 8
/** The same for what stands near a view that is about to be looked at closely: two builds. */
const NEAR_BUDGET_MS = 30
const NEAR_METRES = 30

let holders = 0
let hurried = 0
let skipped = 0

/**
 * Until the returned function is called, the surfaces of the scene that need a new program appear
 * once they have it, instead of holding up the frame that first shows them.
 *
 * For a view that moves on by itself and cannot wait: one pipeline compiled by its frame stops the
 * GPU process for most of a second, and the first look through a windshield needs fifty.
 */
export function deferNewPrograms(): () => void {
  holders++
  return once(() => holders--)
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

/** Lets `renderer` leave draws out. Call it after it initialised. */
export function installDeferredPrograms(renderer: unknown, now = () => performance.now()): void {
  const r = (renderer ?? {}) as Loose
  const { _nodes: nodes, _pipelines: pipelines, _objects: objects } = r
  if (!(r.backend?.isWebGPUBackend && nodes?.nodeBuilderCache && pipelines && objects)) return
  const { _renderObjectDirect: draw } = r
  const { updateForRender } = pipelines
  let frameId = -1
  let spent = 0
  /** The draw in progress, whose own render can start others. */
  let current: Loose | null = null

  /** Whether the draw has a node build, or gets one within the budget of the frame. */
  const isBuilt = (renderObject: Loose) => {
    if (nodes.get(renderObject).nodeBuilderState) return true
    if (nodes.nodeBuilderCache.has(nodes.getForRenderCacheKey(renderObject))) return true
    if (frameId !== nodes.nodeFrame.frameId) {
      frameId = nodes.nodeFrame.frameId
      spent = 0
    }
    const { object, camera } = renderObject
    const budget = hurried && isNear(object, camera) ? NEAR_BUDGET_MS : BUILD_BUDGET_MS
    if (spent >= budget) return false
    const start = now()
    renderObject.getNodeBuilderState()
    spent += now() - start
    return true
  }

  r._renderObjectDirect = (...args: any[]) => {
    const [object, material, scene, camera, lights, , clipping, passId] = args
    const context = r._currentRenderContext
    // Only the surfaces of the scene and their reflections have several outputs. A shadow map is
    // kept, so it cannot miss a caster, and an effect that misses its quad blanks the picture.
    if (!holders || !context?.mrt || object.isQuadMesh || r._currentRenderBundle)
      return draw.apply(r, args)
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
      skipped++
      // Three builds the program of a draw that has none just to free it, or its geometry, and
      // keeps what it built for whatever pass was open then. The next frame makes the draw again.
      renderObject._bindings = []
      renderObject.dispose()
      requestViewerFrame('deferred-program')
      return
    }
    const outer = current
    current = renderObject
    try {
      draw.apply(r, args)
    } finally {
      current = outer
    }
    if (!pipelines.isReady(renderObject)) skipped++
  }

  pipelines.updateForRender = function (renderObject: Loose) {
    if (renderObject !== current) return updateForRender.call(this, renderObject)
    const compiling: Promise<unknown>[] = []
    this.getForRender(renderObject, compiling)
    for (const pipeline of compiling)
      void pipeline.then(() => requestViewerFrame('deferred-program'))
  }
}
