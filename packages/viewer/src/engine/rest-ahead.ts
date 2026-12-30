import type { Camera } from 'three'
import type { RenderCompiler } from './compiler/render-compiler'
import { OpeningPipelines } from './opening-pipelines'
import type { BakeAhead } from './static-render-ahead'
import type { StaticRenderScene } from './static-render-scene'
import type { SceneOpenings, StaticSceneGuard } from './types'
import { isCameraMoving } from './view-motion'

/** What a view at rest prepares, for the first frames that move. At rest nothing asks for a draw. */
export class RestAhead {
  private readonly openings = new OpeningPipelines(() => this.requestFrame('opening-pipelines'))
  private bakeAsked = false

  constructor(private readonly requestFrame: (reason: string) => void) {}

  /** The static scene bakes on its second idle draw. */
  wakeForBake(
    scene: StaticRenderScene | undefined,
    { hasDirtyNodes, liveLevelIds }: StaticSceneGuard,
  ): void {
    const waiting = !!scene && !scene.isReady && !hasDirtyNodes && !liveLevelIds?.size
    const idle = waiting && scene.getStats().lastFallbackReason === 'not-armed-idle'
    if (idle && !this.bakeAsked) this.requestFrame('static-prebake')
    this.bakeAsked = idle
  }

  /**
   * What this frame submits for its pipelines alone: one thing at a time, a new bake first.
   * `openings` is undefined for a frame that has something else to finish.
   */
  ahead(
    bake: BakeAhead | null | undefined,
    openings: SceneOpenings | undefined,
    compiler: RenderCompiler,
    camera: Camera,
  ): BakeAhead | OpeningPipelines | null {
    if (isCameraMoving()) {
      this.openings.moved()
      // The loop may stop at the last frame that moved, and none would be of a view at rest.
      if (openings) this.requestFrame('opening-pipelines')
    } else if (openings) {
      const next = this.openings.atRest(compiler, camera, openings)
      if (!bake?.bake) return next
    }
    return bake?.bake ? bake : null
  }

  dispose(): void {
    this.openings.dispose()
  }
}
