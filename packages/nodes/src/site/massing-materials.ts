import {
  attribute,
  clamp,
  color,
  float,
  fract,
  mix,
  mx_fractal_noise_float,
  positionWorld,
  smoothstep,
  step,
  uv,
  vertexColor,
} from 'three/tsl'
import { MeshLambertNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'

/** Lambert in the Solid shading mode, standard in Rendered. */
type MassingMaterial = MeshLambertNodeMaterial | MeshStandardNodeMaterial

/**
 * Pure TSL WebGPU facade material with per-building vertex tinting and an analytical
 * procedural architectural window grid (floor bands, bay mullions, plinth/parapet suppression,
 * and masonry-vs-glazing roughness/metalness contrast).
 */
export function createSurroundingWallMaterial(solid = false): MassingMaterial {
  const mat = solid
    ? new MeshLambertNodeMaterial()
    : new MeshStandardNodeMaterial({ roughness: 0.88, metalness: 0.02 })
  mat.name = 'surrounding-massing-walls'

  const baseTint = vertexColor().rgb
  const facadeUv = uv()
  const meta = attribute('aWindowMeta', 'vec2')
  const floorHeight = meta.x.max(2.4)
  const windowRatio = clamp(meta.y, float(0), float(0.85))

  // Horizontal bay spacing (~3.2 m) and vertical storey bands with anti-aliased mullions
  const bay = facadeUv.x.div(3.2)
  const floor = facadeUv.y.div(floorHeight)
  const bayU = fract(bay)
  const floorV = fract(floor)
  const resolved = smoothstep(0.13, 0.49, bay.fwidth().max(floor.fwidth())).oneMinus()

  const halfOpenU = windowRatio.mul(0.42)
  const feather = float(0.035)
  const winU = smoothstep(
    float(0.5).sub(halfOpenU).sub(feather),
    float(0.5).sub(halfOpenU),
    bayU,
  ).mul(
    smoothstep(float(0.5).add(halfOpenU), float(0.5).add(halfOpenU).add(feather), bayU).oneMinus(),
  )
  const winV = smoothstep(float(0.24), float(0.28), floorV).mul(
    smoothstep(0.74, 0.78, floorV).oneMinus(),
  )

  // Suppress windows on ground plinth (< 1.2 m) and when windowRatio is ~0 (gable attics)
  const abovePlinth = step(float(1.2), facadeUv.y)
  const hasWindows = step(float(0.05), windowRatio)
  const windowMask = mix(windowRatio.mul(0.42), winU.mul(winV), resolved)
    .mul(abovePlinth)
    .mul(hasWindows)

  // Warm stone masonry with crisp floor-slab cornice ribs & recessed lintel band
  const wallNoise = mx_fractal_noise_float(positionWorld.mul(0.18), 2, 2.0, 0.5)
    .mul(0.05)
    .add(0.975)
  const slabRib = smoothstep(0.04, 0.16, floorV).oneMinus().mul(abovePlinth).mul(0.07).mul(resolved)
  const lintelShade = smoothstep(float(0.72), float(0.78), floorV)
    .mul(smoothstep(0.79, 0.86, floorV).oneMinus())
    .mul(abovePlinth)
    .mul(hasWindows)
    .mul(resolved)
    .mul(0.1)
  const wallColor = baseTint.mul(wallNoise).mul(float(1.0).add(slabRib).sub(lintelShade))

  // Sleek architectural glazing with gentle vertical sky-reflection gradient
  const paneGrad = mix(0.5, clamp(floorV.sub(0.26).div(0.5), float(0), float(1)), resolved)
  const glassVar = mx_fractal_noise_float(positionWorld.mul(0.28), 2, 2.0, 0.5).mul(0.06).add(0.94)
  const glassColor = mix(color('#2f4152'), color('#475e73'), paneGrad).mul(glassVar)

  // Subtle plinth grounding darkening near foundation
  const plinthFactor = smoothstep(0.0, 1.5, facadeUv.y)
  const groundedWall = mix(wallColor.mul(0.84), wallColor, plinthFactor)

  mat.colorNode = mix(groundedWall, glassColor, windowMask)
  if (mat instanceof MeshStandardNodeMaterial) {
    mat.roughnessNode = mix(float(0.88), float(0.16), windowMask)
    mat.metalnessNode = mix(float(0.02), float(0.18), windowMask)
  }
  return mat
}

/**
 * Pure TSL WebGPU roof material with per-building vertex tinting and subtle world-space weathering.
 */
export function createSurroundingRoofMaterial(solid = false): MassingMaterial {
  const mat = solid
    ? new MeshLambertNodeMaterial()
    : new MeshStandardNodeMaterial({ roughness: 0.86, metalness: 0.04 })
  mat.name = 'surrounding-massing-roofs'

  const baseTint = vertexColor().rgb
  const grain = mx_fractal_noise_float(positionWorld.mul(0.28), 2, 2.05, 0.5).mul(0.09).add(0.95)
  mat.colorNode = baseTint.mul(grain)
  return mat
}
