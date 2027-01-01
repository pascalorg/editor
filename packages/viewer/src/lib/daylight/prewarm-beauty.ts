import type { WebGPURenderer } from 'three/webgpu'
import { isSupportedThreeRevision } from '../three-internals'
import type { BeautyScenePass } from './room-shadow-lighting'

type Loose = Record<string, any>

/** Three's internals that the twins are made with. Another revision may order them otherwise. */
export function supportsTwins(renderer: Loose): boolean {
  return !!(
    isSupportedThreeRevision('prewarm-beauty') &&
    renderer.backend?.isWebGPUBackend &&
    renderer.backend.bindingUtils?.createBindingsLayout &&
    renderer._objects?._renderObjects &&
    renderer._nodes?.nodeBuilderCache &&
    renderer._nodes._createNodeBuilderState &&
    renderer._pipelines?.caches
  )
}

/**
 * Sets the state that `scenePass` renders in. The caller puts it back, with what this returns,
 * before any other code can run.
 */
export function enterBeauty(
  r: Loose,
  scenePass: BeautyScenePass,
  context: Loose,
  lighting: unknown,
): () => void {
  const live = scenePass.getLiveRenderState()
  const contextNode = scenePass.getPassContextNode(r as WebGPURenderer)
  const target = r.getRenderTarget()
  const face = r.getActiveCubeFace()
  const level = r.getActiveMipmapLevel()
  const mrt = r.getMRT()
  const { toneMapping, outputColorSpace, _currentRenderContext } = r
  const { lighting: previousLighting, contextNode: previousContextNode } = r
  r.setRenderTarget(scenePass.renderTarget)
  r.setMRT(scenePass.getMRT())
  r.lighting = lighting
  if (contextNode) r.contextNode = contextNode
  if (live.toneMapping !== null) r.toneMapping = live.toneMapping
  if (live.outputColorSpace !== null) r.outputColorSpace = live.outputColorSpace
  r._currentRenderContext = context
  return () => {
    r.setRenderTarget(target, face, level)
    r.setMRT(mrt)
    r.lighting = previousLighting
    r.contextNode = previousContextNode
    r.toneMapping = toneMapping
    r.outputColorSpace = outputColorSpace
    r._currentRenderContext = _currentRenderContext
  }
}

/** Runs `task` in the state that `leave` puts back. */
export function within<T>(leave: () => void, task: () => T): T {
  try {
    return task()
  } finally {
    leave()
  }
}

/** What `buildInStages` rejects with when a stop does not end well. */
export const ABORTED = Symbol('pascal:prewarm-aborted')

/**
 * Three's own node build, which stops after each stage. `enter` sets the state it runs in and
 * returns what puts it back, so nothing of it is seen during a stop. The build goes on in the task
 * that ends the stop, before any other code.
 */
export async function buildInStages(
  createBuilder: () => Loose,
  enter: () => () => void,
  stop: () => Promise<boolean>,
): Promise<Loose> {
  let leave: (() => void) | null = enter()
  const pause = () => {
    leave?.()
    leave = null
  }
  try {
    const builder = createBuilder()
    if (typeof builder.buildAsync === 'function') {
      await builder.buildAsync(() => {
        pause()
        return new Promise<void>((resume, abort) => {
          void stop().then((alive) => {
            if (!alive) return abort(ABORTED)
            leave = enter()
            resume()
          })
        })
      })
    } else if (typeof builder.build === 'function') {
      // Three r188 removed `buildAsync`; still cooperate with scheduling and cancellation
      // before running the synchronous build.
      pause()
      const alive = await stop()
      if (!alive) throw ABORTED
      leave = enter()
      builder.build()
    } else {
      throw new Error('Three.js NodeBuilder exposes neither buildAsync() nor build()')
    }
    return builder
  } finally {
    pause()
  }
}
