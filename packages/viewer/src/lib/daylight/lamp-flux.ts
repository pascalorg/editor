import { Color, MathUtils, SRGBColorSpace, type Vector3 } from 'three'

/** Target average lamp irradiance of a room at night (same units as the ~1.5 sky irradiance of day). */
const LAMP_E_TARGET = 1.1
/** Share of a lamp's flux that reaches the surfaces directly. */
const LAMP_DIRECT_SHARE = 0.6
/**
 * Share of a room's lit-lamp split-flux energy distributed as room-wide indirect inter-reflection
 * (`h3.rgb`), soft-capped at `LAMP_BOUNCE_MAX` so multi-lamp rooms never wash out twilight contrast.
 */
const LAMP_BOUNCE_RHO = 0.45
const LAMP_BOUNCE_SHARE = 0.2
const LAMP_BOUNCE_MAX = 0.34
/** Lamps light about this height of an atrium's wall (metres), not the whole shaft. */
const LAMP_BAND = 8

type LampRoom = {
  enclosed: boolean
  area: number
  centroid: Vector3
  ceilingY: number
  surfaces: number
  zone: { polygon: [number, number][] }
}

export const luminance = (c: Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b

/** Interior surface area of a room: floor, ceiling and walls. */
export function roomSurfaces(area: number, polygon: [number, number][], height: number) {
  let perimeter = 0
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++)
    perimeter += Math.hypot(polygon[i]![0] - polygon[j]![0], polygon[i]![1] - polygon[j]![1])
  return 2 * Math.max(area, 2) + perimeter * Math.max(2.2, height)
}

const capBounce = (e: number) => LAMP_BOUNCE_MAX * (1 - Math.exp(-e / LAMP_BOUNCE_MAX))

/** Irradiance bounced per unit of lamp flux (4πI) in a room with these surfaces. */
export function lampBounceScale(surfaces: number) {
  return ((LAMP_BOUNCE_RHO / (1 - LAMP_BOUNCE_RHO)) * LAMP_BOUNCE_SHARE) / Math.max(surfaces, 1)
}

export function capLampBounce(bounce: Color, luminance: number) {
  if (luminance > 1e-5) bounce.multiplyScalar(capBounce(luminance) / luminance)
  return bounce
}

/** Light the lit lamps bounce between these surfaces: 0 with all of them off, and soft-capped. */
export function lampBounce<L extends { color: Color; intensity: number; on: boolean }>(
  lamps: readonly L[],
  surfaces: number,
  level: (lamp: L) => number = (lamp) => lamp.intensity,
) {
  const bounce = new Color(0, 0, 0)
  for (const lamp of lamps) {
    if (!lamp.on || lamp.intensity <= 0) continue
    const p = 4 * Math.PI * level(lamp)
    bounce.r += lamp.color.r * p
    bounce.g += lamp.color.g * p
    bounce.b += lamp.color.b * p
  }
  bounce.multiplyScalar(lampBounceScale(surfaces))
  return capLampBounce(bounce, luminance(bounce))
}

/** The surfaces an open-plan group's lamps are balanced against. */
function litSurfaces(room: LampRoom, tiered: boolean) {
  // Lamps illuminate a local band of atrium wall. Sky transfer still uses the full height.
  return tiered && room.enclosed && room.ceilingY - room.centroid.y > LAMP_BAND
    ? roomSurfaces(room.area, room.zone.polygon, LAMP_BAND)
    : room.surfaces
}

/** Splits the lamps' flux over an open-plan group, with a soft cap on its irradiance. */
export function balanceLamps(
  rooms: readonly LampRoom[],
  lamps: readonly { intensity: number }[],
  tiered: boolean,
) {
  const surfaces = rooms.reduce((sum, room) => sum + litSurfaces(room, tiered), 0)
  const flux = lamps.reduce((sum, l) => sum + 4 * Math.PI * l.intensity, 0)
  const raw = (flux / surfaces) * LAMP_DIRECT_SHARE
  const lampE = raw > 0 ? LAMP_E_TARGET * (1 - Math.exp(-raw / LAMP_E_TARGET)) : 0
  const scale = raw > 0 ? lampE / raw : 1
  // The balance keeps a stack of lamps warm in its own band, but their direct light still spreads
  // over the whole shaft. The bounce is drawn at the band's level everywhere.
  const thinning = surfaces / rooms.reduce((sum, room) => sum + room.surfaces, 0)
  const bounce = capBounce(flux * scale * lampBounceScale(surfaces))
  const meterE = lampE * thinning + bounce * (1 - thinning)
  return { surfaces, lampE, scale, thinning, meterE }
}

function kelvin(k: number) {
  const t = k / 100
  let r: number
  let g: number
  let b: number
  if (t <= 66) {
    r = 255
    g = 99.4708025861 * Math.log(t) - 161.1195681661
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307
  } else {
    r = 329.698727446 * (t - 60) ** -0.1332047592
    g = 288.1221695283 * (t - 60) ** -0.0755148492
    b = 255
  }
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
  return new Color().setRGB(clamp01(r / 255), clamp01(g / 255), clamp01(b / 255), SRGBColorSpace)
}

/** Lamps for an enclosed room without fittings: one, or a stack up a tiered atrium. */
export function standInLamps(
  { centroid, ceilingY, area }: Pick<LampRoom, 'centroid' | 'ceilingY' | 'area'>,
  tiered: boolean,
  on: boolean,
) {
  const height = ceilingY - centroid.y
  const diag = Math.sqrt(area) * 1.41
  const tiers = tiered && height > 9 ? MathUtils.clamp(Math.round(height / 15), 2, 10) : 1
  return Array.from({ length: tiers }, (_, i) => ({
    position: centroid
      .clone()
      .setY(tiers === 1 ? ceilingY - 0.35 : centroid.y + ((i + 0.5) * height) / tiers),
    color: kelvin(2900),
    intensity: Math.min(14, 4 + area * 0.35),
    range: tiers === 1 ? Math.max(3.5, diag * 0.9) : Math.max(12, diag * 1.15),
    on,
  }))
}
