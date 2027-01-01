import { type Camera, MathUtils } from 'three'
import { context, dot, Fn, screenSize, screenUV, uniform } from 'three/tsl'
import type { Node, TextureNode } from 'three/webgpu'
import type useViewer from '../../store/use-viewer'
import { tierCapabilities } from '../device-tier'

/**
 * Radial terms of the lens (Brown-Conrady, scene to picture), for a radius of 1 at the corner of
 * the frame: negative is barrel. Together they magnify the centre by 6 % and bow the long edges of
 * a 16:9 picture by 4.6 % of its half-height. `LENS_K2` acts near the sides, on the uprights there.
 * Neither may be positive: see `lensShift`.
 */
export const LENS_K1 = -0.045
export const LENS_K2 = -0.015
/** Seconds the lens takes to come in or leave. */
export const LENS_RAMP = 0.25
/** Below this the picture is not resampled at all. */
const LENS_OFF = 1e-4

type LensState = Pick<
  ReturnType<typeof useViewer.getState>,
  'walkthroughMode' | 'walkthroughMovement' | 'renderQuality' | 'transparentBackground' | 'debugAov'
>

/** The perspective picture of High and Ultra, on foot or at the wheel: the drone is a walkthrough of the store too. */
function wearsLens(state: LensState, camera: Camera) {
  return (
    state.walkthroughMode &&
    (state.walkthroughMovement === 'walk' || state.walkthroughMovement === 'drive') &&
    tierCapabilities(state.renderQuality).walkthroughLens &&
    !state.transparentBackground &&
    state.debugAov === 'beauty' &&
    'isPerspectiveCamera' in camera
  )
}

/**
 * How far from the pixel at `uv` the lens reads the picture. It samples through the inverse of the
 * lens (`1 - k1 r² - k2 r⁴`, to first order), zoomed so that the corners stay where they are: the
 * ray scales by `(1 - k1 r² - k2 r⁴) / (1 - k1 - k2)`. While no term is positive that only grows
 * with r, and is 1 at the corners. So every pixel reads on its own ray and no farther out than
 * itself: nothing is read outside the frame, at any strength.
 */
export function lensShift(uv: Node<'vec2'>, strength: Node<'float'>): Node<'vec2'> {
  const ray = uv.sub(0.5)
  const pixels = ray.mul(screenSize)
  const radius2 = dot(pixels, pixels).div(dot(screenSize, screenSize).mul(0.25))
  const k1 = strength.mul(LENS_K1)
  const k2 = strength.mul(LENS_K2)
  const bent = k1.mul(radius2.oneMinus()).add(k2.mul(radius2.mul(radius2).oneMinus()))
  return ray.mul(bent.div(k1.add(k2).oneMinus()))
}

/** The curve of a real wide angle, over the walk and the drive alone. It outlives pipelines. */
export class WalkthroughLens {
  /** 0 to 1, and exactly 0 when the picture must reach the screen untouched. */
  readonly strength = uniform(0)
  private ramp = 0

  /**
   * Moves the ramp by one frame. A capture sees no lens, and gives it back as it was. True while
   * the ramp still has to move: the next frame is needed then.
   */
  advance(state: LensState, camera: Camera, delta: number, capture: boolean): boolean {
    const target = wearsLens(state, camera) ? 1 : 0
    // A stall, such as the first frame of a walkthrough, does not skip the ramp.
    const step = MathUtils.clamp(delta, 0, 0.1) / LENS_RAMP
    this.ramp += MathUtils.clamp(target - this.ramp, -step, step)
    const eased = MathUtils.smoothstep(this.ramp, 0, 1)
    const hidden = capture || !('isPerspectiveCamera' in camera) || eased <= LENS_OFF
    this.strength.value = hidden ? 0 : eased
    return this.ramp !== target
  }

  /**
   * `picture` seen through the lens: every read it makes of a rendered target moves by the shift of
   * its pixel, a sharpening tap with its centre. That takes no pass and no target of its own. Without
   * strength the coordinate is the read's own one and not a sum with 0, which Metal rounds apart.
   */
  bend(picture: Node<'vec4'>): Node<'vec4'> {
    return Fn(() => {
      const shift = lensShift(screenUV, this.strength).toVar()
      const getUV = (node: TextureNode) => {
        const uv = (node.uvNode ?? node.getDefaultUV()) as Node<'vec2'>
        if (!node.sampler || !node.value.isRenderTargetTexture) return uv
        return this.strength.greaterThan(0).select(uv.add(shift), uv)
      }
      return context(picture, { getUV, forceUVContext: true })
    })() as unknown as Node<'vec4'>
  }
}
