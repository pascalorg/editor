import {
  type Camera,
  DepthTexture,
  type DirectionalLight,
  type LightShadow,
  MathUtils,
  Matrix4,
  type Object3D,
  type OrthographicCamera,
  Vector3,
  Vector4,
} from 'three'
import {
  Fn,
  float,
  getViewPosition,
  If,
  interleavedGradientNoise,
  isBackgroundDepth,
  ivec2,
  mix,
  screenCoordinate,
  screenUV,
  select,
  smoothstep,
  texture,
  textureLoad,
  textureSize,
  uniform,
  vec2,
  vec3,
} from 'three/tsl'
import type { Node, NodeBuilder, TextureNode } from 'three/webgpu'
import { cascadesOf } from '../shadow-cascades'
import type { DaylightAtmosphereSource } from './look'
import { ULTRA_CSM_WORLD_CASCADE } from './ultra-csm-fit'

type Sun = Pick<DaylightAtmosphereSource, 'sunDirection' | 'elevation' | 'sunIntensity'>

/** Top-left UV, visibility and tint blend. A direction has w=0, so camera translation
 * drops out and orthographic projections (no finite vanishing point) fade to zero. */
export function projectSun(camera: Camera, sun: Sun, out: Vector4) {
  const { sunDirection: dir, elevation } = sun
  // At night the atmosphere points its key at the moon, well above the horizon.
  if (elevation <= 2 || sun.sunIntensity <= 0) return out.set(0, 0, 0, 0)
  out
    .set(dir.x, dir.y, dir.z, 0)
    .applyMatrix4(camera.matrixWorldInverse)
    .applyMatrix4(camera.projectionMatrix)
  const facing = out.w
  if (facing <= 0.05) return out.set(0, 0, 0, 0)
  const x = out.x / facing
  const y = out.y / facing
  const edge = Math.max(Math.abs(x), Math.abs(y))
  const visibility =
    MathUtils.smoothstep(elevation, 2, 6) *
    MathUtils.smoothstep(facing, 0.05, 0.45) *
    (1 - MathUtils.smoothstep(edge, 0.88, 1.28)) *
    MathUtils.smoothstep(sun.sunIntensity, 0, 0.9)
  return out.set(0.5 + x * 0.5, 0.5 - y * 0.5, visibility, MathUtils.smoothstep(elevation, 6, 40))
}

const TAPS = 8

/** Single-scattering approximation in the existing HDR composite. Only clear depth
 * transmits light: even a bright emitter or a distant wall cannot act as the sky. */
export function daylightSunShafts(
  rgb: Node<'vec3'>,
  depth: TextureNode,
  camera: Camera,
  sun: Sun,
  exposureInverse: Node<'float'>,
) {
  // Read the scene lens (including crop and TRAA jitter) when the composite draws.
  const source = uniform(new Vector4()).onRenderUpdate((_, self) =>
    projectSun(camera, sun, self.value),
  )
  const inverse = uniform(camera.projectionMatrixInverse)
  return Fn(() => {
    // Materialize the input outside the branch. Otherwise TSL emits the full
    // SSR, aerial and bloom graph again inside the visibility test.
    const color = rgb.toVar()
    const z = depth.r
    If(source.z.greaterThan(0).and(isBackgroundDepth(z).not()), () => {
      const travel = getViewPosition(screenUV, z, inverse).z.negate()
      const delta = source.xy.sub(screenUV).toVar()
      const size = vec2(textureSize(depth) as unknown as Node<'uvec2'>).toVar()
      const jitter = interleavedGradientNoise(screenCoordinate).toVar()
      const transmission = float(0).toVar()
      for (let i = 0; i < TAPS; i++) {
        const uv = screenUV.add(delta.mul(jitter.add(i).mul(0.94 / TAPS)))
        const edge = uv.sub(0.5).abs()
        const pixel = ivec2(uv.mul(size).clamp(0, size.sub(1)))
        const open = isBackgroundDepth(textureLoad(depth, pixel).r)
        transmission.addAssign(open.and(edge.x.max(edge.y).lessThan(0.5)).select(1, 0))
      }
      // Limit scattering to exposed midtones. Keep black marble, near silhouettes,
      // white finishes and HDR highlights out of the veil.
      const exposed = color.div(exposureInverse)
      const luma = exposed.dot(vec3(0.2126, 0.7152, 0.0722))
      const peak = exposed.r.max(exposed.g).max(exposed.b)
      const envelope = smoothstep(0.012, 0.085, luma).mul(smoothstep(0.32, 0.9, peak).oneMinus())
      const radius = delta.mul(size).div(size.y)
      const phase = float(1).div(radius.dot(radius).mul(5).add(1))
      const tint = mix(vec3(1, 0.55, 0.21), vec3(1, 0.87, 0.64), source.w)
      color.addAssign(
        tint
          .mul(transmission)
          .mul(0.105 / TAPS)
          .mul(source.z)
          .mul(phase)
          .mul(smoothstep(1, 16, travel))
          .mul(envelope)
          .mul(exposureInverse),
      )
    })
    return color
  })()
}

type Scalar = Node<'float'>

/** Metres by which the shade starts early. three draws the far side of a wall: its face would leak. */
const SKIN = 0.1

/** `sunIntensity` under which the cascades that follow the eye are left undrawn (`ultra-csm.ts`). */
const DIM_KEY_INTENSITY = 0.2
/** Frames between two searches of a scene that has no sun with a shadow. */
const SEARCH_EVERY = 30

/** A shadow map as a volume reads it. `ready` is 0 while there is none, or one never drawn. */
export type SunMap = {
  map: TextureNode
  matrix: Node<'mat4'>
  ready: Scalar
  skin: Scalar
  /** Its share that one metre across the sunlight takes. */
  metre: Node<'vec3'>
}

function sunMap() {
  // A depth texture of its own: three binds two nodes that start on one texture as one.
  const none = new DepthTexture(1, 1)
  const map = texture(none)
  const matrix = uniform(new Matrix4())
  const ready = uniform(0)
  const skin = uniform(0)
  const metre = uniform(new Vector3())
  return {
    nodes: { map, matrix, ready, skin, metre } as unknown as SunMap,
    follow(shadow: LightShadow | undefined) {
      const depth = shadow?.map?.depthTexture
      map.value = depth ?? none
      ready.value = depth ? 1 : 0
      if (shadow) {
        const { near, far, left, right, top, bottom, zoom } = shadow.camera as OrthographicCamera
        matrix.value.copy(shadow.matrix)
        skin.value = SKIN / (far - near)
        metre.value.set(zoom / (right - left), zoom / (top - bottom), 0)
      }
      return Boolean(depth)
    },
    dispose: () => none.dispose(),
  }
}

/** The scene's sun, looked for again only once it has left the scene or lost its shadow. */
function sunFinder(scene: Object3D) {
  let sun: DirectionalLight | null = null
  let wait = 0
  const casts = (light: DirectionalLight) => light.castShadow && light.visible
  return () => {
    if (sun?.parent && casts(sun)) return sun
    sun = null
    if (wait-- > 0) return null
    wait = SEARCH_EVERY
    scene.traverseVisible((object) => {
      const light = object as DirectionalLight
      if (!light.isDirectionalLight || !casts(light)) return
      if (!sun || (cascadesOf(light.shadow) && !cascadesOf(sun.shadow))) sun = light
    })
    return sun
  }
}

/** 1 where the sun reaches a point given in the space of a shadow map, 0 in the shade. */
const litAt = Fn(([map, at, skin]: [TextureNode, Node<'vec3'>, Scalar], builder: NodeBuilder) => {
  const size = vec2(textureSize(map as never) as unknown as Node<'uvec2'>)
  const texel = ivec2(vec2(at.x, at.y.oneMinus()).mul(size))
  // Without the matrix three keeps to turn texture coordinates: these are texels.
  const caster = Object.assign(textureLoad(map, texel), { updateMatrix: false }).r
  const open = builder.renderer.reversedDepthBuffer
    ? at.z.sub(skin).greaterThanEqual(caster)
    : at.z.add(skin).lessThanEqual(caster)
  return select(open, float(1), float(0))
}) as unknown as (map: TextureNode, at: Node<'vec3'>, skin: Scalar) => Scalar

/** Whether a map has anything to say of a place. */
const holds = (at: Node<'vec3'>) => {
  const off = at.sub(0.5).abs()
  return off.x.max(off.y).max(off.z).lessThan(0.499)
}

/**
 * Tells of a place whether the sun reaches it, and whether its light comes there through an opening:
 * the shade then lies on two opposite sides, `across` metres away. Beside the shadow of a house it
 * lies on one, and in the open on none. Where the map does not know the place, does `otherwise`.
 */
export function sunAt(
  { map, ready, skin, metre }: SunMap,
  at: Node<'vec3'>,
  across: Scalar,
  { sun, beam }: { sun: Scalar; beam: Scalar },
  otherwise: () => void = () => {},
) {
  If(ready.greaterThan(0).and(holds(at)), () => {
    sun.assign(litAt(map, at, skin))
    If(sun.greaterThan(0), () => {
      const shade = (x: number, y: number) =>
        litAt(map, at.add(metre.mul(across).mul(vec3(x, y, 0))), skin).oneMinus()
      // Twice as far too: a wide opening is missed by the first look, a small house by the second.
      for (const far of [1, 2])
        beam.assign(
          beam.max(shade(far, 0).mul(shade(-far, 0))).max(shade(0, far).mul(shade(0, -far))),
        )
    })
  }).Else(otherwise)
}

/** The maps the sun already draws: the cascade around the eye, and the one fitted to the building. */
export function sunMaps(scene: Object3D) {
  const near = sunMap()
  const far = sunMap()
  const find = sunFinder(scene)
  return {
    near: near.nodes,
    far: far.nodes,
    /** Takes up this frame's maps. False while the sun has drawn none. */
    follow() {
      const key = find()
      const cascades = key && cascadesOf(key.shadow)?.lights
      near.follow(cascades && key.intensity > DIM_KEY_INTENSITY ? cascades[0]?.shadow : undefined)
      // Without cascades the sun has the one map, and it is the building's.
      return far.follow(cascades ? cascades[ULTRA_CSM_WORLD_CASCADE]?.shadow : key?.shadow)
    },
    dispose() {
      near.dispose()
      far.dispose()
    },
  }
}
