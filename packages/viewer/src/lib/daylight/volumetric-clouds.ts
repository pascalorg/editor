import { Color, MathUtils, Vector3 } from 'three'
import {
  Break,
  dot,
  exp,
  Fn,
  float,
  fract,
  getViewPosition,
  If,
  int,
  isBackgroundDepth,
  Loop,
  log2,
  max,
  min,
  mix,
  screenCoordinate,
  screenUV,
  select,
  smoothstep,
  sqrt,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import {
  cloudBody,
  cloudDeckFor,
  cloudDetail,
  cloudField,
  cloudHeight,
  cloudPoint,
  cloudScale,
  cloudShade,
  FINE,
  meanDensity,
} from './cloud-field'
import type { SolarLight } from './solar'
import { backdropDirection } from './window-radiance'

/**
 * Clouds with a real place over the scene, that a camera can look up at, fly through and look down
 * on, and that a tower can stand in. One short march through the cloud layer per pixel, in the
 * composite, with no texture of its own.
 */

type Scalar = Node<'float'>
type RGB = Node<'vec3'>

/** Most steps of one march, for an eye in the clouds that sees far between them. */
const MOST = 48
/**
 * Steps end at the same distances from the eye for every pixel, so that neighbours meet a cloud at
 * the same place: starting each ray's steps where it enters the clouds combs their edges. Steps
 * grow with distance by GROWTH, from FIRST * GROWTH metres. Neither may follow the camera: every
 * step would slide as it moves, and the clouds would boil.
 */
const FIRST = 500
const GROWTH = 0.032
/** Share of a step by which pixels differ in where they take it. */
const GRAIN = 0.12
/**
 * Metres of layer one march looks through, on top of as many as it is away: a grazing ray only meets
 * the tops of far clouds long after it has entered.
 */
const RANGE = 1600
/** Metres over which clouds pale into the haze of the horizon, and at which none are left. */
const HAZE = 3900
const LIMIT = 11_000
/** Light lost per metre of the densest cloud. */
const EXTINCTION = 0.05

const light = {
  /** Towards the sun, or at night the moon. */
  toKey: uniform(new Vector3(0, 1, 0)),
  /** What a cloud lit by it from the side sends to the eye. */
  key: uniform(new Color(0, 0, 0)),
  /** The same of the sky over the clouds, and of the horizon, the ground and the city under them. */
  sky: uniform(new Color(0, 0, 0)),
  under: uniform(new Color(0, 0, 0)),
}
const KEY = light.key as unknown as RGB
const SKY = light.sky as unknown as RGB
const UNDER = light.under as unknown as RGB

/** A flash of lightning in the clouds: where, its colour, and how bright. No work at 0. */
export const cloudFlash = {
  lightningPos: uniform(new Vector3()),
  lightningColor: uniform(new Color(0, 0, 0)),
  lightningIntensity: uniform(0),
}
/** Metres of a standard layer over which a flash halves, and over which thick cloud swallows it. */
const FLASH_NEAR = 95
const FLASH_REACH = 210
/** What cloud passes on from lump to lump: how much of a flash, and how far. It lifts the whole deck. */
const FLASH_SPREAD = 0.06
const FLASH_SPREAD_REACH = 750

/** What a flash sends to the eye from the cloud at a point `body` deep, `size` the layer's scale. */
function flashScatter(at: RGB, body: Scalar, size: Scalar): RGB {
  const { lightningPos, lightningColor, lightningIntensity } = cloudFlash
  const away = lightningPos.sub(at).toVar()
  const metres = away.length().max(1).toVar()
  // The lump on the way to the flash stands dark against it. That is what draws the billows.
  const lump = cloudBody(cloudPoint(at.add(away.mul(metres.min(size.mul(38)).div(metres)))))
    .clamp(0, 1)
    .toVar()
  const reach = metres.div(size).toVar()
  const swallowed = reach.div(FLASH_REACH).mul(body.min(1.2).mul(1.1).add(0.45))
  const near = reach.div(FLASH_NEAR)
  const straight = exp(swallowed.add(lump.mul(1.9)).negate()).div(near.mul(near).add(1))
  const spread = exp(reach.div(-FLASH_SPREAD_REACH)).mul(FLASH_SPREAD).mul(lump.mul(-0.6).add(1))
  return (lightningColor as unknown as RGB).mul(lightningIntensity).mul(straight.add(spread))
}

/** Henyey-Greenstein, over what light scattered evenly would give. */
const lobe = (cosine: Scalar, g: number): Scalar => {
  const spread = cosine.mul(-2 * g).add(1 + g * g)
  return float(1 - g * g).div(spread.mul(sqrt(spread)))
}

/** Silver round the sun and a soft return with it behind, `flat` when light has turned often. */
const phase = (cosine: Scalar, flat: number): Scalar =>
  mix(lobe(cosine, -0.25 * flat), lobe(cosine, 0.72 * flat), 0.3)

/** Distances at which a ray enters and leaves the layer. It misses it where `leave <= enter`. */
export function layerSpan(eyeY: Scalar, climb: Scalar): { enter: Scalar; leave: Scalar } {
  const slope = select(climb.abs().lessThan(1e-4), 1e-4, climb)
  const a = cloudField.base.sub(eyeY).div(slope)
  const b = cloudField.top.sub(eyeY).div(slope)
  return { enter: min(a, b).max(0), leave: max(a, b) }
}

/**
 * The clouds along a ray that ends after `reach` metres: their colour, and how much of what is
 * behind them they hide. `jitter`, 0 to 1, moves the steps so that their edges do not line up.
 */
export function marchClouds(ray: {
  eye: RGB
  direction: RGB
  reach: Scalar
  jitter: Scalar
  /** What everything fades to in this direction. */
  haze: RGB
  /** Earliest distance along the ray where clouds may stand (e.g. outside a room). */
  minEnter?: Scalar
}): Node<'vec4'> {
  const { eye, direction, reach, jitter, haze, minEnter } = ray
  const out = vec4(0).toVar()
  const size = cloudScale().toVar()
  const span = layerSpan(eye.y, direction.y)
  const enter = (minEnter ? max(span.enter, minEnter) : span.enter).toVar()
  const length = min(min(span.leave, reach).sub(enter), size.mul(RANGE).add(enter)).toVar()
  If(length.greaterThan(0).and(enter.lessThan(size.mul(LIMIT))), () => {
    const glow = vec3(0).toVar()
    const clear = float(1).toVar()
    const depth = float(0).toVar()
    const cosine = dot(direction, light.toKey).toVar()
    const phases = vec3(phase(cosine, 1), phase(cosine, 0.5), phase(cosine, 0.25)).toVar()
    const extinction = float(EXTINCTION).div(size).toVar()
    const first = size.mul(FIRST).toVar()
    const shellAt = (travel: Scalar) => log2(travel.div(first).add(1)).mul(Math.LN2 / GROWTH)
    const start = shellAt(enter).floor().add(1).toVar()
    const end = enter.add(length).toVar()
    // Distances from here on count from `first` metres behind the eye, where they only multiply.
    const shell = exp(start.add(jitter.sub(0.5).mul(GRAIN)).mul(GROWTH))
      .mul(first)
      .toVar()
    const pointAt = (travel: Scalar) => cloudPoint(eye.add(direction.mul(travel)))
    const bodyAt = (travel: Scalar, step: Scalar) => {
      const point = pointAt(travel)
      const body = cloudBody(point).toVar()
      If(body.greaterThan(-FINE), () => {
        body.addAssign(cloudDetail(point, step.div(size)))
      })
      return body
    }
    const done = enter.toVar()
    const from = bodyAt(done, shell.mul(GROWTH)).toVar()

    Loop(int(shellAt(end).sub(start).floor().add(2).clamp(1, MOST)), () => {
      const next = shell.sub(first).max(done).toVar()
      const step = next.sub(done).max(1e-3).toVar()
      const to = bodyAt(next, shell.mul(GROWTH)).toVar()
      shell.mulAssign(Math.exp(GROWTH))
      // A surface in the clouds has in front of it exactly what the open sky beside it has up to
      // there: the last step is read whole, and only then cut.
      const kept = end.sub(done).div(step).clamp(0, 1).toVar()
      to.assign(mix(from, to, kept))
      step.mulAssign(kept)
      const dense = meanDensity(from, to).toVar()
      If(dense.greaterThan(0.002), () => {
        // Light the middle of what the step has of the cloud.
        const edge = from
          .negate()
          .div(select(to.sub(from).abs().lessThan(1e-4), 1e-4, to.sub(from)))
        const begins = select(from.lessThan(0), edge.clamp(0, 1), 0)
        const ends = select(to.lessThan(0), edge.clamp(0, 1), 1)
        const middle = mix(begins, ends, 0.4).toVar()
        const body = mix(from, to, middle).max(0).toVar()
        const travel = done.add(step.mul(middle)).toVar()
        const at = pointAt(travel)
        const height = cloudHeight(at.y).clamp(0, 1).toVar()
        const shade = cloudShade(at, light.toKey as unknown as RGB, extinction).toVar()
        // Light that has turned a few times goes deeper and loses its direction.
        const lit = dot(phases, exp(vec3(1, 0.32, 0.09).mul(shade.negate())).mul(vec3(1, 0.6, 0.3)))
        // The thin skin of a cloud has not scattered much yet: it is darker, away from the sun.
        const powder = exp(body.mul(-4).sub(0.5)).mul(cosine.mul(-0.35).add(0.65))
        const open = body.min(1).mul(-0.45).add(1)
        const colour = KEY.mul(lit)
          .mul(powder.oneMinus())
          .add(SKY.mul(height.mul(0.65).add(0.35)).mul(open))
          .add(UNDER.mul(height.oneMinus().mul(height.oneMinus())))
          .toVar()
        If(cloudFlash.lightningIntensity.greaterThan(0), () => {
          colour.addAssign(flashScatter(eye.add(direction.mul(travel)), body, size))
        })
        const hidden = exp(dense.mul(extinction).mul(step).negate()).oneMinus().mul(clear).toVar()
        glow.addAssign(colour.mul(hidden))
        depth.addAssign(travel.mul(hidden))
        clear.subAssign(hidden)
      })
      If(clear.lessThan(0.03), () => {
        Break()
      })
      done.assign(next)
      from.assign(to)
    })

    const cover = clear.oneMinus().toVar()
    If(cover.greaterThan(1e-4), () => {
      const away = depth.div(cover).div(size).toVar()
      const far = away.div(HAZE)
      const pale = exp(far.mul(far).negate()).oneMinus()
      const colour = mix(glow.div(cover), haze, pale)
      const gone = smoothstep(LIMIT * 0.6, LIMIT, away).oneMinus()
      out.assign(vec4(colour, cover.div(0.97).min(1).mul(gone)))
    })
  })
  return out
}

/**
 * Noise per pixel for `jitter`, the same every frame. Open sky never goes through the temporal
 * resolve, where moving noise would boil. Each pixel is set against its neighbours, so the noise has
 * no coarse grain, and unlike interleaved gradient noise it draws no diagonals.
 */
export function stillNoise(pixel: Node<'vec2'>): Scalar {
  const hash = (x: number, y: number) => {
    const a = fract(pixel.add(vec2(x, y)).xyx.mul(0.1031)).toVar()
    const b = a.add(dot(a, a.yzx.add(33.33)))
    return fract(b.x.add(b.y).mul(b.z))
  }
  const around = hash(1, 0).add(hash(-1, 0)).add(hash(0, 1)).add(hash(0, -1))
  return hash(0, 0).sub(around.mul(0.25)).mul(0.6).add(0.5).clamp(0, 1)
}

/**
 * `rgb`, a finished picture of the scene and its sky, with the clouds in it. Exactly `rgb`, the
 * same node, unless `enabled`.
 */
export function volumetricClouds(
  rgb: RGB,
  options: {
    /** Build the clouds in at all: only on Ultra, and only for a perspective camera. */
    enabled: boolean
    /** Depth buffer of the scene at this pixel. */
    depth: Scalar
    /** Share of the pixel the scene covers: a pane has no depth, and lets the clouds through. */
    coverage: Scalar
    /** The matrices the backdrop is drawn with. */
    projectionInverse: Node<'mat4'>
    cameraWorld: Node<'mat4'>
    /** What the ground and the sky fade to in a direction. */
    horizon: (direction: RGB) => RGB
    /** 0 where no sky can be seen: a closed room, or under the ground. */
    outdoors: Scalar
    /** 1 when the camera stands outdoors, 0 inside an enclosed room (defaults to 1). */
    cameraOutside?: Scalar
    /** What the sky is multiplied by where the camera stands. */
    gain?: RGB | Scalar
    /** The grade `rgb` went through. */
    grade?: (rgb: RGB) => RGB
  },
): RGB {
  cloudField.drawn.value = options.enabled ? 1 : 0
  if (!options.enabled) return rgb
  const {
    coverage,
    projectionInverse,
    cameraWorld,
    horizon,
    outdoors,
    cameraOutside,
    gain,
    grade,
  } = options
  return Fn(() => {
    const out = rgb.toVar()
    If(outdoors.mul(cloudField.cover).greaterThan(0.02), () => {
      const z = options.depth.toVar()
      const open = isBackgroundDepth(z).toVar()
      const view = getViewPosition(screenUV, z, projectionInverse)
      const reach = select(open, 1e7, view.length()).toVar()
      const eye = cameraWorld.mul(vec4(0, 0, 0, 1)).xyz.toVar()
      const direction = backdropDirection(projectionInverse, cameraWorld).toVar()
      // Clouds never drift inside an enclosed room, even in a high-rise suite at cloud altitude:
      // keep solid interior surfaces clear and start outdoor clouds past the window plane.
      const outside = cameraOutside ?? float(1)
      const minEnter = outside.oneMinus().mul(45)
      const indoorSurface = select(open, float(1), smoothstep(80, 120, reach))
      const surfaceShare = mix(indoorSurface, float(1), outside).toVar()
      const span = layerSpan(eye.y, direction.y)
      const enter = max(span.enter, minEnter).toVar()
      If(
        surfaceShare
          .greaterThan(0.001)
          .and(span.leave.greaterThan(enter))
          .and(reach.greaterThan(enter)),
        () => {
          // Straight up or down has no heading of its own.
          const haze = horizon(direction.add(vec3(1e-5, 0, 0)))
          const jitter = stillNoise(screenCoordinate.xy.floor())
          const cloud = marchClouds({ eye, direction, reach, jitter, haze, minEnter }).toVar()
          const lit = gain ? cloud.rgb.mul(gain) : cloud.rgb
          const share = cloud.a.mul(select(open, coverage.oneMinus(), surfaceShare))
          out.assign(mix(out, grade ? grade(lit) : lit, share))
        },
      )
    })
    return out
  })() as RGB
}

const MOON = new Color('#9fb4ff')
const CITY = new Color(1, 0.6, 0.3)
const SLATE = new Color(0.5, 0.56, 0.64)

/**
 * Lights the clouds with the sky's own palette, whose units they share: a white cloud in full sun is
 * about 1. `through` is what the weather's deck lets through, as the palette already has it: the less
 * that is, the more its clouds turn to slate against the horizon.
 */
export function lightClouds(input: {
  sun: Pick<SolarLight, 'direction' | 'elevation' | 'night'>
  sunColor: Color
  top: Color
  horizon: Color
  glow: Color
  cover: number
  through?: number
}) {
  const { sun, sunColor, top, horizon, glow, cover, through = 1 } = input
  const { elevation, night } = sun
  const up = MathUtils.smoothstep(elevation, -1, 1)
  const dusk = (1 - up) * (1 - night)
  const low = (1 - MathUtils.smoothstep(elevation, 3, 15)) * (1 - night)
  const moon = MathUtils.smoothstep(-elevation, 7, 11)
  cloudField.cover.value = cover

  const toKey = light.toKey.value as Vector3
  // Under the horizon the sun still lights the clouds, from below. Then the moon takes over.
  if (moon > 0)
    toKey.set(-sun.direction.x, Math.max(0.5, Math.abs(sun.direction.y)), -sun.direction.z)
  else toKey.copy(sun.direction)
  toKey.normalize()

  const key = light.key.value as Color
  key.copy(sunColor).multiplyScalar(0.68 * up)
  key.add(scratch.copy(glow).multiplyScalar(0.42 * dusk))
  key.add(scratch.copy(MOON).multiplyScalar(0.036 * moon))

  const sky = light.sky.value as Color
  sky.copy(horizon).lerp(top, 0.5).multiplyScalar(0.52)

  const under = light.under.value as Color
  under.copy(horizon).multiplyScalar(0.2)
  under.add(scratch.copy(glow).multiplyScalar(0.3 * low))
  under.add(scratch.copy(CITY).multiplyScalar(0.012 * night))

  const rain = MathUtils.clamp((1 - through) / 0.7, 0, 1)
  for (const colour of [key, sky, under]) colour.lerp(scratch.copy(colour).multiply(SLATE), rain)
}
const scratch = new Color()

/** Metres a second, as wind at cloud height goes. */
const WIND = new Vector3(6, 0, 2.5)

/** Moves the clouds on by `seconds`, over a scene `height` metres tall. */
export function driftClouds(seconds: number, height: number) {
  const { base, top } = cloudDeckFor(height)
  cloudField.base.value = base
  cloudField.top.value = top
  ;(cloudField.drift.value as Vector3).addScaledVector(WIND, seconds)
}
