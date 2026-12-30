import type { Object3D } from 'three'
import { CanvasTarget, Vector2, type WebGPURenderer } from 'three/webgpu'
import { warmRenderPipelines } from './background-pipelines'
import { countSkippedDraw, drawsForPrograms, drawsWhole } from './deferred-programs'
import { requestShadowUpdate } from './shadow-cache'

/**
 * The first pictures after the quality tier changes. A tier draws every surface and every
 * full-screen pass with programs of its own. Compiled by the frame that needs them, they stop the
 * browser for as long as they all take, which is most of a minute with a cold shader cache.
 *
 * Until the new tier has them, its frames compile them on the side and draw to a canvas nobody
 * sees: the last picture of the old tier stays up. A camera that moves meanwhile is shown what the
 * new tier can draw so far, as while a scene loads.
 *
 * The frames nobody sees draw only what still lacks a program, and one more draws everything: the
 * images that passes keep, and the programs that only a whole picture asks for.
 */
export class LookTransition {
  private active = false
  /** Whether the camera moved since the change: the old picture is of another view by now. */
  private moved = false
  /** Whether the full-screen passes have their programs. A picture is black without them. */
  private composited = false
  /** Whether a frame has asked for the programs of the shadow maps. */
  private shadowed = false
  /** Whether every draw of the last frame had its program: the next can be drawn whole. */
  private built = false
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
    this.shadowed = false
    this.built = false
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
    const seen = this.moved && this.composited
    const lean = !seen && !this.built
    const putOffShadows = lean && this.shadowed
    let whole = false
    let built = false
    let composited = true
    const frame = () => {
      const draw = () => {
        const building = warmRenderPipelines(renderer, scene, render, {
          putOffShadows,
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
      }
      whole = drawsWhole(() => {
        built = lean ? drawsForPrograms(renderer, draw) : drawsWhole(draw)
      })
    }
    if (seen) frame()
    else this.unseen(renderer, frame)
    this.composited = composited
    this.built = built
    this.shadowed = true
    // The next frame has every program, and is shown.
    if (whole) this.end()
  }

  /** The next frame is shown, and compiles what it lacks. */
  end(): void {
    if (!this.active) return
    this.active = false
    this.dropHidden()
    // The maps were drawn while casters had no program.
    requestShadowUpdate('toggle')
  }

  private dropHidden(): void {
    this.hidden?.dispose()
    this.hidden = null
  }

  private unseen(renderer: WebGPURenderer, frame: () => void): void {
    const shown = renderer.getCanvasTarget()
    this.hidden ??= new CanvasTarget(new OffscreenCanvas(1, 1))
    const { hidden } = this
    const { width, height } = renderer.getSize(this.size)
    const ratio = renderer.getPixelRatio()
    const current = hidden.getSize(new Vector2())
    let sized = false
    try {
      renderer.setCanvasTarget(hidden)
      if (current.x !== width || current.y !== height || hidden.getPixelRatio() !== ratio)
        hidden.setDrawingBufferSize(width, height, ratio)
      sized = true
      frame()
    } finally {
      renderer.setCanvasTarget(shown)
      // It has its new size before its listeners hear of it. If one throws, the rest never do.
      if (!sized) this.dropHidden()
    }
  }
}
