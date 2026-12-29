import { Color } from 'three'
import {
  color,
  Fn,
  float,
  mix,
  mx_fractal_noise_float,
  normalViewGeometry,
  normalWorldGeometry,
  positionView,
  positionWorld,
  sin,
  smoothstep,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'

/** Default coastal weathered stone base tone (sRGB hex; neutral granite-limestone). */
export const DEFAULT_CLIFF_BASE_HEX = '#7d7a74'
const CLIFF_MOSS = color('#576634')

function clampColorChannels(c: Color): Color {
  return c.setRGB(
    Math.min(1, Math.max(0, c.r)),
    Math.min(1, Math.max(0, c.g)),
    Math.min(1, Math.max(0, c.b)),
  )
}

function buildCliffPalette(rockColorHex: string) {
  const base = new Color(rockColorHex)
  const lum = 0.2126 * base.r + 0.7152 * base.g + 0.0722 * base.b
  const defaultBase = new Color(DEFAULT_CLIFF_BASE_HEX)
  const defaultLum = 0.2126 * defaultBase.r + 0.7152 * defaultBase.g + 0.0722 * defaultBase.b
  const lightScale = Math.min(1, Math.max(0.18, lum / Math.max(1e-4, defaultLum)))
  const dark = base.clone().multiplyScalar(0.62)
  const mid = base.clone()
  const light = clampColorChannels(base.clone().multiplyScalar(1.32)).lerp(
    new Color('#d5cfc3'),
    0.36 * lightScale,
  )
  const accent = clampColorChannels(base.clone().multiplyScalar(1.14)).lerp(
    new Color('#9c8d74'),
    0.3 * lightScale,
  )
  const crevice = base.clone().multiplyScalar(0.28)
  return {
    dark: color(`#${dark.getHexString()}`),
    mid: color(`#${mid.getHexString()}`),
    light: color(`#${light.getHexString()}`),
    accent: color(`#${accent.getHexString()}`),
    crevice: color(`#${crevice.getHexString()}`),
  }
}

/**
 * Shared multi-scale geological cliff rock fields: warped sedimentary bedding strata combined
 * with multi-octave ridged multifractal crags (`1 - |fBM|`) and irregular vertical fracture
 * joints so steep cliffs read as natural coastal sandstone/granite rather than marble or tiles.
 */
export function cliffGeologyFields() {
  const broadWarp = mx_fractal_noise_float(
    vec3(positionWorld.x.mul(0.065), positionWorld.y.mul(0.05), positionWorld.z.mul(0.065)),
    3,
    2.05,
    0.52,
  )
  const medWarp = mx_fractal_noise_float(positionWorld.mul(0.24), 3, 2.1, 0.5)

  // Ridged multifractal rock crags: sharp natural ridges & dark jagged fracture creases
  const macroNoise = mx_fractal_noise_float(
    vec3(positionWorld.x.mul(0.11), positionWorld.y.mul(0.14), positionWorld.z.mul(0.11)),
    3,
    2.1,
    0.5,
  )
  const macroRidge = float(1).sub(macroNoise.abs()).max(0).pow(1.8)

  const cragCoord = vec3(
    positionWorld.x.mul(0.32).add(broadWarp.mul(0.9)),
    positionWorld.y.mul(0.46).add(medWarp.mul(0.35)),
    positionWorld.z.mul(0.32).sub(broadWarp.mul(0.9)),
  )
  const cragNoise = mx_fractal_noise_float(cragCoord, 3, 2.15, 0.52)
  const cragRidge = float(1).sub(cragNoise.abs()).max(0).pow(2.2)

  // Irregular vertical fracture fissures (diaclases) broken horizontally so they never streak
  const jointCoord = vec3(
    positionWorld.x.mul(0.28).add(medWarp.mul(0.65)),
    positionWorld.y.mul(0.09),
    positionWorld.z.mul(0.28).add(broadWarp.mul(0.65)),
  )
  const jointField = mx_fractal_noise_float(jointCoord, 3, 2.1, 0.52)
  const verticalCrack = smoothstep(0.01, 0.095, jointField.abs())
    .oneMinus()
    .mul(smoothstep(0.25, 0.78, macroRidge))

  // Sedimentary cliff bedding: gently dipping horizontal shelves at two scales (~2.8 m & ~0.95 m)
  const dipY = positionWorld.y
    .add(positionWorld.x.mul(0.06))
    .add(broadWarp.mul(2.1))
    .add(medWarp.mul(0.42))
  const majorStrata = sin(dipY.div(2.8).mul(Math.PI * 2))
    .mul(0.5)
    .add(0.5)
  const minorStrata = sin(
    dipY
      .div(0.95)
      .mul(Math.PI * 2)
      .add(cragNoise.mul(1.4)),
  )
    .mul(0.5)
    .add(0.5)
  const bedCrack = smoothstep(0.01, 0.12, majorStrata)
    .oneMinus()
    .max(smoothstep(0.01, 0.09, minorStrata).oneMinus().mul(0.65))
    .mul(smoothstep(0.2, 0.72, cragRidge))

  const fineGrit = mx_fractal_noise_float(positionWorld.mul(1.85), 3, 2.2, 0.5).mul(0.5).add(0.5)

  return {
    broadWarp,
    macroRidge,
    cragRidge,
    verticalCrack,
    majorStrata,
    minorStrata,
    bedCrack,
    fineGrit,
  }
}

/**
 * Multi-scale world-space coastal cliff stone colour: stratified sedimentary sandstone/granite
 * shelves, ridged multifractal rocky crags, deep shadowed bedding & vertical fracture joints,
 * fine mineral grit, and dry coastal scrub on upward rock ledges.
 */
export function cliffColor(
  fields: ReturnType<typeof cliffGeologyFields>,
  rockColorHex: string,
  mossStrength: number,
): Node<'vec3'> {
  const palette = buildCliffPalette(rockColorHex)
  const {
    broadWarp,
    macroRidge,
    cragRidge,
    verticalCrack,
    majorStrata,
    minorStrata,
    bedCrack,
    fineGrit,
  } = fields

  const broadTone = broadWarp.mul(0.5).add(0.5)

  // Broad weathered stone base with warm/cool sedimentary variation
  let stone: Node<'vec3'> = mix(palette.dark, palette.light, smoothstep(0.22, 0.82, broadTone))
  stone = mix(stone, palette.mid, smoothstep(0.24, 0.78, macroRidge).mul(0.42))
  stone = mix(
    stone,
    palette.accent,
    smoothstep(0.42, 0.88, majorStrata)
      .mul(smoothstep(0.3, 0.8, minorStrata))
      .mul(0.45),
  )

  // Sunlit upper edges of craggy ledges
  const sunlitEdge = smoothstep(0.45, 0.9, cragRidge).mul(smoothstep(0.45, 0.9, majorStrata))
  stone = mix(stone, palette.light, sunlitEdge.mul(0.32))

  // Sharp shadowed horizontal bedding joints & broken vertical fracture clefts
  const crevice = bedCrack
    .max(verticalCrack.mul(0.82))
    .max(smoothstep(0.04, 0.26, cragRidge).oneMinus().mul(0.48))
  stone = mix(stone, palette.crevice, crevice.mul(0.72))

  // Fine granular sandstone texture
  stone = mix(stone, stone.mul(0.84), smoothstep(0.32, 0.78, fineGrit).mul(0.32))

  // Dry coastal scrub / lichen clinging to upward rock shelves and fissures
  if (mossStrength > 0.01) {
    const ledgeUp = smoothstep(0.48, 0.82, normalWorldGeometry.y)
    const scrubPatch = smoothstep(0.45, 0.78, broadTone.mul(0.55).add(fineGrit.mul(0.45)))
    stone = mix(stone, CLIFF_MOSS, ledgeUp.mul(scrubPatch).mul(mossStrength * 0.78))
  }

  return stone
}

export function cliffReliefHeight(fields: ReturnType<typeof cliffGeologyFields>): Node<'float'> {
  const { macroRidge, cragRidge, verticalCrack, majorStrata, minorStrata, bedCrack, fineGrit } =
    fields
  // Stepped sedimentary ledges + sharp ridged rock outcrops + deep recessed fracture seams
  const ledges = smoothstep(0.18, 0.82, majorStrata)
    .mul(0.19)
    .add(smoothstep(0.22, 0.82, minorStrata).mul(0.085))
  const crags = macroRidge.mul(0.18).add(cragRidge.mul(0.22))
  const grooves = bedCrack.mul(-0.16).add(verticalCrack.mul(-0.15))
  const grit = fineGrit.mul(0.045)
  return ledges.add(crags).add(grooves).add(grit)
}

export function reliefNormalFromHeight(height: Node<'float'>, maxGradient: number): Node<'vec3'> {
  return Fn(() => {
    const n = normalViewGeometry.normalize().toVar()
    const dx = positionView.dFdx().toVar()
    const dy = positionView.dFdy().toVar()
    const r1 = dy.cross(n).toVar()
    const r2 = n.cross(dx).toVar()
    const determinant = dx.dot(r1).toVar()
    const gradient = r1
      .mul(height.dFdx())
      .add(r2.mul(height.dFdy()))
      .mul(determinant.sign())
      .div(determinant.abs().max(1e-10))
    const bounded = gradient.div(gradient.length().max(maxGradient).div(maxGradient))
    return n.sub(bounded).normalize()
  })()
}

export function terrainSlopeRockMaskNode(): Node<'float'> {
  const edgeNoise = mx_fractal_noise_float(positionWorld.mul(0.14), 3, 2.1, 0.5).mul(0.085)
  return smoothstep(0.58, 0.86, normalWorldGeometry.y.add(edgeNoise)).oneMinus()
}
