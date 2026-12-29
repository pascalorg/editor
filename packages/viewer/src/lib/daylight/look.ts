import type { Vector3 } from 'three'
import { mix, saturation, toneMappingExposure, vec3 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import type { SceneAtmosphereSource } from '../../components/viewer/scene-atmosphere'

/** Daylight-specific outputs the post-processing reads (white balance). */
export type DaylightAtmosphereSource = SceneAtmosphereSource & {
  /** Linear RGB gains: eye-like partial chromatic adaptation to the current illuminant. */
  whiteBalance: Vector3
  /** The key light's shadow (the sun, or the moon at night): map size per quality tier. */
  shadow: { mapSize: number; bias: number; normalBias: number; radius: number }
  /** Sun elevation in degrees (negative at night). */
  elevation: number
  /** Live sky PMREM cubemap texture (when rendered on WebGPU) for window portal sky reflections. */
  getSkyPmremTexture?: () => import('three').Texture | null
}

export function isDaylightAtmosphere(source: unknown): source is DaylightAtmosphereSource {
  return Boolean(source && (source as Partial<DaylightAtmosphereSource>).whiteBalance)
}

/** The colored appearance's grade, vignette and bloom (viewport and snapshots alike). */
export const DAYLIGHT_GRADE = { contrast: 1.05, saturation: 0.96, vignette: 0.14 }
export const DAYLIGHT_BLOOM = { strength: 0.035, radius: 0.12, softKnee: 0.55 }
/** The daylight look ignores the scene theme: its ink edges are always the light-backdrop ink. */
export const DAYLIGHT_INK_BACKDROP = '#d4d8dc'

// Neutral applies exposure later. Use the exposed linear peak to place the knee
// consistently as the meter adapts, then scale all three channels together.
// The exponential joins the identity with unit slope. The clamped denominator
// gives exactly unit gain below the knee, including black.
function rollOffHighlights(rgb: Node<'vec3'>) {
  const knee = 0.65
  const headroom = 0.75
  // r187 types renderer references as unknown even for this built-in float.
  const exposure = toneMappingExposure as unknown as Node<'float'>
  const white = rgb.r.max(rgb.g).max(rgb.b)
  const peak = white.mul(exposure).max(knee)
  const shoulder = peak
    .sub(knee)
    .mul(-1 / headroom)
    .exp()
    .oneMinus()
    .mul(headroom)
    .add(knee)
  // Approach neutral only in the hot core of a reflection. Use the original
  // exposed peak for the fade, but stay in scene units until Neutral runs.
  const desaturation = peak.smoothstep(1.2, 4).mul(0.16)
  return mix(rgb, vec3(white), desaturation).mul(shoulder.div(peak))
}

/** Scene-referred grade shared by the sky and geometry, before temporal resolve and display. */
export function daylightGradeRgb(rgb: Node<'vec3'>, whiteBalance: Node<'vec3'>) {
  const graded = saturation(
    rgb.max(0).mul(whiteBalance).div(0.18).pow(vec3(DAYLIGHT_GRADE.contrast)).mul(0.18),
    DAYLIGHT_GRADE.saturation,
  )
  return rollOffHighlights(graded)
}
