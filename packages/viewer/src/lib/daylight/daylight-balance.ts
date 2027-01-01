import { MathUtils } from 'three'
import { CALIBRATED_EMITTER } from './capture-light'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import { windowSky } from './sky'
import { windowGlare } from './window-radiance'

const WHITE = [1, 1, 1] as const
/** The violet dusk palette as a blue hour, a third brighter. An orange afterglow stays warm. */
const BLUE_HOUR = [0.94, 1.53, 1.17] as const
/** Balancing the lamps' white turns the night sky navy. This leaves it near black. */
const NIGHT_PANE = [1.8, 1.25, 0.42] as const
type Rgb = readonly [number, number, number]
const tint = (from: Rgb, to: Rgb, t: number) =>
  from.map((v, i) => MathUtils.lerp(v, to[i]!, t)) as [number, number, number]

/**
 * How bright each kind of light is, by sun elevation (degrees). Without `ultra` these are the
 * uniforms' own defaults, so leaving Ultra gives High, Medium and Low back their exact look.
 */
export function daylightBalance(elevation: number, ultra: boolean) {
  const day = MathUtils.smoothstep(elevation, -1, 6)
  const ultraDay = ultra ? day : 0
  const ultraNight = ultra ? MathUtils.smoothstep(-elevation, -1, 5) : 0
  const dusk = ultra ? MathUtils.smoothstep(elevation, -9, -5) : 0
  // The tint is gone by sunrise, whose oranges it would turn green, the gains soon after it.
  const blueHour = dusk * (1 - MathUtils.smoothstep(elevation, -3.5, 0))
  const twilight = dusk * (1 - MathUtils.smoothstep(elevation, -4, 2))
  const deepNight = ultra ? MathUtils.smoothstep(-elevation, 14.5, 18) : 0
  return {
    // A crisp 4-5x sun to sky ratio by day.
    sunBoost: MathUtils.lerp(1, 1.75, ultraDay),
    skyScale: MathUtils.lerp(1, 0.56, ultraDay),
    // Less flat fill and more window light, so the openings and the SDF GI model the rooms.
    // The low night value keeps tall atriums from washing out into navy sky.
    indoorEnv: ultra ? MathUtils.lerp(0.025, 0.055, day) : 0.1,
    bounceGain: MathUtils.lerp(1.5, 1.35, ultraDay),
    portalGain: MathUtils.lerp(2.5, 2.95, ultraDay),
    nightGlow: ultraNight,
    windowGlow: MathUtils.lerp(0.68, 1.55, ultraNight),
    emissiveBoost: MathUtils.lerp(5, 6.5, ultraNight),
    lampGain: MathUtils.lerp(1, 1.85, ultraNight),
    // The rooms take in more window light than the sky they show. This closes most of that gap,
    // so a window outshines the surfaces it lights, seen directly or in a glaze.
    windowGain: MathUtils.lerp(1 + 0.6 * dusk, 2.3, ultraDay),
    // Nothing until the night glow has gone, at 1 degree, so a low sun keeps its colours.
    windowGlare: ultra ? MathUtils.smoothstep(elevation, 1, 10) : 0,
    // Lamps outshine the dusk sky some twenty times over. These let it colour the room, and show
    // in a wet glaze, which mirrors only a twentieth of it.
    skyFill: 1 + twilight,
    glazeGain: 1 + 5 * twilight,
    skyLight: tint(WHITE, BLUE_HOUR, blueHour),
    pane: tint(WHITE, NIGHT_PANE, deepNight),
    // Far enough above display white for a lit globe to bloom.
    emitterDisplay: MathUtils.lerp(CALIBRATED_EMITTER, 20, ultraNight),
    closeLight: ultra ? 1 : 0,
    dimRoom: ultraDay,
    hallBounce: ultraNight,
    // A low sun colours the horizon itself: that is what a glaze should show then.
    skySpread: ultra ? MathUtils.smoothstep(elevation, 8, 25) : 0,
  }
}

export function applyDaylightBalance(balance: ReturnType<typeof daylightBalance>) {
  daylightUniforms.ultraSkyScale.value = balance.skyScale
  daylightUniforms.ultraNightGlow.value = balance.nightGlow
  daylightUniforms.windowGlow.value = balance.windowGlow
  daylightUniforms.emissiveBoost.value = balance.emissiveBoost
  daylightUniforms.emitterDisplay.value = balance.emitterDisplay
  daylightUniforms.ultraWindowGain.value = balance.windowGain
  windowGlare.value = balance.windowGlare
  daylightUniforms.ultraCloseLight.value = balance.closeLight
  daylightUniforms.ultraDimRoom.value = balance.dimRoom
  daylightUniforms.ultraHallBounce.value = balance.hallBounce
  daylightUniforms.ultraSkySpread.value = balance.skySpread
  daylightRooms.indoorEnv.value = balance.indoorEnv
  daylightRooms.bounceGain.value = balance.bounceGain
  daylightRooms.portalGain.value = balance.portalGain
  daylightRooms.lampGain.value = balance.lampGain
  windowSky.fill.value = balance.skyFill
  windowSky.glaze.value = balance.glazeGain
  windowSky.light.value.setRGB(...balance.skyLight)
  windowSky.pane.value.setRGB(...balance.pane)
}
