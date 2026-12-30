import type BloomNode from 'three/addons/tsl/display/BloomNode.js'
import { Fn, float, If, luminance, mix, screenUV, smoothstep, uniform, vec3, vec4 } from 'three/tsl'
import type { Node, NodeBuilder } from 'three/webgpu'
import { undergroundEarthNode } from '../underground-ambiance'
import { daylightUniforms } from './runtime'

type Float = Node<'float'>
type Vec3 = Node<'vec3'>

/** 1 = the eye has adapted to the window in front of it (see `IndoorEyeAdaptation`). */
export const windowAdaptation = uniform(0)
/** 1 = a window far brighter than the room is in view (see `IndoorEyeAdaptation`). */
export const windowInView = uniform(1)
/** 1 = a high sun, by which a window can dazzle. 0 at dusk and below Ultra. */
export const windowGlare = uniform(0)

/**
 * How much a window dazzles this camera, 0 to 1. It takes one in view, a room darker than the
 * outdoors and an eye that has yet to adapt: never from outside, in front of the glass, with the
 * window behind you or in a glazed suite.
 */
export const windowGlareNode = () =>
  windowGlare
    .mul(daylightUniforms.cameraOutside.oneMinus())
    .mul(windowInView.sub(windowAdaptation).max(0))
export const windowGlareShare = () =>
  windowGlare.value *
  (1 - daylightUniforms.cameraOutside.value) *
  Math.max(0, windowInView.value - windowAdaptation.value)

/**
 * What the outdoors is multiplied by, seen or mirrored: 1 from outside, to an eye adapted to it,
 * and below Ultra.
 */
export const windowGainNode = () =>
  mix(
    daylightUniforms.ultraWindowGain,
    float(1),
    daylightUniforms.cameraOutside.max(windowAdaptation),
  )

/**
 * Where a glaze indoors looks up the sky. From across a room a window mirrors only the haze within
 * a few degrees of the horizon, one flat white. This reads higher up, where the clouds are, and
 * spreads the angle, so each tilted tile shows its own piece of sky. It keeps the order of heights
 * (no cloud shows twice) and leaves the zenith in place.
 */
export const indoorSkyDirection = (direction: Vec3): Vec3 =>
  raisedSkyDirection(
    direction,
    daylightUniforms.ultraSkySpread.mul(daylightUniforms.cameraOutside.oneMinus()),
  )

/** That lookup at a `spread` of 0 to 1, for any glass that mirrors the haze of the horizon. */
export function raisedSkyDirection(direction: Vec3, spread: Float): Vec3 {
  const share = smoothstep(0, 1, direction.y.abs()).oneMinus().mul(spread)
  const y = direction.y.add(direction.y.mul(0.8).add(0.28).mul(share))
  return vec3(direction.x, y, direction.z).normalize()
}

/** The far plane: with reversed depth 1 is the near one, which an orthographic ray cannot start from. */
const farDepth = Fn((builder: NodeBuilder) => float(builder.renderer.reversedDepthBuffer ? 0 : 1))

/** World direction through this pixel. */
export function backdropDirection(projectionInverse: Node<'mat4'>, world: Node<'mat4'>): Vec3 {
  const x = screenUV.x.mul(2).sub(1)
  const y = float(1).sub(screenUV.y).mul(2).sub(1)
  const ndc = vec4(x, y, farDepth(), 1)
  const ray = projectionInverse.mul(ndc)
  return world.mul(vec4(ray.xyz, 0)).xyz.normalize()
}

/** Most a window feeds the bloom, in display whites: at its real level the sky would veil the room. */
const PEAK = 3
/** How far a sky far above display white pales to a warm one. */
const BURN = 0.75
/** Sunlit white, at a luminance of 1. */
const WARM_WHITE = [1.05, 1, 0.86] as const

/** Keeps `rgb` as it is well below `limit` (luminance) and never lets it pass, hue kept. */
export function rollOff(rgb: Vec3, limit: Float) {
  const over = luminance(rgb).div(limit)
  return rgb.div(over.pow(4).add(1).pow(0.25))
}

/** The sky a camera indoors sees where nothing covers it (`coverage` 0), as light for the bloom. */
export function windowGlow({
  coverage,
  direction,
  sky,
  exposureInverse,
}: {
  coverage: Float
  direction: Vec3
  sky: (direction: Vec3) => Vec3
  exposureInverse: Float
}): Vec3 {
  // Dusk rooms take in more sky than they show, and expose for the dark: its level alone would pass.
  const sunUp = smoothstep(0, 0.25, daylightUniforms.ultraNightGlow).oneMinus()
  return Fn(() => {
    const glow = vec3(0).toVar()
    const through = coverage
      .oneMinus()
      .mul(daylightUniforms.cameraOutside.oneMinus())
      .mul(undergroundEarthNode().oneMinus())
      .mul(sunUp)
      .toVar()
    If(through.greaterThan(0.001), () => {
      const seen = sky(direction).max(0).mul(windowGainNode()).toVar()
      // Like any other light, only what passes display white blooms: not a dusk sky.
      const level = luminance(seen).div(exposureInverse).toVar()
      const bright = smoothstep(1.15, 1.7, level)
      const white = vec3(...WARM_WHITE).mul(luminance(seen))
      seen.assign(mix(seen, white, smoothstep(1.7, 5, level).mul(BURN)))
      glow.assign(rollOff(seen, exposureInverse.mul(PEAK)).mul(through.mul(bright)))
    })
    return glow
  })()
}

type HighPassInputs = { threshold: Float }

/**
 * Adds `light` behind the bloom's high pass. In its input the threshold and knee, whose width
 * moves with the exposure, would decide how much of a capped sky is left. While a window dazzles,
 * what the high pass lets through keeps to the same `PEAK`: an opaque frosted pane or a patch of
 * sun then glows like the clear pane beside it, not twice as much.
 */
export function addBloomLight(bloom: BloomNode, light: Vec3) {
  const filtered = bloom as unknown as { highPassFn: (inputs: HighPassInputs) => Node<'vec4'> }
  const highPass = filtered.highPassFn
  filtered.highPassFn = (inputs) =>
    Fn(() => {
      const passed = highPass(inputs).toVar()
      // By day the threshold is display white.
      const capped = rollOff(passed.rgb, inputs.threshold.mul(PEAK))
      return vec4(mix(passed.rgb, capped, windowGlareNode()).add(light), passed.a)
    })()
}
