import type { Object3D } from 'three'
import { CanvasTarget, Vector2, type WebGPURenderer } from 'three/webgpu'
import { warmRenderPipelines } from './background-pipelines'
import { countSkippedDraw, drawsWhole } from './deferred-programs'
import { requestShadowUpdate } from './shadow-cache'

/**
 * The first pictures after the quality tier changes. A tier draws every surface and every
 * full-screen pass with programs of its own. Compiled by the frame that needs them, they stop the
 * browser for as long as they all take, which is most of a minute with a cold shader cache.
 *
 * Until the new tier has them, its frames compile them on the side and draw to a canvas nobody
 * sees: the last picture of the old tier stays up. A camera that moves meanwhile is shown what the
 * new tier can draw so far, as while a scene loads.
 */
export class LookTransition {
  private active = false
  /** Whether the camera moved since the change: the old picture is of another view by now. */
  private moved = false
  /** Whether the full-screen passes have their programs. A picture is black without them. */
  private composited = false
  /** Tells the change under way from an earlier one. */
  private turn = 0
  private hidden: CanvasTarget | null = null
  private readonly size = new Vector2()

  /** Whether the frames still lack programs of the tier that was asked for. */
  get running() {
    return this.active
  }

  begin(): void {
    this.active = true
    this.turn++
    this.moved = false
    this.composited = false
  }

  /** The camera of the next frame is not that of the last one. */
  move(): void {
    this.moved = true
  }

  /**
   * Runs `render`, one synchronous frame of `scene`. Call it while new programs are deferred
   * (`InitialPresentation`), or the surfaces hold up the frame all the same.
   */
  draw(renderer: WebGPURenderer, scene: Object3D, render: () => void): void {
    if (!this.active) {
      render()
      return
    }
    const { turn } = this
    let whole = false
    let composited = true
    const frame = () => {
      whole = drawsWhole(() => {
        const building = warmRenderPipelines(renderer, scene, render, {
          onLeftOut: (object) => {
            // Passes that keep their image have to draw it again.
            countSkippedDraw()
            if ((object as { isQuadMesh?: boolean }).isQuadMesh) composited = false
          },
        })
        // What cannot be built is never drawn: nothing is left to wait for.
        building?.catch(() => {
          if (turn === this.turn) this.end()
        })
      })
    }
    if (this.moved && this.composited) frame()
    else this.unseen(renderer, frame)
    this.composited = composited
    // The next frame has every program, and is shown.
    if (whole) this.end()
  }

  /** The next frame is shown, and compiles what it lacks. */
  end(): void {
    if (!this.active) return
    this.active = false
    this.hidden?.dispose()
    this.hidden = null
    // The maps were drawn while casters had no program.
    requestShadowUpdate('toggle')
  }

  private unseen(renderer: WebGPURenderer, frame: () => void): void {
    const shown = renderer.getCanvasTarget()
    this.hidden ??= new CanvasTarget(new OffscreenCanvas(1, 1))
    const { width, height } = renderer.getSize(this.size)
    const ratio = renderer.getPixelRatio()
    const current = this.hidden.getSize(new Vector2())
    renderer.setCanvasTarget(this.hidden)
    if (current.x !== width || current.y !== height || this.hidden.getPixelRatio() !== ratio)
      this.hidden.setDrawingBufferSize(width, height, ratio)
    try {
      frame()
    } finally {
      renderer.setCanvasTarget(shown)
    }
  }
}
