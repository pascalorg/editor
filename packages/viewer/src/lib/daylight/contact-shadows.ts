import type { Camera, WebGLRenderer } from 'three'
import {
  Break,
  dot,
  Fn,
  float,
  getNormalFromDepth,
  getScreenPosition,
  getViewPosition,
  If,
  interleavedGradientNoise,
  isBackgroundDepth,
  ivec2,
  Loop,
  rtt,
  screenCoordinate,
  screenUV,
  smoothstep,
  textureLoad,
  textureSize,
  uniform,
  unpackRGBToNormal,
  vec2,
  vec4,
} from 'three/tsl'
import {
  type Node,
  RedFormat,
  type TextureNode,
  UnsignedByteType,
  type WebGPURenderer,
} from 'three/webgpu'
import { RECEIVER_ROUGHNESS_MAX } from './ultra-resolve'

/** The ray starts at this part of its length, to keep its first sample off the receiver. */
const RAY_START = 0.035
/** Four steps of a depth buffer near 1, where a standard projection puts all but the first metres. */
const DEPTH_STEPS = 4 / 2 ** 24

export type ContactShadowInputs = {
  renderer: WebGPURenderer | WebGLRenderer
  ultra: boolean
  high?: boolean
  camera: Camera
  /** Single-sample beauty depth and RGB-packed view normals, same projection and size. */
  depth: TextureNode
  normal: TextureNode
  /** Ultra's reflection target. Its alpha tells an opaque surface from glass that writes depth. */
  reflection?: TextureNode
  /** Unit vector from the receiver toward the sun. Update the uniform with the view. */
  lightDirectionView: Node<'vec3'>
  maxDistance?: number
  thickness?: number
  steps?: number
  intensity?: number
}

/** R8 direct-light visibility. Consume .r after beauty and dispose the returned RTT with the graph. */
export function createContactShadows({
  renderer,
  ultra,
  high = false,
  camera,
  depth,
  normal,
  reflection,
  lightDirectionView,
  maxDistance = 0.35,
  thickness = 0.04,
  steps = 6,
  intensity = 0.65,
}: ContactShadowInputs) {
  if (
    !(ultra || high) ||
    !('backend' in renderer) ||
    !('isWebGPUBackend' in renderer.backend && renderer.backend.isWebGPUBackend) ||
    renderer.logarithmicDepthBuffer ||
    intensity === 0 ||
    maxDistance === 0
  )
    return null
  if (
    !Number.isInteger(steps) ||
    steps < 1 ||
    steps > 16 ||
    !Number.isFinite(maxDistance) ||
    maxDistance < 0 ||
    !Number.isFinite(thickness) ||
    thickness <= 0 ||
    !(intensity > 0 && intensity <= 1)
  )
    throw new RangeError('Invalid contact shadow settings')

  const projection = uniform(camera.projectionMatrix)
  const inverse = uniform(camera.projectionMatrixInverse)

  /**
   * The depth of the nearest texel is not the depth of the surface at the tap. Along a slanted
   * floor the two differ by up to half a texel of its slope, centimetres at a grazing view, and the
   * floor would shadow itself wherever the noise shortens the ray. So a texel only blocks when it
   * rises above the receiver's own plane, by more than the ray does at its lowest sample.
   * The plane comes from depth: a normal map leans the shaded normal by more than that.
   */
  const opaqueAbove = (uv: Node<'vec2'>, z: Node<'float'>, origin: Node<'vec3'>) => {
    const face = getNormalFromDepth(uv, depth, inverse).toVar()
    const precision = getViewPosition(uv, z.sub(DEPTH_STEPS), inverse).z.sub(origin.z).abs()
    const clearance = dot(face, lightDirectionView)
      .mul(maxDistance * RAY_START)
      .max(precision)
      .toVar()
    return (texel: Node<'ivec2'>, d: Node<'float'>) => {
      const size = vec2(textureSize(depth) as unknown as Node<'uvec2'>)
      const point = getViewPosition(vec2(texel).add(0.5).div(size), d, inverse)
      const above = dot(point.sub(origin), face).greaterThan(clearance)
      return reflection
        ? above.and(textureLoad(reflection, texel).a.lessThanEqual(RECEIVER_ROUGHNESS_MAX))
        : above
    }
  }

  const visibility = Fn(() => {
    const size = vec2(textureSize(depth) as unknown as Node<'uvec2'>).toVar()
    const pixel = ivec2(screenUV.mul(size)).toVar()
    const z = textureLoad(depth, pixel).r.toVar()
    const result = float(1).toVar()
    const n = unpackRGBToNormal(textureLoad(normal, pixel).rgb)
    If(isBackgroundDepth(z).not().and(dot(n, lightDirectionView).greaterThan(0)), () => {
      const uv = vec2(pixel).add(0.5).div(size)
      const origin = getViewPosition(uv, z, inverse).toVar()
      const jitter = interleavedGradientNoise(screenCoordinate).toVar()
      const blocks = ultra ? opaqueAbove(uv, z, origin) : null
      Loop(steps, ({ i }) => {
        // Keep the last sample inside the requested radius.
        const sample = float(i).add(jitter).div(steps)
        const t = sample
          .mul(sample)
          .mul(1 - RAY_START)
          .add(RAY_START)
          .toVar()
        const point = origin.add(lightDirectionView.mul(t.mul(maxDistance))).toVar()
        If(point.z.greaterThanEqual(0), () => {
          Break()
        })
        const tap = getScreenPosition(point, projection).toVar()
        const edge = tap.sub(0.5).abs()
        If(edge.x.max(edge.y).greaterThanEqual(0.5), () => {
          Break()
        })
        const texel = ivec2(tap.mul(size))
        const d = textureLoad(depth, texel).r.toVar()
        const gap = getViewPosition(tap, d, inverse).z.sub(point.z).toVar()
        // Positive gap means a blocker between the eye and the light ray. A large
        // gap is an unrelated foreground silhouette, not a local occluder.
        const inside = isBackgroundDepth(d)
          .not()
          .and(gap.greaterThan(thickness * 0.05))
          .and(gap.lessThan(thickness))
        If(blocks ? inside.and(blocks(texel, d)) : inside, () => {
          const fade = smoothstep(float(0.55), float(1), t).oneMinus()
          result.assign(fade.mul(intensity).oneMinus())
          Break()
        })
      })
    })
    return vec4(result, 0, 0, 1)
  })()
  const pass = rtt(visibility, null, null, {
    depthBuffer: false,
    format: RedFormat,
    type: UnsignedByteType,
  })
  pass.name = 'Daylight_ContactShadows'
  return pass
}
