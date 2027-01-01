import { MathUtils } from 'three'
import type BloomNode from 'three/addons/tsl/display/BloomNode.js'
import { float, mix, saturation, toneMappingExposure, uniform, vec3 } from 'three/tsl'
import type { Node, UniformNode } from 'three/webgpu'

import { DAYLIGHT_BLOOM, DAYLIGHT_GRADE, daylightGradeRgb } from './look'
import { daylightUniforms } from './runtime'
import { windowGlareNode, windowGlareShare } from './window-radiance'

export type BloomLook = 'daylight' | 'ultra'

/**
 * Times display white, by day and in a room at night, where only the lamps glow: the plaster they
 * light passes display white too.
 */
const THRESHOLD = [1, 2.5] as const
/**
 * Weight of each blur in a room at night, from about 5 to 200 px wide in a 900 px high frame. They
 * soften the outline of a globe and end a globe's width from it: past that, they whiten the marble
 * and the mirrors beside it. The wide ones would only lift the dark tile and the ceiling between the
 * lamps. In a room its author lit low, where the lamps glow without glare, all of them weigh 1.
 */
const NIGHT_ROOM = [1, 2, 6, 0, 0] as const
/**
 * By day all of them weigh 1, but where a window dazzles the room. Its glare melts the bars across
 * it and fades over the first 20 cm of the wall around it. The widest blur keeps its weight: that
 * one would veil the room behind a wide window.
 */
const DAY_ROOM = [1, 2, 4.5, 2.25, 1] as const
/** Lamplight spreads creamier than the white-hot globe itself. */
const NIGHT_HALO = [1, 0.95, 0.62]

/** Five blurs of what outshines display white. In Ultra their weights follow the hour. */
export function lookBloom<T extends BloomNode>(
  Bloom: new (...args: ConstructorParameters<typeof BloomNode>) => T,
  input: Node<'vec4'>,
  inverse: UniformNode<'float', number>,
  name: BloomLook,
) {
  if (name === 'daylight')
    return new Bloom(input, DAYLIGHT_BLOOM.strength, DAYLIGHT_BLOOM.radius, inverse)
  const nightRoom = () =>
    daylightUniforms.ultraNightGlow.value * (1 - daylightUniforms.cameraOutside.value)
  // The high pass runs before the blurs are summed, so their weights follow it in the same frame.
  const threshold = uniform(THRESHOLD[0]).onRenderUpdate(() => {
    const night = nightRoom()
    weigh(night, windowGlareShare())
    return MathUtils.lerp(...THRESHOLD, night) * inverse.value
  })
  const bloom = new Bloom(input, DAYLIGHT_BLOOM.strength, DAYLIGHT_BLOOM.radius, threshold)
  const weigh = (night: number, glare: number) => {
    const low = daylightUniforms.ultraLampMood.value
    bloom.bloomTintColors.forEach((v, i) => {
      const lamp = MathUtils.lerp(NIGHT_ROOM[i]!, 1, low)
      const day = MathUtils.lerp(1, DAY_ROOM[i]!, glare)
      const [r, g, b] = NIGHT_HALO.map((c) => MathUtils.lerp(day, lamp * c, night)) as [
        number,
        number,
        number,
      ]
      v.set(r, g, b)
    })
  }
  weigh(nightRoom(), windowGlareShare())
  return bloom
}

/**
 * The shoulder of a lit room at night. It bends at the knee of the daylight grade and then keeps
 * rising by a fifth. That one ends flat at 1.4: marble holds 1.5 to 4 times display white around a
 * lamp, so its veins, its mirrors and the globe itself all met there, at the same white.
 */
const KNEE = 0.65
const RISE = 0.2
const BEND = 0.18
/** Times display white. Everything brighter burns no paler than this, so a red lamp stays red. */
const BURN = 1.8
/** Times display white where the shoulder ends for anything that is not a saturated colour. */
const GLOBE = 8
/** What the wall behind a lamp burns to: the light of the lamp, not the colour of the tile. */
const CREAM = [1, 0.87, 0.55] as const
/** Times display white where it has, slowly from the knee up: a short ramp draws a disc instead. */
const CREAM_FULL = 3.2
/**
 * Least over greatest channel of marble, plaster and porcelain in lamplight. Rolled off one channel
 * at a time they turn from cream to a cold white, so they keep this share of their hue.
 */
const STONE = [0.25, 0.5] as const
const STONE_HUE = 0.5
/** Least over greatest channel: a saturated lamp and its light keep their hue below the first. */
const TINTED = 0.04
const PALE = 0.12
/** How far red leads green, and green blue, before a hue counts as warm: a pink lamp stays pink. */
const WARM = 0.06

/** Times display white where a window starts to burn out to a sunlit white, and where it has. */
const BURN_OUT = [1.4, 4.5] as const
/** That white. It keeps its level up to there: the daylight shoulder ends at 1.4, a light grey. */
const SUNLIT = [1, 0.992, 0.957] as const
/**
 * What burns out: a sky and whatever is white. Blue over the brighter of red and green tells them
 * from wood, brass and a low sun, least over greatest channel from a blue cushion.
 */
const COOL = [0.6, 0.85] as const
const FADED = [0.12, 0.35] as const

/** The night shoulder, each channel on its own. */
function rollOff(level: Node<'vec3'>) {
  const over = level.sub(KNEE).max(0)
  const bend = over.div(-BEND).exp().oneMinus()
  return level.sub(over.mul(1 - RISE)).add(bend.mul((1 - RISE) * BEND))
}

/**
 * The daylight grade, except for the highlights indoors. By night, scaling all channels by the
 * brightest holds terracotta beside a lamp at a salmon pink. Rolled off one by one they burn
 * towards cream, and within the glare of a lamp they get there (see `glarePool`). A globe outshines
 * them all, and burns whiter still. By day it holds the sky in a window at a pale blue, where an eye
 * used to a darker room sees plain white (see `windowGlareNode`).
 */
export function ultraGradeRgb(rgb: Node<'vec3'>, whiteBalance: Node<'vec3'>) {
  const { ultraNightGlow, cameraOutside, ultraLampMood } = daylightUniforms
  const exposure = toneMappingExposure as unknown as Node<'float'>
  const lit = saturation(
    rgb.max(0).mul(whiteBalance).div(0.18).pow(vec3(DAYLIGHT_GRADE.contrast)).mul(0.18),
    DAYLIGHT_GRADE.saturation,
  ).mul(exposure)
  const peak = lit.r.max(lit.g).max(lit.b)
  const hue = lit.mul(float(BURN).div(peak.max(BURN)))
  const grey = lit.r.min(lit.g).min(lit.b).div(peak.max(1e-4))
  const pale = grey.smoothstep(TINTED, PALE)
  const warm = lit.r.sub(lit.g).min(lit.g.sub(lit.b)).div(peak.max(1e-4)).smoothstep(0, WARM)
  const glare = peak.smoothstep(KNEE, CREAM_FULL).mul(pale.mul(warm)).mul(ultraLampMood.oneMinus())
  // The brightest channel of `level`, whatever its hue.
  const top = peak.min(BURN)
  const level = mix(hue, hue.max(vec3(...CREAM).mul(top)), glare)
  const ends = rollOff(vec3(top, peak.min(GLOBE), 0))
  const white = ends.x
  const own = level.mul(white.div(top.max(1e-4)))
  const stone = grey.smoothstep(...STONE).mul(STONE_HUE)
  const rolled = mix(rollOff(level), own, stone)
  const above = ends.y.sub(white).mul(pale)
  const night = rolled.add(mix(rolled.div(white.max(1e-4)), vec3(1), warm).mul(above))
  const burnt = peak
    .smoothstep(...BURN_OUT)
    .mul(lit.b.div(lit.r.max(lit.g).max(1e-4)).smoothstep(...COOL))
    .mul(grey.smoothstep(...FADED))
    .mul(windowGlareNode())
  const sunlit = vec3(...SUNLIT).mul(peak.min(BURN_OUT[1]).div(exposure))
  return mix(
    mix(daylightGradeRgb(rgb, whiteBalance), sunlit, burnt),
    night.div(exposure),
    ultraNightGlow.mul(cameraOutside.oneMinus()),
  )
}
