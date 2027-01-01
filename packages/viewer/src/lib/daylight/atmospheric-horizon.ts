import { MathUtils, type Vector3 } from 'three'
import {
  abs,
  exp,
  float,
  length,
  max,
  mix,
  normalize,
  pow,
  renderGroup,
  select,
  smoothstep,
  uniform,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'

/**
 * One haze for the sky, the ground and the sea. The dome used to bend sharply at the horizon and to
 * darken right under it, while the ground and the water faded to the colour just above: from a
 * tower their far edge showed as a line. Here the dome holds the colour they fade to from the
 * horizon down to where they end, and rises from it with no kink.
 */

type Scalar = Node<'float'>
type RGB = Node<'vec3'>

const shared = (value: number) => uniform(value).setGroup(renderGroup)

/** Metres of ground before its fade begins, and at which it ends, for an eye near the ground. */
const FADE_START = 250
const FADE_END = 2600
/** The ground and the sea are discs of 6 km. The fade ends inside them. */
const LAST_GROUND = 5400

export const horizonUniforms = {
  /** 1 on Ultra. At 0 every curve below is the one High, Medium and Low always had. */
  smooth: shared(0),
  /** How far under the horizon the haze reaches, as the sine of the angle: past the last ground. */
  depth: shared(0.1),
  /** Metres at which the ground starts to fade, and at which only haze is left. */
  fadeStart: shared(FADE_START),
  fadeEnd: shared(FADE_END),
}

/** Above this, 3.4 degrees up, the sky is exactly what it was, and so are the meters and windows that read it. */
const JOIN = 0.06
const POWER = 0.55
// The parabola through 0 that meets `y ** POWER` at JOIN with its value and its slope.
const LEVEL = JOIN ** POWER
const RISE = (LEVEL * (2 - POWER)) / JOIN
const BEND = (LEVEL * (1 - POWER)) / JOIN ** 2
/** From the end of the haze down to where the lower half of the dome is what it was. */
const BELOW = 0.2
/** Angle over which ground at eye level softens into the haze: some 12 pixels of a 1080p frame. */
const GRAZE = 0.01
/** Haze thins out by e over this many metres. */
const HAZE_HEIGHT = 500

export type HorizonBand = {
  /** Weight of the zenith colour over the horizon's. */
  up: number
  /** Weight of the ground colour over that. */
  down: number
  /** Weight of the warm band round the sun's heading. */
  glow: number
  /** Weight of the grey a covered sky takes on. */
  veil: number
}

/** The four weights of the sky's gradient at a direction's `y`. See `smoothHorizonSky`. */
export function smoothHorizonSkyCpu(y: number, smooth = horizonUniforms.smooth.value): HorizonBand {
  const lift = Math.abs(y) ** POWER
  const sharp = {
    up: y >= 0 ? lift : 0,
    down: y >= 0 ? 0 : lift,
    glow: Math.exp(-6 * Math.abs(y)),
    veil: MathUtils.smoothstep(y, -0.2, 0.05),
  }
  if (smooth <= 0) return sharp
  const rise = hazeRiseCpu(y)
  const down = belowCpu(-y)
  const soft = {
    up: rise < JOIN ? rise * (RISE - BEND * rise) : rise ** POWER,
    down,
    glow: Math.exp(-6 * rise) * (1 - down) ** 2,
    veil: (1 - down) ** 2,
  }
  const blend = (key: keyof HorizonBand) => MathUtils.lerp(sharp[key], soft[key], smooth)
  return { up: blend('up'), down: blend('down'), glow: blend('glow'), veil: blend('veil') }
}

/** `y` from JOIN up and 0 under the horizon, leaving it level and with no corner between the two. */
function hazeRiseCpu(y: number): number {
  const t = MathUtils.clamp(y / JOIN, 0, 1)
  return JOIN * t * t * (2 - t) + Math.max(y - JOIN, 0)
}

function belowCpu(down: number): number {
  const end = horizonUniforms.depth.value
  const last = end + BELOW
  const t = MathUtils.clamp((down - end) / BELOW, 0, 1)
  const slope = BELOW * POWER * last ** (POWER - 1)
  const joined = t * t * (last ** POWER * (3 - 2 * t) + slope * (t - 1))
  return down < last ? joined : down ** POWER
}

const hazeRise = (y: Scalar): Scalar => {
  const t = y.div(JOIN).clamp(0, 1)
  return t.mul(t).mul(t.sub(2)).mul(-JOIN).add(y.sub(JOIN).max(0))
}

function below(down: Scalar): Scalar {
  const { depth } = horizonUniforms
  const last = depth.add(BELOW)
  const t = down.sub(depth).div(BELOW).clamp(0, 1)
  const value = pow(last, POWER)
  const slope = pow(last, POWER - 1).mul(BELOW * POWER)
  const joined = t.mul(t).mul(value.mul(t.mul(-2).add(3)).add(slope.mul(t.sub(1))))
  return select(down.lessThan(last), joined, pow(down.max(last), POWER))
}

/**
 * The weights of the sky's gradient at a direction's `y`, for
 * `mix(mix(horizon, top, up), ground, down)`, its warm band and its greying under clouds.
 */
export function smoothHorizonSky(y: Scalar): { [K in keyof HorizonBand]: Scalar } {
  const { smooth } = horizonUniforms
  const lift = pow(abs(y), POWER)
  const over = y.greaterThanEqual(0)
  const rise = hazeRise(y)
  const down = below(y.negate())
  const clear = down.oneMinus().mul(down.oneMinus())
  const soft = select(
    rise.lessThan(JOIN),
    rise.mul(rise.mul(-BEND).add(RISE)),
    pow(rise.max(JOIN), POWER),
  )
  return {
    up: mix(select(over, lift, 0), soft, smooth),
    down: mix(select(over, 0, lift), down, smooth),
    glow: mix(exp(abs(y).mul(-6)), exp(rise.mul(-6)).mul(clear), smooth),
    veil: mix(smoothstep(-0.2, 0.05, y), clear, smooth),
  }
}

/**
 * Where to read the glow around the sun for a direction, and how much of it there is: under the
 * horizon the haze keeps the glow it has at it. The sun's disc itself still sets behind the horizon.
 */
export function horizonAureole(direction: RGB): { direction: RGB; share: Scalar } {
  const { smooth } = horizonUniforms
  const { y } = direction
  const lifted = normalize(vec3(direction.x, mix(y, hazeRise(y), smooth), direction.z))
  const share = mix(smoothstep(-0.01, 0.02, y), below(y.negate()).oneMinus(), smooth)
  return { direction: lifted, share }
}

/** Where on the dome the haze straight ahead is read, for everything that fades into it. */
export const horizonHeading = (direction: RGB): RGB => {
  // On Ultra the same angle however steep the ray is: looking down, it is still the haze.
  const low = length(direction.xz).mul(-0.03)
  return vec3(direction.x, mix(float(0.004), low, horizonUniforms.smooth), direction.z)
}

/**
 * How much of the haze lies in front of a point of the ground or the sea, `offset` away from the
 * eye. It is complete before the surface ends and before the far plane cuts it, at any height. Seen
 * from eye level all of that happens within a pixel or two, so a `level` surface seen edge-on
 * softens as well. `from` and `to` are the metres of the fade for an eye near the ground.
 */
export function horizonAerialFade(
  offset: RGB,
  { from = FADE_START, to = FADE_END, level = true } = {},
): Scalar {
  const { smooth, fadeStart, fadeEnd } = horizonUniforms
  const along = length(offset.xz)
  const far = smoothstep(fadeStart.mul(from / FADE_START), fadeEnd.mul(to / FADE_END), along)
  if (!level) return far
  const graze = smoothstep(0, GRAZE, abs(offset.y).div(max(along, 1e-3)))
    .oneMinus()
    .mul(smoothstep(60, 400, along))
    .mul(smooth)
  return far.oneMinus().mul(graze.oneMinus()).oneMinus()
}

/**
 * The range of that fade for an eye `height` metres up. The higher the eye, the more of its view
 * goes through thin air, and the further it sees.
 */
export function horizonFogRange(
  height: number,
  far: number,
  smooth = horizonUniforms.smooth.value,
) {
  const up = Math.max(height, 0) / HAZE_HEIGHT
  // The mean density of the air between the eye and the ground, over the density at the ground.
  const mean = up > 1e-3 ? -Math.expm1(-up) / up : 1
  const reach = MathUtils.lerp(1, 1 / mean, smooth)
  const fogEnd = Math.min(FADE_END * reach, LAST_GROUND, far * 0.9)
  return { fogStart: Math.min(FADE_START * reach, fogEnd * 0.1), fogEnd }
}

/** Sets the haze for this frame's eye. Call it before anything reads the range. */
export function driveHorizon(eye: Pick<Vector3, 'y'>, far: number, ultra: boolean) {
  horizonUniforms.smooth.value = ultra ? 1 : 0
  const range = horizonFogRange(eye.y, far)
  horizonUniforms.fadeStart.value = ultra ? range.fogStart : FADE_START
  horizonUniforms.fadeEnd.value = ultra ? range.fogEnd : FADE_END
  const sine = Math.max(eye.y, 0) / Math.hypot(eye.y, range.fogEnd)
  horizonUniforms.depth.value = MathUtils.clamp(sine + 0.015, 0.1, 0.6)
  return range
}
