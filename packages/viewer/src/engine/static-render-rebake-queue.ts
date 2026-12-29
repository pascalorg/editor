import { type PerspectiveCamera, type Scene, Vector3 } from 'three'
import { onlyCullingHooks, trackCullingHooks } from '../lib/layer-pass'
import { SCENE_LAYER } from '../lib/layers'
import type { PartitionedSnapshot } from './static-render-slices'

/** While the view moves, a storey is baked again for new detail levels alone at most this often. */
export const MODEL_SWAP_HOLD_MS = 1000

/**
 * The storeys whose bake no longer matches the scene. A waiting storey is drawn live, so a moving
 * view can take them one per frame without showing anything stale.
 */
export class SliceRebakeQueue {
  readonly dirty = new Set<string>()
  /** Left alone for one frame, so React can commit the meshes of an added or removed node. */
  readonly deferred = new Set<string>()
  /** Rebaked while others waited. A storey that keeps changing goes behind them. */
  private readonly served = new Set<string>()
  private readonly bakedAt = new Map<string, number>()
  private readonly eye = new Vector3()
  private eyeKnown = false

  clear(): void {
    this.dirty.clear()
    this.deferred.clear()
    this.served.clear()
    this.bakedAt.clear()
  }

  done(levelId: string): void {
    this.dirty.delete(levelId)
    this.bakedAt.set(levelId, performance.now())
  }

  /**
   * Whether replaced models can wait. A drive switches the detail of one item after another, and
   * each switch would bake the whole storey again.
   */
  holdsSwaps(levelId: string): boolean {
    return performance.now() - (this.bakedAt.get(levelId) ?? -Infinity) < MODEL_SWAP_HOLD_MS
  }

  /** Takes what this frame rebakes: everything, or only the storey nearest to the eye. */
  take(
    levels: PartitionedSnapshot['levels'],
    live: ReadonlySet<string>,
    single: boolean,
  ): { due: string[]; waiting: number } {
    const ready = [...this.dirty].filter((id) => !live.has(id) && !this.deferred.delete(id))
    if (!single || ready.length <= 1) {
      this.served.clear()
      return { due: ready, waiting: 0 }
    }
    let next = ready.filter((id) => !this.served.has(id))
    if (next.length === 0) {
      this.served.clear()
      next = ready
    }
    const distance = (id: string) =>
      this.eyeKnown
        ? Math.abs((levels.get(id)?.levelObj?.matrixWorld.elements[13] ?? Infinity) - this.eye.y)
        : 0
    const nearest = next.reduce((best, id) => (distance(id) < distance(best) ? id : best))
    this.served.add(nearest)
    return { due: [nearest], waiting: ready.length - 1 }
  }

  /** Runs `draw` and remembers the eye it was drawn from. A light's camera is not one. */
  watchEye<T>(scene: Scene, draw: () => T): T {
    const filtersOnly = onlyCullingHooks(scene)
    const before = scene.onBeforeRender
    let seen = false
    scene.onBeforeRender = (...args) => {
      const camera = args[2] as PerspectiveCamera | undefined
      if (!seen && camera?.isPerspectiveCamera && camera.layers.isEnabled(SCENE_LAYER)) {
        this.eye.setFromMatrixPosition(camera.matrixWorld)
        this.eyeKnown = seen = true
      }
      before.apply(scene, args)
    }
    const forgetHooks = filtersOnly ? trackCullingHooks(scene) : undefined
    try {
      return draw()
    } finally {
      forgetHooks?.()
      scene.onBeforeRender = before
    }
  }
}
