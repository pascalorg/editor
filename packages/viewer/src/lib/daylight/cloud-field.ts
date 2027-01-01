import { MathUtils, Vector3 } from 'three'
import { abs, cos, dot, If, select, sin, smoothstep, uniform, vec3 } from 'three/tsl'
import type { Node } from 'three/webgpu'

/**
 * The cloud layer as a density in world space: where it lies, how much of it there is, and its
 * shape. Everything is computed, nothing is sampled.
 */

type Scalar = Node<'float'>
type RGB = Node<'vec3'>

export const cloudField = {
  /** Heights in metres between which clouds stand. */
  base: uniform(220),
  top: uniform(420),
  /** Share of the sky they cover, 0 to 1. */
  cover: uniform(0),
  /** Metres the wind has carried them. */
  drift: uniform(new Vector3()),
  /** 1 while they are drawn: the sky then leaves out the clouds painted on it. */
  drawn: uniform(0),
}

/** Metres of cloud layer the shapes below are drawn for. A thicker layer has larger clouds. */
const THICKNESS = 200
export const cloudScale = (): Scalar => cloudField.top.sub(cloudField.base).div(THICKNESS)

/**
 * Where the layer lies over a scene `height` metres tall. A house keeps it far overhead, above any
 * orbit of the camera. A tower has it round its upper half and stands out of it, so that a camera
 * rising past its top comes out above a sea of clouds.
 */
export function cloudDeckFor(height: number): { base: number; top: number } {
  const tall = MathUtils.smoothstep(height, 90, 200)
  const base = MathUtils.lerp(640, 0.78 * height, tall)
  const thickness = MathUtils.lerp(280, MathUtils.clamp(0.5 * height, 120, 260), tall)
  return { base, top: base + thickness }
}

// The rows of a rotation by golden-ratio angles: no direction in the world is one of the waves' own.
const TURNED = [
  [-0.571464913, -0.278044873, 0.772087367],
  [0.814921382, -0.303026659, 0.494042493],
  [0.096597072, 0.911518454, 0.399753815],
] as const
const GOLDEN = 1.618033988

/**
 * Smooth 3D noise from six sines, about 0 with a deviation near 0.5. It has no lattice, so no
 * hashes to look up eight at a time and nothing square to hide: the waves' lengths are in golden
 * ratio and never line up again.
 */
export function waveNoise(p: RGB): Scalar {
  const [x, y, z] = TURNED.map((row) => dot(p, vec3(...row))) as [Scalar, Scalar, Scalar]
  const turned = vec3(x, y, z).toVar()
  return dot(cos(turned), sin(turned.yzx.mul(GOLDEN))).mul(0.6)
}

/** Folded noise: round lumps with sharp creases between them, as a cumulus has. About 0. */
const billow = (p: RGB): Scalar => abs(waveNoise(p)).sub(0.42)

/** How high a point stands in the layer: 0 at the base, 1 at the top. */
export const cloudHeight = (y: Scalar): Scalar =>
  y.sub(cloudField.base).div(cloudField.top.sub(cloudField.base))

/** Flat undersides, and tops that narrow as they rise. */
function profile(height: Scalar): Scalar {
  const h = height.clamp(0, 1)
  return h
    .mul(h)
    .mul(1.15)
    .add(smoothstep(0, 0.14, h).oneMinus().mul(0.9))
    .add(smoothstep(0.75, 1, h).mul(1.2))
}

/** Where the shapes are read for a point of the world, and its height. */
export type CloudPoint = { p: RGB; y: Scalar }

export const cloudPoint = (at: RGB): CloudPoint => ({
  p: at.add(cloudField.drift).div(cloudScale()).toVar(),
  y: at.y,
})

/** The most the lumps can add, small ones included, and so where there is no need to look. */
const LUMPS = 0.9

/** The large shapes: positive inside a cloud, and growing towards its middle. */
export function cloudBody({ p, y }: CloudPoint): Scalar {
  const filled = cloudField.cover.mul(2.05).sub(1.02)
  const body = waveNoise(p.mul(0.0062))
    .mul(0.62)
    .add(filled)
    .sub(profile(cloudHeight(y)))
    .toVar()
  If(body.greaterThan(-LUMPS), () => {
    body.addAssign(billow(p.mul(vec3(0.019, 0.024, 0.019))).mul(0.75))
  })
  return body
}

/** The most the small lumps can add to a body. Below its negative there is no cloud at all. */
export const FINE = 0.3

/**
 * What the small lumps add to a body. Lumps shorter than a `step` of the march, in metres of a
 * standard layer, would be met at random and draw combs: they flatten out instead.
 */
export function cloudDetail({ p }: CloudPoint, step: Scalar): Scalar {
  const fine = smoothstep(35, 95, step).oneMinus().mul(0.34)
  const finest = smoothstep(12, 45, step).oneMinus().mul(0.16)
  return billow(p.mul(0.058))
    .mul(fine)
    .add(billow(p.mul(0.151)).mul(finest))
}

/** How far into a body density is still rising. Clouds are soft for some ten metres. */
const SOFT = 0.22

/**
 * The mean density of a stretch whose body goes evenly from `from` to `to`, exactly. A cloud's edge
 * then shows where it is and not at the nearest step, so few steps draw it without bands or grain.
 */
export function meanDensity(from: Scalar, to: Scalar): Scalar {
  const total = (body: Scalar) => {
    const soft = body.clamp(0, SOFT)
    return soft
      .mul(soft)
      .div(2 * SOFT)
      .add(body.sub(SOFT).max(0))
  }
  const change = to.sub(from)
  const even = from
    .add(to)
    .div(2 * SOFT)
    .clamp(0, 1)
  const safe = select(change.abs().lessThan(1e-3), 1, change)
  return select(change.abs().lessThan(1e-3), even, total(to).sub(total(from)).div(safe))
}

/** What stands between a point in a cloud and the light from `toLight`, as an optical depth. */
export function cloudShade(at: CloudPoint, toLight: RGB, extinction: Scalar): Scalar {
  const size = cloudScale()
  // A lump close to the light's way takes some of it too. That is what rounds the lumps.
  const dense = (metres: number) => {
    const p = at.p.add(toLight.mul(metres)).toVar()
    const y = at.y.add(toLight.y.mul(size.mul(metres)))
    return cloudBody({ p, y }).add(0.32).mul(1.25).clamp(0, 1)
  }
  return dense(34).mul(51).add(dense(109).mul(58)).mul(size).mul(extinction)
}
