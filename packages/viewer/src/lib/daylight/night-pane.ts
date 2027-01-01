import { Color, MathUtils } from 'three'
import { smoothstep } from 'three/tsl'
import { daylightUniforms } from './runtime'
import { windowSky } from './sky'

/** Share of the room's light a window gives back at night: its frame, sashes and frosting are pale. */
const REFLECTANCE = 0.36
/** A cool neutral once the lamplight is balanced out, at a luminance of 1. */
const HUE = new Color(0.978, 1.04, 0.65)
/** Windows up to the first area (m²) mirror in full; from the second on, a tenth is left. */
const AREAS = [3, 12] as const

/**
 * How much brighter than physics a glaze mirrors a window at night. At its true 4 % a lamplit frame
 * is lost on a dark tile; photographs of glazed rooms show it because they expose for it.
 */
export const NIGHT_GLAZE = 18

/** Takes over from the sky in the panes as the boost of its dusk ends. 0 by day and below Ultra. */
export const nightPaneNode = () =>
  daylightUniforms.ultraNightGlow.mul(smoothstep(1, 3, windowSky.glaze).oneMinus())

/** Adds to `out` what a window of `area` shows a room lit by lamps to `irradiance`. */
export function addNightPane(out: Color, area: number, irradiance: number) {
  const night =
    daylightUniforms.ultraNightGlow.value * (1 - MathUtils.smoothstep(windowSky.glaze.value, 1, 3))
  if (night <= 0) return
  const size = 1 - 0.9 * MathUtils.smoothstep(area, ...AREAS)
  const level = (night * size * irradiance * REFLECTANCE) / Math.PI
  out.r += HUE.r * level
  out.g += HUE.g * level
  out.b += HUE.b * level
}
