import {
  abs,
  cameraPosition,
  dot,
  exp,
  Fn,
  float,
  getViewPosition,
  If,
  isBackgroundDepth,
  length,
  min,
  mix,
  positionWorld,
  pow,
  screenUV,
  select,
  smoothstep,
  uniform,
  vec3,
  vec4,
} from 'three/tsl'
import type { Camera, Node } from 'three/webgpu'

type Scalar = Node<'float'> | number
type RGB = Node<'vec3'>

export const DEFAULT_HEIGHT_FOG = {
  density: 0.00155,
  baseHeight: 0,
  scaleHeight: 115,
  startDistance: 45,
} as const

function scalar(value: Scalar) {
  return typeof value === 'number' ? float(value) : value
}

export type HeightFog = {
  /** Extinction at baseHeight, in inverse metres. */
  density?: Scalar
  baseHeight?: Scalar
  scaleHeight?: Scalar
  startDistance?: Scalar
}

export type AerialPerspectiveOptions = HeightFog & {
  world?: RGB
  eye?: RGB
  /** Unit world direction from the surface towards the sun. */
  sunDirection?: RGB
  horizonColor?: RGB
  sunColor?: RGB
  mieStrength?: Scalar
}

/** Optical depth of the active part of a straight segment, in world metres. */
export function heightFogOpticalDepth(
  camY: Node<'float'>,
  worldY: Node<'float'>,
  distance: Node<'float'>,
  {
    density = DEFAULT_HEIGHT_FOG.density,
    baseHeight = DEFAULT_HEIGHT_FOG.baseHeight,
    scaleHeight = DEFAULT_HEIGHT_FOG.scaleHeight,
    startDistance = DEFAULT_HEIGHT_FOG.startDistance,
  }: HeightFog = {},
) {
  return Fn(() => {
    const active = distance.sub(scalar(startDistance).max(0)).max(0)
    // Clip the ray first. Shortening it without moving the integration
    // endpoint would incorrectly retain the densest layer on ascending rays.
    const delta = worldY.sub(camY).mul(active.div(distance.max(1e-8)))
    const startY = worldY.sub(delta)
    const height = scalar(scaleHeight).max(0.001)
    const low = min(startY, worldY)
    const densityAtLow = exp(scalar(baseHeight).sub(low).div(height).min(80))
    const a = abs(delta).div(height)
    // Integrate from the lower endpoint in either direction. Near horizontal,
    // use the Taylor limit of -expm1(-a)/a to avoid f32 cancellation.
    const approx = a
      .mul(-1 / 24)
      .add(1 / 6)
      .mul(a)
      .sub(0.5)
      .mul(a)
      .add(1)
    const mean = select(a.lessThan(0.025), approx, exp(a.negate()).oneMinus().div(a.max(1e-8)))
    return active.mul(scalar(density).max(0)).mul(densityAtLow).mul(mean)
  })()
}

/** Apply once to scene-linear radiance, before exposure and tone mapping. */
export function aerialPerspective(color: RGB, options: AerialPerspectiveOptions = {}) {
  const {
    world = positionWorld,
    eye = cameraPosition,
    sunDirection = vec3(0, 0.6, 0.8),
    sunColor = vec3(1, 0.84, 0.65),
    horizonColor = vec3(0.56, 0.73, 0.92),
    mieStrength = 0.18,
  } = options
  return Fn(() => {
    const ray = world.sub(eye)
    const distance = length(ray)
    const direction = ray.div(distance.max(1e-8))
    const depth = heightFogOpticalDepth(eye.y, world.y, distance, options)
    const mu = dot(direction, sunDirection).clamp(-1, 1)
    const rayleigh = mu.mul(mu).add(1).mul(0.5)
    const horizon = abs(direction.y).oneMinus().clamp(0, 1)
    const sky = horizonColor.mul(rayleigh.mul(0.24).add(0.76)).mul(horizon.mul(0.32).add(0.68))
    // Henyey-Greenstein phase function with g=0.76, normalized at the sun.
    const g = 0.76
    const forward = pow(float((1 - g) ** 2).div(float(1 + g * g).sub(mu.mul(2 * g))), 1.5)
    const scatter = sky.add(sunColor.mul(forward).mul(mieStrength))
    return mix(color, scatter, exp(depth.negate()).oneMinus())
  })()
}

/** The atmosphere's far-plane fade still has to meet the actual sky.
 * Use the scene camera's jittered matrices, never the fullscreen quad's. */
export function daylightAerialPerspective(
  rgb: RGB,
  depth: Node<'float'>,
  camera: Camera,
  outdoors: Node<'float'>,
  sunDirection: RGB,
  horizonRadiance: (dir: RGB) => RGB,
  fogEnd: Node<'float'>,
) {
  const inverse = uniform(camera.projectionMatrixInverse)
  const world = uniform(camera.matrixWorld)
  return Fn(() => {
    const color = rgb.toVar()
    const z = depth.toVar()
    If(outdoors.greaterThan(0).and(isBackgroundDepth(z).not()), () => {
      const view = getViewPosition(screenUV, z, inverse)
      const distance = length(view).toVar()
      If(distance.greaterThan(120), () => {
        const ray = world.mul(vec4(view, 0)).xyz
        const eye = world.mul(vec4(0, 0, 0, 1)).xyz
        const horizon = horizonRadiance(ray.div(distance))
        const aerial = aerialPerspective(color, {
          eye,
          world: eye.add(ray),
          sunDirection,
          horizonColor: horizon,
          sunColor: horizon,
          mieStrength: 0.08,
          density: 0.00072,
          scaleHeight: 130,
          startDistance: 120,
        })
        const end = fogEnd.max(121)
        const fade = smoothstep(end.mul(0.55).clamp(120, 900), end, distance)
        color.assign(mix(aerial, horizon, fade))
      })
    })
    return color
  })()
}
