import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import BloomNode from 'three/addons/tsl/display/BloomNode.js'
import { float, neutralToneMapping, uniform, vec3, vec4 } from 'three/tsl'
import { NodeFrame } from 'three/webgpu'
import { cpuNode } from './__tests__/node-cpu'
import { lampGraze, softClampGraze } from './lamp-near-field'
import { daylightGradeRgb } from './look'
import { daylightUniforms } from './runtime'
import { type BloomLook, lookBloom, ultraGradeRgb } from './ultra-look'
import { windowAdaptation, windowGlare, windowInView } from './window-radiance'

const { ultraNightGlow, cameraOutside, ultraCloseLight, ultraLampMood } = daylightUniforms
const at = (night: number, outside: number, mood = 0) => {
  ultraNightGlow.value = night
  cameraOutside.value = outside
  ultraLampMood.value = mood
}
afterEach(() => {
  at(0, 1)
  windowGlare.value = 0
  windowAdaptation.value = 0
})
/** A camera in a room with a high sun outside, `adapted` to the window in front of it. */
const dazzled = (adapted = 0, outside = 0) => {
  at(0, outside)
  windowGlare.value = 1
  windowInView.value = 1
  windowAdaptation.value = adapted
}
const elsewhere = [
  [0, 0],
  [0, 1],
  [1, 1],
] as const

/** Weight of each blur per channel, and the level above which a pixel glows. */
function bloomAt(look: BloomLook) {
  const glow = lookBloom(BloomNode, vec4(1), uniform(1), look)
  return (night: number, outside: number, mood = 0) => {
    at(night, outside, mood)
    glow.threshold.update(new NodeFrame())
    return {
      weights: glow.bloomTintColors.map((tint) => tint.toArray()),
      threshold: glow.threshold.value as number,
    }
  }
}

describe('the ultra bloom', () => {
  // What High shows: every blur as it comes, from display white up.
  const threshold = 1
  const day = [1, 1, 1, 1, 1]
  // What a weight of 1 on each blur adds 27 and 100 px from the edge of a globe that is 25 px in
  // radius and shines at 20 times display white.
  const reach = [
    [0, 0],
    [0.007, 0],
    [0.034, 0.001],
    [0.008, 0.004],
    [0.001, 0.001],
  ]
  const bloom = bloomAt('ultra')
  const room = bloom(1, 0).weights

  test('keeps its day weights by day and outdoors', () => {
    for (const [night, outside] of elsewhere)
      expect(bloom(night, outside)).toEqual({
        weights: day.map((weight) => [weight, weight, weight]),
        threshold,
      })
  })

  test('gives lamps a wider and warmer halo in a room at night than by day', () => {
    expect(room[2]![0]! + room[3]![0]!).toBeGreaterThan(2.5 * (day[2]! + day[3]!))
    // The core of the globe spreads no more than by day, so the room keeps its darks.
    expect(room[0]![0]!).toBeLessThanOrEqual(day[0]!)
    for (const [r, g, b] of room) {
      expect(r!).toBeGreaterThanOrEqual(g!)
      expect(g!).toBeGreaterThanOrEqual(b!)
    }
  })

  // In the photo the mirrored globe has lost its halo 9 px from its edge. A third of a display white
  // out at 27 px whitened the mirror and the marble beside each lamp.
  test('softens the outline of a globe and leaves the wall beyond it', () => {
    const halo = (place: number, channel: number) =>
      reach.reduce((sum, blur, i) => sum + blur[place]! * room[i]![channel]!, 0)
    expect(halo(0, 0)).toBeGreaterThan(0.15)
    expect(halo(0, 0)).toBeLessThan(0.25)
    expect(halo(1, 0)).toBeLessThan(0.01)
    expect(halo(0, 1) / halo(0, 0)).toBeGreaterThan(0.9)
    expect(halo(0, 2) / halo(0, 0)).toBeGreaterThan(0.55)
  })
})

describe('the glare of a window by day', () => {
  const glow = lookBloom(BloomNode, vec4(1), uniform(1), 'ultra')
  const weights = () => {
    glow.threshold.update(new NodeFrame())
    return glow.bloomTintColors.map(({ x, y, z }) => {
      expect([y, z]).toEqual([x, x])
      return x
    })
  }
  // What a weight of 1 on each blur adds around a tall window at 12:18, in display whites, for a
  // camera 3 m away: on the bar across it, on the wall 2, 10 and 41 cm past its casing, on another
  // wall. Then on a chair 2 m from a window 6 m wide.
  const reach = {
    bar: [0.0015, 0.0355, 0.0438, 0.0258, 0.006],
    edge: [0, 0, 0.0039, 0.0106, 0.0044],
    wall: [0, 0, 0.0012, 0.0082, 0.0041],
    away: [0, 0, 0, 0.0025, 0.0031],
    room: [0.0002, 0.0004, 0.0001, 0.0001, 0.0003],
  }
  const added = (place: keyof typeof reach) =>
    weights().reduce((sum, weight, i) => sum + (weight - 1) * reach[place][i]!, 0)

  test('melts the bars across it and spills onto the wall around it, not into the room', () => {
    dazzled()
    expect(added('bar')).toBeGreaterThan(0.18)
    expect(added('bar')).toBeLessThan(0.28)
    expect(added('edge')).toBeGreaterThan(0.02)
    expect(added('edge')).toBeLessThan(0.04)
    expect(added('wall')).toBeLessThan(0.6 * added('edge'))
    expect(added('away')).toBeLessThan(0.005)
    expect(added('room')).toBeLessThan(0.001)
    // The widest blur is the one that would veil a room behind a wide window.
    expect(weights()[4]).toBe(1)
  })

  test('leaves as the eye adapts, and is not there from outside', () => {
    dazzled()
    let last = weights()[2]!
    for (const adapted of [0.25, 0.5, 0.75, 1]) {
      dazzled(adapted)
      expect(weights()[2]!).toBeLessThan(last)
      last = weights()[2]!
    }
    expect(weights()).toEqual([1, 1, 1, 1, 1])
    dazzled(0, 1)
    expect(weights()).toEqual([1, 1, 1, 1, 1])
  })
})

test('the ultra bloom is the one High has, by day and outdoors', () => {
  const inverse = uniform(0.4)
  const [high, ultra] = (['daylight', 'ultra'] as const).map((look) =>
    lookBloom(BloomNode, vec4(1), inverse, look),
  ) as [BloomNode, BloomNode]
  for (const [night, outside] of elsewhere) {
    at(night, outside)
    ultra.threshold.update(new NodeFrame())
    expect(ultra.threshold.value).toBe(high.threshold.value)
    expect(ultra.strength.value).toBe(high.strength.value)
    expect(ultra.radius.value).toBe(high.radius.value)
    expect(ultra.bloomTintColors).toEqual(high.bloomTintColors)
  }
})

test('at night in a room the plaster a lamp lights stays out of the ultra bloom', () => {
  for (const mood of [0, 1]) expect(bloomAt('ultra')(1, 0, mood).threshold).toBe(2.5)
})

describe('in a room its author lit low', () => {
  test('a lamp glows in the ultra bloom as softly as by day, and warmer', () => {
    const bloom = bloomAt('ultra')
    for (const weights of bloom(1, 0, 1).weights) expect(weights).toEqual([1, 0.95, 0.62])
    const third = [0, 0.5, 1].map((mood) => bloom(1, 0, mood).weights[2]![0]!)
    expect(third).toEqual([6, 3.5, 1])
  })

  test('nothing changes by day or outdoors', () => {
    for (const [night, outside] of elsewhere)
      expect(bloomAt('ultra')(night, outside, 1)).toEqual(bloomAt('ultra')(night, outside))
  })
})

describe('the ultra grade', () => {
  const inputs = { rgb: 'vec3', whiteBalance: 'vec3' } as const
  const ultra = cpuNode(inputs, ({ rgb, whiteBalance }) => ultraGradeRgb(rgb, whiteBalance))
  const high = cpuNode(inputs, ({ rgb, whiteBalance }) => daylightGradeRgb(rgb, whiteBalance))
  /** What `rgb`, in display whites, reaches the screen as at night: codes, before the vignette. */
  const onScreen = cpuNode({ rgb: 'vec3' }, ({ rgb }) =>
    neutralToneMapping(ultraGradeRgb(rgb, vec3(1)), float(1)),
  )
  const toCode = (v: number) => 255 * (1.055 * Math.min(1, v) ** (1 / 2.4) - 0.055)
  const codes = (rgb: number[]) => onScreen({ rgb }).map(toCode) as [number, number, number]
  const whiteBalance = [0.94, 1.01, 1.12]
  const scaled = (rgb: number[], peak: number) => rgb.map((v) => (v * peak) / Math.max(...rgb))
  const expectClose = (a: number[], b: number[]) => {
    for (const [i, v] of a.entries()) expect(v).toBeCloseTo(b[i]!, 6)
  }
  const terracotta = [0.55, 0.15, 0.08]
  const samples = [terracotta, [0.1, 0.25, 0.09], [1, 0.85, 0.6], [1, 0.02, 0.02]].flatMap((rgb) =>
    [0, 0.01, 0.2, 0.6, 1, 2, 4, 20].map((peak) => scaled(rgb, peak)),
  )

  test('is exactly the one High has, by day and outdoors', () => {
    for (const [night, outside] of elsewhere)
      for (const mood of [0, 1]) {
        at(night, outside, mood)
        for (const rgb of samples)
          expect(ultra({ rgb, whiteBalance })).toEqual(high({ rgb, whiteBalance }))
      }
  })

  test('changes nothing at night below the highlights', () => {
    at(1, 0)
    for (const rgb of samples.filter((rgb) => Math.max(...rgb) <= 0.6))
      expectClose(ultra({ rgb, whiteBalance }), high({ rgb, whiteBalance }))
  })

  describe('of the sky in a window, seen from across a room by day', () => {
    /** Exposed levels around that window: haze at the horizon, and clear blue higher up. */
    const skies = [
      [7.4, 7.9, 8.1],
      [3.8, 5.6, 9.3],
    ]

    test('is a sunlit white, not a pale blue', () => {
      dazzled()
      for (const sky of skies) {
        const [r, g, b] = codes(sky)
        expect(b).toBeGreaterThan(246)
        expect(r).toBeGreaterThan(250)
        expect(r).toBeGreaterThanOrEqual(g)
        expect(g).toBeGreaterThan(b)
        expect(r - b).toBeLessThan(6)
      }
    })

    test('finds its blue again as the eye adapts, and has it from outside', () => {
      const [, blue] = skies as [number[], number[]]
      let last = Number.NEGATIVE_INFINITY
      for (let percent = 0; percent <= 100; percent++) {
        dazzled(percent / 100)
        const [r, , b] = codes(blue)
        expect(b - r).toBeGreaterThan(last)
        // No step on the way.
        if (percent > 0) expect(b - r - last).toBeLessThan(3)
        last = b - r
      }
      for (const [adapted, outside] of [
        [1, 0],
        [0, 1],
      ] as const) {
        dazzled(adapted, outside)
        for (const rgb of [...skies, ...samples])
          expect(ultra({ rgb, whiteBalance })).toEqual(high({ rgb, whiteBalance }))
      }
    })

    test('never darkens as its level grows, so no ring forms around the sun', () => {
      dazzled()
      for (const sky of [...skies, [1, 1, 1], [1, 0.95, 0.9]]) {
        let last = 0
        for (let level = 0.2; level < 12; level *= 1.05) {
          const [r, g, b] = codes(scaled(sky, level))
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
          // Turning from blue to white may cost it a tenth of a code, which nobody sees.
          expect(luma).toBeGreaterThan(last - 0.1)
          last = Math.max(last, luma)
        }
      }
    })

    test('takes nothing from oak, brass, terracotta, a blue cushion or a low sun beside it', () => {
      dazzled()
      const inks = [[0.9, 0.7, 0.5], [0.9, 0.75, 0.4], terracotta, [0.04, 0.1, 0.5], [1, 0.6, 0.3]]
      for (const ink of inks)
        for (const peak of [0.5, 1.5, 3, 6]) {
          const lamp = { rgb: scaled(ink, peak), whiteBalance: [1, 1, 1] }
          expectClose(ultra(lamp), high(lamp))
        }
      // Nor from anything under display white.
      for (const rgb of samples.filter((rgb) => Math.max(...rgb) <= 1))
        expect(ultra({ rgb, whiteBalance })).toEqual(high({ rgb, whiteBalance }))
    })
  })

  test('lets terracotta beside a globe burn towards cream, not salmon pink', () => {
    at(1, 0)
    const wall = { rgb: scaled(terracotta, 1.8), whiteBalance: [1, 1, 1] }
    const share = ([r, g]: number[]) => g! / r!
    // High holds the ratio of the tile itself.
    expect(share(high(wall))).toBeLessThan(0.33)
    expect(share(ultra(wall))).toBeGreaterThan(0.4)
  })

  describe('keeps the highlights of a lit room apart', () => {
    const LAMP = [1, 0.871, 0.687]
    /** White marble and the grey of its veins, under a lamp that lights the marble to `level`. */
    const marble = (level: number) =>
      [
        [0.799, 0.768, 0.701],
        [0.515, 0.462, 0.381],
      ].map((stone) => codes(stone.map((v, i) => (v / 0.799) * LAMP[i]! * level)))
    beforeEach(() => at(1, 0))

    test('from marble at display white up to a globe, which never clips', () => {
      const [wall, near, foot, globe] = [1.5, 2.5, 4, 20].map((peak) =>
        codes(scaled([1, 0.93, 0.83], peak)),
      ) as [number[], number[], number[], number[]]
      expect(wall[0]!).toBeLessThan(241)
      expect(near[0]!).toBeGreaterThan(wall[0]! + 4)
      expect(foot[0]!).toBeGreaterThan(near[0]! + 2)
      expect(globe[0]!).toBeGreaterThan(foot[0]! + 2)
      expect(globe[0]!).toBeLessThan(253)
    })

    test('so marble beside a lamp shows its veins', () => {
      for (const [level, contrast] of [
        [1.5, 12],
        [3, 7],
        [5, 4],
      ] as const) {
        const [field, vein] = marble(level) as [number[], number[]]
        expect(field[1]! - vein[1]!).toBeGreaterThan(contrast)
      }
    })

    test('and stays the cream of its light, not a cold white', () => {
      const [[r, , b]] = marble(1.5) as [[number, number, number]]
      // The marble top in the photo of a real bathroom: 231, 216, 190.
      expect(b / r).toBeGreaterThan(0.8)
      expect(b / r).toBeLessThan(0.89)
    })
  })

  test('burns paler the brighter it gets, so no ring forms around a globe', () => {
    at(1, 0)
    const peaks = Array.from({ length: 60 }, (_, i) => 0.3 * 1.08 ** i)
    for (const rgb of [terracotta, [1, 0.69, 0.35], [1, 0.76, 0.55]]) {
      let paleness = 0
      let brightness = 0
      for (const peak of peaks) {
        const shown = ultra({ rgb: scaled(rgb, peak), whiteBalance: [1, 1, 1] })
        expect(shown[2]! / shown[0]!).toBeGreaterThan(paleness - 1e-6)
        expect(shown[0]!).toBeGreaterThan(brightness - 1e-6)
        paleness = shown[2]! / shown[0]!
        brightness = shown[0]!
      }
    }
  })

  describe('melts the outline of a globe into the wall it hangs on', () => {
    // A bathroom at 01:44: globes 10 cm off a terracotta wall.
    const light = [1.49, 1.2, 0.85]
    /** Night gain of the lamps times the exposure, and what the room itself lights the wall with. */
    const GAIN = 2.21
    const WASH = 4.6
    const poolAt = cpuNode({ away: 'float', light: 'vec3' }, ({ away, light }) => {
      const d2 = away.mul(away).add(0.01)
      return softClampGraze(
        light.mul(lampGraze(d2, float(0.1).div(d2.sqrt()), float(1), vec3(1, 0, 0))),
      )
    })
    const lightAt = (away: number, tile: number[]) => {
      ultraCloseLight.value = 1
      const pool = poolAt({ away, light })
      const wash = light.map((v) => (WASH * v) / light[0]!)
      return tile.map((v, i) => ((GAIN * pool[i]! + wash[i]!) * v) / Math.PI)
    }
    const wallAt = (away: number, tile: number[]) =>
      ultra({ rgb: lightAt(away, tile), whiteBalance: [1, 1, 1] })
    afterEach(() => {
      ultraCloseLight.value = 0
    })
    const tile = [0.42, 0.142, 0.087]
    /** Codes between the globe and the wall `away` from it, in the channel where they differ most. */
    const step = (away: number, mood: number) => {
      at(1, 0, mood)
      const globe = codes([21.5, 19.8, 17.7])
      const wall = codes(lightAt(away, tile))
      return Math.max(...globe.map((v, i) => v - wall[i]!))
    }

    test('without a step at its rim, which the bloom then covers', () => {
      expect(step(0.07, 0)).toBeLessThan(15)
      expect(step(0.1, 0)).toBeLessThan(21)
      // What the rim showed before, and what a room lit low keeps.
      expect(step(0.1, 1)).toBeGreaterThan(100)
    })

    test('and gives the tile its colour back by 45 cm, with no edge on the way', () => {
      const steps = Array.from({ length: 20 }, (_, i) => step(0.07 + i * 0.02, 0))
      expect(steps).toEqual(steps.toSorted((a, b) => a - b))
      // A flat disc of cream would cross most of the range within one of these 2 cm.
      const widest = Math.max(...steps.slice(1).map((v, i) => v - steps[i]!))
      expect(widest).toBeLessThan(0.25 * (steps.at(-1)! - steps[0]!))
      expect(step(0.45, 0) - step(0.45, 1)).toBeGreaterThan(-1)
    })

    test('while a dark green tile stays green beside it', () => {
      const emerald = [0.055, 0.108, 0.059]
      for (const away of [0.07, 0.1, 0.2]) {
        at(1, 0)
        const [r, g, b] = wallAt(away, emerald) as [number, number, number]
        // Under display white, so none of it burns or blooms.
        expect(g).toBeLessThan(1)
        expect(g / r).toBeGreaterThan(1.35)
        expect(g / b).toBeGreaterThan(2)
      }
    })
  })

  test('turns no coloured light to cream', () => {
    for (const rgb of [
      [1, 0.015, 0.015],
      [1, 0.3, 0.45],
      [1, 0.25, 0.02],
      [0.05, 1, 0.1],
      [0.03, 0.12, 1],
    ])
      for (const peak of [1.5, 3, 20]) {
        const lamp = { rgb: scaled(rgb, peak), whiteBalance: [1, 1, 1] }
        at(1, 0, 1)
        const own = ultra(lamp)
        at(1, 0)
        for (const [i, v] of ultra(lamp).entries()) expect(v).toBeCloseTo(own[i]!, 1)
      }
  })

  test.each([
    ['red', [1, 0.015, 0.015], [0, 1, 2]],
    ['blue', [0.03, 0.12, 1], [2, 1, 0]],
  ])('leaves a %s lamp its colour', (_, lamp, [own, second, third]) => {
    at(1, 0)
    const shown = ultra({ rgb: scaled(lamp, 20), whiteBalance: [1, 1, 1] })
    expect(shown[second!]! / shown[own!]!).toBeLessThan(0.35)
    expect(shown[third!]! / shown[own!]!).toBeLessThan(0.15)
  })
})
