import { type ColorSpace, NoToneMapping } from 'three'
import {
  clamp,
  dot,
  float,
  log2,
  max,
  mix,
  pow,
  renderOutput,
  smoothstep,
  vec3,
  vec4,
} from 'three/tsl'

export const DEBUG_AOVS = [
  'beauty',
  'albedo',
  'normal',
  'ao',
  'depth',
  'radiance',
  'lighting',
] as const

export type DebugAov = (typeof DEBUG_AOVS)[number]

const DEBUG_AOV_SET = new Set<string>(DEBUG_AOVS)

export function parseDebugAov(value: string | null | undefined): DebugAov {
  return value && DEBUG_AOV_SET.has(value) ? (value as DebugAov) : 'beauty'
}

export function debugAovIndex(aov: DebugAov): number {
  const index = DEBUG_AOVS.indexOf(aov)
  return index >= 0 ? index : 0
}

export type DebugAovInputs = {
  albedoRgb: any
  normalPackedRgb: any
  aoScalar: any
  rawDepth: any
  hdrRgb: any
  lightingMaskRgb: any
  hasGeometry: any
  outputColorSpace: ColorSpace | string
}

const AOV_BG_RGB = vec3(0.05, 0.055, 0.065)

function radianceFalseColor(hdrRgb: any): any {
  const lum = max(dot(hdrRgb.max(0), vec3(0.2126, 0.7152, 0.0722)), float(1e-4))
  // Map ~10.5 stops from deep shadow (L ≈ 0.011) through mid-tone (L ≈ 0.42) to HDR peaks (L ≥ 16).
  const t = clamp(log2(lum).add(6.5).div(10.5), 0, 1)
  const c0 = vec3(0.06, 0.12, 0.45) // -6.5 EV (deep shadow)
  const c1 = vec3(0.04, 0.65, 0.85) // -3.9 EV
  const c2 = vec3(0.12, 0.78, 0.28) // -1.3 EV (mid-tone)
  const c3 = vec3(0.98, 0.82, 0.08) // +1.4 EV (bright lit)
  const c4 = vec3(1.0, 0.18, 0.35) // +4.0 EV (HDR peak / bloom)
  const seg1 = mix(c0, c1, smoothstep(float(0.0), float(0.25), t))
  const seg2 = mix(seg1, c2, smoothstep(float(0.25), float(0.5), t))
  const seg3 = mix(seg2, c3, smoothstep(float(0.5), float(0.75), t))
  return mix(seg3, c4, smoothstep(float(0.75), float(1.0), t))
}

function depthRampRgb(rawDepth: any): any {
  const v = pow(clamp(rawDepth.oneMinus().mul(12), 0, 1), 0.45)
  return vec3(v)
}

export function computeSingleAovRgb(aov: Exclude<DebugAov, 'beauty'>, inputs: DebugAovInputs): any {
  let rawRgb: any
  switch (aov) {
    case 'albedo':
      rawRgb = renderOutput(
        vec4(inputs.albedoRgb, 1),
        NoToneMapping,
        inputs.outputColorSpace as ColorSpace,
      ).rgb
      break
    case 'normal':
      rawRgb = inputs.normalPackedRgb
      break
    case 'ao':
      rawRgb = vec3(clamp(inputs.aoScalar, 0, 1))
      break
    case 'depth':
      rawRgb = depthRampRgb(inputs.rawDepth)
      break
    case 'radiance':
      rawRgb = radianceFalseColor(inputs.hdrRgb)
      break
    case 'lighting':
      rawRgb = inputs.lightingMaskRgb
      break
  }
  return mix(AOV_BG_RGB, rawRgb, clamp(inputs.hasGeometry, 0, 1))
}

/** Build a single static display-sRGB node for the requested diagnostic AOV in `PostProcessingPasses`. */
export function buildDebugAovDisplayRgb(
  aov: Exclude<DebugAov, 'beauty'>,
  inputs: DebugAovInputs,
): any {
  return computeSingleAovRgb(aov, inputs)
}

/**
 * Uniform-switched beauty/AOV output node for `SnapshotPipeline`, avoiding shader recompilations
 * when AI tools (`view_scene({ diagnostic })`) toggle AOV passes cleanly.
 */
export function buildDebugAovSwitchNode(
  debugAovUniform: any,
  beautyOutput: any,
  inputs: DebugAovInputs,
): any {
  let out: any = beautyOutput
  const modes = DEBUG_AOVS.slice(1) as Exclude<DebugAov, 'beauty'>[]
  for (let i = 0; i < modes.length; i++) {
    const mode = modes[i]!
    const idx = i + 1
    out = debugAovUniform.equal(idx).select(vec4(computeSingleAovRgb(mode, inputs), 1), out)
  }
  return out
}
