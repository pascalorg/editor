import { Color, MathUtils, Vector3 } from 'three'
import {
  clamp,
  dot,
  exp,
  Fn,
  float,
  floor,
  hash,
  If,
  luminance,
  max,
  mix,
  mx_fractal_noise_float,
  normalize,
  pow,
  smoothstep,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { Node, UniformNode } from 'three/webgpu'
import { horizonAureole, smoothHorizonSky, smoothHorizonSkyCpu } from './atmospheric-horizon'
import { cloudField } from './cloud-field'
import { luminance as rgbLuminance } from './lamp-flux'
import { daylightUniforms } from './runtime'
import type { SolarLight } from './solar'
import { lightClouds } from './volumetric-clouds'

/**
 * Art-directed daylight sky. The palette is keyed on sun elevation (not the clock) so any
 * location/date gets a sensible golden hour, blue hour and night. One radiance function feeds
 * the visible sky, the image-based lighting and the CPU meters, so the light always matches what
 * you see. The visible sky carries fbm clouds; lighting uses their statistical average (no
 * per-pixel noise on every surface).
 */

type Stop = { el: number; top: string; horizon: string; ground: string; glow: string }

const STOPS: Stop[] = [
  { el: -18, top: '#040820', horizon: '#171e39', ground: '#090d17', glow: '#171e39' },
  { el: -8, top: '#09133a', horizon: '#394674', ground: '#10192b', glow: '#4c4a73' },
  { el: -3, top: '#243c81', horizon: '#9587ac', ground: '#2d374e', glow: '#eb8055' },
  { el: 1, top: '#384f89', horizon: '#e39980', ground: '#424e65', glow: '#ff8034' },
  { el: 7, top: '#4c73b4', horizon: '#edc6a9', ground: '#75767c', glow: '#ffa84c' },
  { el: 18, top: '#5b88b8', horizon: '#d8e2e3', ground: '#aeb3a0', glow: '#efd9b8' },
  { el: 45, top: '#4f82b8', horizon: '#d4e1e6', ground: '#b4b9a6', glow: '#e8e6dc' },
]

/** Cloud cover per weather preset (0 clear … 1 overcast). */
export const WEATHER_COVER = {
  clear: 0,
  fair: 0.45,
  cloudy: 0.7,
  overcast: 0.9,
  rain: 0.95,
  storm: 1,
} as const
export type Weather = keyof typeof WEATHER_COVER

const DRY = { sky: 1, sun: 1 }
/**
 * Share of the daylight a rain-bearing deck lets through, past what its cover does: of the sky, and
 * of the sun's own beam, which casts next to no shadow under a storm. The exposure gives back more
 * than half of what they take, so a sky dimmed less than this looks brighter in the rain than under
 * an overcast.
 */
export const WEATHER_LIGHT: Readonly<Record<Weather, { sky: number; sun: number }>> = {
  clear: DRY,
  fair: DRY,
  cloudy: DRY,
  overcast: DRY,
  rain: { sky: 0.55, sun: 0.35 },
  storm: { sky: 0.3, sun: 0.15 },
}

// Keep the afterglow concentrated at the horizon by limiting the warm
// cloud fill that lights rooms. The meter integrates the same twilight term.
const TWILIGHT_CLOUD_GAIN = 0.26

/** How an Ultra room takes in the sky at dusk and at night. All 1 by day, and below Ultra. */
export const windowSky = {
  /** Tint of all of it: the panes, the light they send into the room, their image in a glaze. */
  light: uniform(new Color(1, 1, 1)),
  /** Tint on top of that of the panes themselves. */
  pane: uniform(new Color(1, 1, 1)),
  /** Gain on that light where lamps outshine it, not on the panes it comes through. */
  fill: uniform(1),
  /** How much brighter a glaze mirrors it than it is. */
  glaze: uniform(1),
}

/** `gain` for a camera indoors, exactly 1 outside. */
export function indoors(gain: UniformNode<'float', number>): Node<'float'>
export function indoors(gain: UniformNode<'color', Color>): Node<'vec3'>
export function indoors(gain: any): any {
  return gain.sub(1).mul(daylightUniforms.cameraOutside.oneMinus()).add(1)
}

/** What the sky seen through a window from indoors, or in a mirror there, is multiplied by. */
export const paneTintNode = () => indoors(windowSky.light).mul(indoors(windowSky.pane))

/**
 * `windowSky.fill` in a room with this much light from its lamps and its windows: all of it where
 * lamps drown the sky, none in an unlit room, where the exposure already opens up for it. For a
 * camera indoors, and for probe captures wherever the camera stands.
 */
export const skyFillNode = (lamps: Node<'vec3'>, sky: Node<'vec3'>, capturing: Node<'float'>) => {
  const lit = luminance(lamps)
  return windowSky.fill
    .sub(1)
    .mul(daylightUniforms.cameraOutside.oneMinus().max(capturing))
    .mul(lit.div(lit.add(luminance(sky)).max(1e-5)))
    .add(1)
}

/** The same for the meters, from the room's own `header` texels and the gains on its light. */
export function skyFill(header: Float32Array, lampGain: number, bounceGain: number) {
  const light = (at: number) => rgbLuminance(scratchA.fromArray(header, at))
  const lit = lampGain * light(12)
  const sky = bounceGain * light(5)
  const gain = 1 + ((windowSky.fill.value - 1) * lit) / Math.max(lit + sky, 1e-5)
  return MathUtils.lerp(gain, 1, daylightUniforms.cameraOutside.value)
}

/** Light a vertical window with this inward normal takes in: about half sky, half ground. */
export function windowOutlook(
  skyRadiance: (dir: Vector3) => Color,
  sunDir: Vector3,
  sunColor: Color,
  sunIrradiance: number,
) {
  // Sunlit and skylit grass and paving, warm-ish.
  const ground = sunColor
    .clone()
    .multiplyScalar((sunIrradiance * Math.max(sunDir.y, 0)) / Math.PI)
    .add(skyRadiance(new Vector3(0, 1, 0)).multiplyScalar(0.8))
    .multiplyScalar(0.3)
    .multiply(new Color(1.0, 0.95, 0.85))
  return (normal: Vector3) => {
    const out = normal.clone().negate()
    const up = skyRadiance(out.clone().setY(0.5).normalize())
    const horizon = skyRadiance(out.clone().setY(0.08).normalize())
    return up
      .multiplyScalar(0.3)
      .add(horizon.multiplyScalar(0.25))
      .add(ground.clone().multiplyScalar(0.45))
      .multiply(windowSky.light.value)
  }
}

const scratchA = new Color()
const scratchB = new Color()

function lerpStops(el: number, key: keyof Omit<Stop, 'el'>, out: Color) {
  const first = STOPS[0]!
  const last = STOPS[STOPS.length - 1]!
  if (el <= first.el) return out.set(first[key])
  for (let i = 0; i < STOPS.length - 1; i++) {
    const a = STOPS[i]!
    const b = STOPS[i + 1]!
    if (el <= b.el) {
      return out
        .copy(scratchA.set(a[key]))
        .lerp(scratchB.set(b[key]), MathUtils.smoothstep(el, a.el, b.el))
    }
  }
  return out.set(last[key])
}

export function createDaylightSky() {
  const top = uniform(new Color())
  const horizon = uniform(new Color())
  const ground = uniform(new Color())
  const glow = uniform(new Color())
  const sunDir = uniform(new Vector3(0, 1, 0))
  const sunColor = uniform(new Color(1, 1, 1))
  const sunVisible = uniform(1)
  const night = uniform(0)
  const cover = uniform(WEATHER_COVER.fair)
  const cloudTime = uniform(0)

  /** Gradient + warm band towards the sun + overcast greying (shared by every sampler). */
  const base = (dir: any) => {
    const band = smoothHorizonSky(dir.y)
    const gradient = mix(mix(horizon, top, band.up), ground, band.down)
    const sunFlat = normalize(vec3(sunDir.x, 0.0001, sunDir.z))
    const toward = max(dot(normalize(vec3(dir.x, 0, dir.z)), sunFlat), 0)
    const banded = mix(gradient, glow, band.glow.mul(pow(toward, 3)).mul(0.75))
    const lum = dot(banded, vec3(0.2126, 0.7152, 0.0722))
    const grey = vec3(lum).mul(1.08).add(sunColor.mul(sunVisible).mul(0.06))
    return mix(banded, grey, cover.mul(cover).mul(0.75).mul(band.veil))
  }

  /** The glow around the sun, without its disc. */
  const aureoleAt = (dir: any) => {
    const haze = horizonAureole(dir)
    const away = dot(haze.direction, sunDir).sub(1)
    return exp(away.mul(110))
      .mul(0.2)
      .add(exp(away.mul(8)).mul(0.08))
      .mul(haze.share)
  }

  const cloudColor = () => {
    const ambient = mix(horizon, top, 0.35).mul(0.95)
    const dusk = glow
      .mul(float(1).sub(sunVisible))
      .mul(TWILIGHT_CLOUD_GAIN)
      .mul(float(1).sub(night))
    return { ambient, dusk }
  }

  /**
   * Stars: one in a few hundred cells of a fine grid on the sphere, each a small round dot at a
   * jittered spot in its cell. The cell index is offset positive before hashing (the hash reads
   * its seed as an unsigned int, so negative cells all hashed alike and half the sky had none)
   * and kept under 2^24 so the float seed stays exact. Most stars sit below the bloom threshold
   * at night exposure; only the brightest few cross it, for a faint glow.
   */
  const STAR_GRID = 450
  const stars = (dir: any): any => {
    const grid: any = dir.mul(STAR_GRID)
    const cell: any = floor(grid).add(STAR_GRID + 1)
    const seed: any = cell.x.add(cell.y.mul(311)).add(cell.z.mul(17123))
    const presence = smoothstep(0.9968, 1, hash(seed))
    const magnitude = presence.mul(presence)
    const jitter = vec3(hash(seed.add(101)), hash(seed.add(211)), hash(seed.add(307)))
      .sub(0.5)
      .mul(0.5)
    const offset = grid.sub(floor(grid)).sub(0.5).sub(jitter)
    const radius = mix(float(0.2), float(0.4), magnitude)
    const dot = float(1).sub(smoothstep(radius.mul(0.35), radius, offset.length()))
    return dot
      .mul(presence)
      .mul(mix(float(0.12), float(0.6), magnitude))
      .mul(night)
      .mul(smoothstep(0.05, 0.3, dir.y))
  }

  /** Clouds painted on the dome: their colour, and how much of the sky they hide. */
  const paintedClouds = (dir: any): any => {
    const y = dir.y
    const proj = vec2(dir.x, dir.z)
      .div(max(y, 0).add(0.12))
      .mul(0.6)
      .add(vec2(cloudTime.mul(0.006), cloudTime.mul(0.0025)))
    const noiseAt = (q: any) =>
      mx_fractal_noise_float(vec3(q.x, q.y, 0.37), 5, 2, 0.5)
        .mul(0.5)
        .add(0.5)
    const thresh = float(0.8).sub(cover.mul(0.56))
    const dens = smoothstep(thresh.sub(0.06), thresh.add(0.2), noiseAt(proj))
    const toSun = normalize(vec2(sunDir.x, sunDir.z).add(vec2(1e-4, 0)))
    const occl = smoothstep(thresh.sub(0.06), thresh.add(0.2), noiseAt(proj.add(toSun.mul(0.08))))
    const { ambient, dusk } = cloudColor()
    const lit = sunColor.mul(sunVisible).mul(clamp(float(1.15).sub(occl.mul(0.75)), 0.25, 1.15))
    const cloud = ambient
      .mul(0.55)
      .add(lit.mul(0.85))
      .add(dusk)
      .mul(mix(float(1), float(0.72), cover.mul(cover)))
    return vec4(cloud, dens.mul(smoothstep(0.015, 0.16, y)).mul(0.96))
  }

  /**
   * Visible sky: fbm clouds (self-shadowed towards the sun), aureole, AA'd sun disc, stars.
   * `disc: false` is the environment capture: aureole kept, disc and stars off (the sun is the
   * directional light — no double specular sun).
   */
  const skyRadiance = (rawDir: any, { disc: withDisc = true }: { disc?: boolean } = {}): any => {
    const dir: any = normalize(rawDir)
    // Clouds with a place in the scene replace the painted ones to the eye, not in the light.
    const clouds: any = withDisc
      ? Fn(() => {
          const painted = vec4(0).toVar()
          If(cloudField.drawn.lessThan(0.5), () => {
            painted.assign(paintedClouds(dir))
          })
          return painted
        })()
      : paintedClouds(dir)
    const cloudA = clouds.a
    const col = mix(base(dir), clouds.rgb, cloudA)
    const disc = withDisc
      ? smoothstep(0.99996, 0.999985, dot(dir, sunDir))
          .mul(40)
          .mul(float(1).sub(cloudA))
          .mul(smoothstep(-0.01, 0.02, dir.y))
      : float(0)
    const sun = sunColor
      .mul(aureoleAt(dir).add(disc))
      .mul(sunVisible)
      .mul(float(1).sub(cover.mul(0.6)))
    if (!withDisc) return col.add(sun)
    return col
      .add(sun)
      .add(vec3(stars(dir).mul(float(1).sub(cloudA))))
      .mul(paneTintNode())
  }

  /**
   * The sky just above the horizon, where the fog and the backdrop meet: `skyRadiance` without
   * its disc, minus the clouds, which fade out below 0.015 of elevation anyway. Every fogged
   * material samples it, so leaving out the cloud noise saves two 5-octave fbm calls per fragment
   * and keeps `cloudTime` (which moves every frame) out of every material's uniforms.
   */
  const horizonRadiance = (rawDir: any): any => {
    const dir: any = normalize(rawDir)
    const sun = sunColor
      .mul(aureoleAt(dir))
      .mul(sunVisible)
      .mul(float(1).sub(cover.mul(0.6)))
    return base(dir).add(sun)
  }

  /** Lighting sky: clouds as their coverage-weighted average (smooth, cheap, sun-free). */
  const lightRadiance = (rawDir: any): any => {
    const dir: any = normalize(rawDir)
    const { ambient, dusk } = cloudColor()
    const cloud = ambient
      .mul(0.55)
      .add(sunColor.mul(sunVisible).mul(0.68))
      .add(dusk)
      .mul(float(1).sub(cover.mul(cover).mul(0.28)))
    const cloudA = cover
      .mul(0.85)
      .min(1)
      .mul(smoothstep(0.015, 0.16, dir.y))
      .mul(0.7)
    return mix(base(dir), cloud, cloudA)
  }

  /** CPU mirror of the sky (statistical clouds, aureole, no disc) for meters and window portals. */
  const radianceCpu = (dir: Vector3, out = new Color()) => {
    const d = dir.clone().normalize()
    const t = top.value as Color
    const h = horizon.value as Color
    const band = smoothHorizonSkyCpu(d.y)
    out
      .copy(h)
      .lerp(t, band.up)
      .lerp(ground.value as Color, band.down)
    const sd = sunDir.value as Vector3
    const flat = new Vector3(sd.x, 0.0001, sd.z).normalize()
    const toward = Math.max(new Vector3(d.x, 0, d.z).normalize().dot(flat), 0)
    out.lerp(glow.value as Color, band.glow * toward ** 3 * 0.75)
    const c = cover.value as number
    const sv = sunVisible.value as number
    const sc = sunColor.value as Color
    const lum = 0.2126 * out.r + 0.7152 * out.g + 0.0722 * out.b
    out.lerp(
      new Color(
        lum * 1.08 + sc.r * sv * 0.06,
        lum * 1.08 + sc.g * sv * 0.06,
        lum * 1.08 + sc.b * sv * 0.06,
      ),
      c * c * 0.75 * band.veil,
    )
    const amb = h.clone().lerp(t, 0.35).multiplyScalar(0.95)
    const cloud = amb
      .multiplyScalar(0.55)
      .add(sc.clone().multiplyScalar(sv * 0.68))
      .add(
        scratchA
          .copy(glow.value)
          .multiplyScalar((1 - sv) * TWILIGHT_CLOUD_GAIN * (1 - night.value)),
      )
      .multiplyScalar(1 - 0.28 * c * c)
    out.lerp(cloud, Math.min(1, c * 0.85) * MathUtils.smoothstep(d.y, 0.015, 0.16) * 0.7)
    const align = d.dot(sd)
    const aureole = Math.exp((align - 1) * 110) * 0.2 + Math.exp((align - 1) * 8) * 0.08
    out.add(sc.clone().multiplyScalar(aureole * sv))
    return out
  }

  /** `through` is the deck's `WEATHER_LIGHT.sky`. It has no daylight to hold back at night. */
  const update = (sun: SolarLight, coverValue: number, through = 1) => {
    lerpStops(sun.elevation, 'top', top.value as Color)
    lerpStops(sun.elevation, 'horizon', horizon.value as Color)
    lerpStops(sun.elevation, 'ground', ground.value as Color)
    lerpStops(sun.elevation, 'glow', glow.value as Color)
    ;(sunDir.value as Vector3).copy(sun.direction)
    // Concentrate the amber in the disc and sun-facing cloud edges. Keep the
    // metered directional light and its shared SolarLight input untouched.
    const warmth = 1 - MathUtils.smoothstep(sun.elevation, 6, 15)
    ;(sunColor.value as Color).setRGB(
      sun.color.r,
      sun.color.g * (1 - 0.075 * warmth),
      sun.color.b * (1 - 0.22 * warmth),
    )
    const dim = MathUtils.lerp(through, 1, sun.night)
    for (const colour of [top, horizon, ground, glow, sunColor])
      (colour.value as Color).multiplyScalar(dim)
    sunVisible.value = MathUtils.smoothstep(sun.elevation, -1, 1)
    night.value = sun.night
    cover.value = coverValue
    lightClouds({
      sun,
      sunColor: sunColor.value as Color,
      top: top.value as Color,
      horizon: horizon.value as Color,
      glow: glow.value as Color,
      cover: coverValue,
      through,
    })
  }

  return {
    skyRadiance,
    horizonRadiance,
    lightRadiance,
    radianceCpu,
    update,
    cloudTime,
    cover,
    horizon,
    top,
    ground,
  }
}

export type DaylightSky = ReturnType<typeof createDaylightSky>
