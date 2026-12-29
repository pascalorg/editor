import { type Camera, MathUtils, Vector3, Vector4 } from 'three'
import {
  exp,
  Fn,
  float,
  If,
  isBackgroundDepth,
  ivec2,
  mix,
  screenSize,
  screenUV,
  smoothstep,
  textureLoad,
  textureSize,
  uniform,
  vec2,
  vec3,
  vertexStage,
} from 'three/tsl'
import type { Node, TextureNode } from 'three/webgpu'
import type { DaylightAtmosphereSource } from './look'

/**
 * What a camera lens adds when it looks at the sun: a warm veil, the star of a six-blade aperture
 * and, on a low sun, a thin streak and a faint iris ring. It is computed from the direction of the
 * sun alone, so every scene and every hour has its own.
 */

type Scalar = Node<'float'>
type RGB = Node<'vec3'>

/** Read live: the atmosphere moves these in place. */
export type GlareSun = Pick<
  DaylightAtmosphereSource,
  'sunDirection' | 'sunColor' | 'sunIntensity' | 'elevation'
>

/** `sunIntensity` of a clear high sun. */
const FULL_SUN = 3.4

/**
 * The sun on screen: top-left UV, strength, and how low it stands (1 at the horizon). The strength
 * is 0 when no disc is there to flare: out of the frame, behind it, under the horizon, or behind
 * a closed sky. An orthographic view has no point at infinity, so it has none either.
 */
export function projectGlare(camera: Camera, sun: GlareSun, cover: number, out: Vector4) {
  const { sunDirection: dir, elevation, sunIntensity } = sun
  out
    .set(dir.x, dir.y, dir.z, 0)
    .applyMatrix4(camera.matrixWorldInverse)
    .applyMatrix4(camera.projectionMatrix)
  // Under a degree the atmosphere's key light is the moon.
  if (elevation <= 1 || sunIntensity <= 0 || out.w <= 1e-3) return out.set(0, 0, 0, 0)
  const x = out.x / out.w
  const y = out.y / out.w
  const strength =
    MathUtils.smoothstep(elevation, 1, 2.5) *
    (1 - MathUtils.smoothstep(cover, 0.35, 0.9)) *
    (1 - MathUtils.smoothstep(Math.max(Math.abs(x), Math.abs(y)), 0.88, 1)) *
    Math.min(1, sunIntensity / FULL_SUN)
  return out.set(0.5 + x / 2, 0.5 - y / 2, strength, 1 - MathUtils.smoothstep(elevation, 5, 24))
}

/** Its rays over a disc a little wider than the sun's, in heights of the screen. */
const DISC = 0.009
const RAYS = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => {
  const reach = i === 8 ? 0 : i % 2 ? DISC : DISC / 2
  const angle = (i * Math.PI) / 4
  return [Math.cos(angle) * reach, Math.sin(angle) * reach] as const
})

/** Share of the sun's disc that no surface hides, 0 to 1, from the depth where it stands. */
export function sunVisibility(depth: TextureNode, sun: Node<'vec4'>): Scalar {
  return Fn(() => {
    const open = float(0).toVar()
    If(sun.z.greaterThan(0), () => {
      const size = vec2(textureSize(depth) as unknown as Node<'uvec2'>).toVar()
      for (const [x, y] of RAYS) {
        const at = sun.xy.mul(size).add(vec2(x, y).mul(size.y))
        const texel = ivec2(at.clamp(vec2(0), size.sub(1)))
        const clear = isBackgroundDepth(textureLoad(depth, texel).r)
        open.addAssign(clear.select(1 / RAYS.length, 0))
      }
    })
    return open
  })() as unknown as Scalar
}

/** The star's three axes, one across each pair of blades, off the level so none lies on a horizon. */
const AXES = [0, 1, 2].map((i) => {
  const angle = MathUtils.degToRad(i * 60 + 17)
  return [Math.cos(angle), Math.sin(angle)] as const
})

/**
 * Light the lens spreads at `offset` from the sun (in heights of the screen), for a display white
 * of 1. `low` is 1 for a sun on the horizon.
 */
export function glareRadiance(offset: Node<'vec2'>, low: Scalar, tint: RGB): RGB {
  const reach = offset.length().toVar()
  const veil = float(0.3)
    .div(reach.div(0.045).pow2().add(1))
    .add(exp(reach.mul(-4.2)).mul(0.1))
  const star = float(0).toVar()
  for (const [x, y] of AXES) {
    const along = offset.x.mul(x).add(offset.y.mul(y)).abs()
    const across = offset.y.mul(x).sub(offset.x.mul(y))
    // Diffraction: each spike starts as wide as the disc and closes to a hair.
    const width = float(0.0045).div(along.mul(22).add(1)).add(0.0007)
    star.addAssign(exp(across.div(width).pow2().negate()).mul(exp(along.mul(-17))))
  }
  const warm = mix(tint, vec3(1), exp(reach.mul(-30)).mul(0.6))
  const light = warm.mul(veil.add(star.mul(0.42)))

  const side = offset.x.abs()
  const streak = exp(offset.y.abs().div(-0.0035))
    .mul(exp(side.mul(-3.2)))
    .mul(0.085)
  const streaked = mix(tint, vec3(0.42, 0.86, 1), smoothstep(0.04, 0.6, side)).mul(streak)
  // Glass bends blue the most, so the ring closes on it.
  const ring = reach
    .sub(vec3(0.352, 0.34, 0.328))
    .div(0.013)
    .pow2()
    .negate()
    .exp()
    .mul(0.013)
  return light.add(streaked.add(ring).mul(low)) as RGB
}

/** The picture with the glare over it, and the picture's own values where there is no sun to see. */
export function addGlare({
  color,
  sun,
  tint,
  visibility,
  exposureInverse,
}: {
  color: RGB
  sun: Node<'vec4'>
  tint: RGB
  visibility: Scalar
  exposureInverse: Scalar
}): RGB {
  return Fn(() => {
    // Outside the branch, or the graph behind the picture would be emitted again inside it.
    const out = vec3(color).toVar()
    const strength = sun.z.mul(visibility).toVar()
    If(strength.greaterThan(0), () => {
      const aspect = vec2(screenSize.x.div(screenSize.y), 1)
      const glare = glareRadiance(screenUV.sub(sun.xy).mul(aspect), sun.w, tint)
      out.addAssign(glare.mul(strength).mul(exposureInverse))
    })
    return out
  })() as unknown as RGB
}

/**
 * Adds the glare to the linear scene colour, before temporal anti-aliasing and tone mapping. It
 * loads the scene's depth and samples nothing. With `enabled` false it is `color`, the same node.
 */
export function solarGlareNode({
  color,
  depth,
  camera,
  sun,
  weatherCover,
  exposureInverse,
  enabled,
}: {
  color: RGB
  depth: TextureNode
  camera: Camera
  sun: GlareSun
  /** Cloud cover now, 0 to 1. */
  weatherCover: () => number
  exposureInverse: Scalar
  /** Ultra's daylight presentation only. */
  enabled: boolean
}): RGB {
  if (!enabled) return color
  const place = uniform(new Vector4()).onRenderUpdate((_, self) => {
    projectGlare(camera, sun, weatherCover(), self.value)
  })
  // The hue alone: the strength carries how bright the sun is.
  const tint = uniform(new Vector3()).onRenderUpdate((_, self) => {
    const { r, g, b } = sun.sunColor
    self.value.set(r, g, b).divideScalar(Math.max(r, g, b, 1e-4))
  })
  // One answer for the whole screen: asked at the corners of the quad, not at each of its pixels.
  const visibility = vertexStage(sunVisibility(depth, place)) as unknown as Scalar
  return addGlare({ color, sun: place, tint, visibility, exposureInverse })
}
