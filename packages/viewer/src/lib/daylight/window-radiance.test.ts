import { afterEach, describe, expect, test } from 'bun:test'
import { bloom } from 'three/addons/tsl/display/BloomNode.js'
import { luminance, mat4, vec3, vec4 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { buildGuardedCompositedScene } from '../../components/viewer/composited-scene'
import { cpuNode } from './__tests__/node-cpu'
import { daylightUniforms } from './runtime'
import {
  addBloomLight,
  indoorSkyDirection,
  rollOff,
  windowAdaptation,
  windowGainNode,
  windowGlare,
  windowGlareNode,
  windowGlareShare,
  windowGlow,
  windowInView,
} from './window-radiance'

const { ultraWindowGain, cameraOutside, ultraSkySpread, ultraNightGlow } = daylightUniforms
const legacy = { gain: ultraWindowGain.value, outside: cameraOutside.value }
afterEach(() => {
  ultraWindowGain.value = legacy.gain
  cameraOutside.value = legacy.outside
  ultraSkySpread.value = 0
  ultraNightGlow.value = 0
  windowAdaptation.value = 0
  windowGlare.value = 0
  windowInView.value = 1
})
const day = (outside: number) => {
  ultraWindowGain.value = 2.3
  cameraOutside.value = outside
}
const lum = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!

test('the outdoors is brighter from indoors only, and never below Ultra', () => {
  const gain = cpuNode({}, () => vec3(windowGainNode()))
  for (const outside of [0, 0.4, 1]) {
    cameraOutside.value = outside
    expect(gain({})[0]).toBeCloseTo(1, 12)
  }
  day(0)
  expect(gain({})[0]).toBeCloseTo(2.3, 12)
  day(1)
  expect(gain({})[0]).toBeCloseTo(1, 12)
})

test('that gain leaves as the eye adapts to the window, and stays out of the other tiers', () => {
  const gain = cpuNode({}, () => vec3(windowGainNode()))
  const at = (share: number) => {
    windowAdaptation.value = share
    return gain({})[0]!
  }
  expect(at(1)).toBeCloseTo(1, 12)
  day(0)
  expect([0, 0.5, 1].map((share) => Number(at(share).toFixed(6)))).toEqual([2.3, 1.65, 1])
  day(1)
  expect(at(0.5)).toBeCloseTo(1, 12)
})

test('a window dazzles only who is indoors and not yet used to it, on both processors alike', () => {
  const node = cpuNode({}, () => vec3(windowGlareNode()))
  const at = (glare: number, outside: number, adapted: number, inView = 1) => {
    windowGlare.value = glare
    windowInView.value = inView
    cameraOutside.value = outside
    windowAdaptation.value = adapted
    expect(node({})[0]).toBeCloseTo(windowGlareShare(), 12)
    return windowGlareShare()
  }
  expect([at(0, 0, 0), at(1, 1, 0), at(1, 0, 1)]).toEqual([0, 0, 0])
  expect([at(1, 0, 0), at(1, 0, 0.5), at(0.5, 0, 0)]).toEqual([1, 0.5, 0.5])
  // Partly in view, or in a room almost as bright as the outdoors, there is less that dazzles.
  expect([at(1, 0, 0, 0.5), at(1, 0, 0.5, 0.5), at(1, 0, 0.6, 0.5), at(1, 0, 0, 0)]).toEqual([
    0.5, 0, 0, 0,
  ])
})

describe('the sky a glaze indoors mirrors', () => {
  const lookup = cpuNode({ direction: 'vec3' }, ({ direction }) => indoorSkyDirection(direction))
  const ray = (degrees: number) => {
    const angle = (degrees * Math.PI) / 180
    return [Math.cos(angle), Math.sin(angle), 0]
  }
  const height = (degrees: number) => {
    const [x, y] = lookup({ direction: ray(degrees) })
    return (Math.atan2(y!, x!) * 180) / Math.PI
  }

  test('is where the reflection points from outside, below Ultra and under a low sun', () => {
    for (const [spread, outside] of [
      [0, 0],
      [1, 1],
    ] as const) {
      ultraSkySpread.value = spread
      cameraOutside.value = outside
      for (const degrees of [-20, 0, 5, 40, 89]) expect(height(degrees)).toBeCloseTo(degrees, 8)
    }
  })

  test('reaches the clouds and spreads tilted tiles, without folding the sky', () => {
    ultraSkySpread.value = 1
    cameraOutside.value = 0
    expect(height(0)).toBeGreaterThan(12)
    expect(height(3) - height(0)).toBeGreaterThan(3 * 1.4)
    let last = Number.NEGATIVE_INFINITY
    for (let degrees = -89; degrees <= 89; degrees++) {
      expect(height(degrees)).toBeGreaterThan(last)
      last = height(degrees)
    }
    expect(height(90)).toBeCloseTo(90, 6)
  })
})

describe('the light a window gives the bloom', () => {
  // A room at 12:18: its recorded exposure, and the sky a little above the horizon.
  const noon = 1 / 4.717
  const SKY = [0.6, 0.64, 0.67]
  const glow = cpuNode({ coverage: 'float', seen: 'vec3' }, ({ coverage, seen }) =>
    windowGlow({
      coverage,
      direction: vec3(0, 0, -1),
      sky: () => seen,
      exposureInverse: vec3(noon).x,
    }),
  )
  const shown = (seen: number[], coverage = 0) =>
    glow({ coverage, seen }).map((channel) => channel / noon)

  test('is up to 3 times display white, and a warm white where the sky burns out', () => {
    day(0)
    expect(lum(shown(SKY))).toBeGreaterThan(2.7)
    expect(lum(shown([500, 500, 500]))).toBeLessThanOrEqual(3)
    const [r, g, b] = shown(SKY)
    expect(SKY[2]!).toBeGreaterThan(SKY[0]!)
    expect(r!).toBeGreaterThan(g!)
    expect(g!).toBeGreaterThan(b!)
  })

  test('is nothing where the sky is dim, behind furniture and from outside', () => {
    day(0)
    expect(shown(Array(3).fill((1.1 * noon) / 2.3))).toEqual([0, 0, 0])
    expect(shown([5, 5, 5], 1)).toEqual([0, 0, 0])
    day(1)
    expect(shown([5, 5, 5])).toEqual([0, 0, 0])
  })

  test('keeps the colour of a sky just past display white', () => {
    day(0)
    const sunset = [0.2, 0.135, 0.12]
    const [r, g, b] = shown(sunset)
    expect(g! / r!).toBeCloseTo(sunset[1]! / sunset[0]!, 1)
    expect(b! / r!).toBeCloseTo(sunset[2]! / sunset[0]!, 1)
  })

  test('is nothing once the eye has adapted, or the sun has set', () => {
    day(0)
    expect(lum(shown(SKY))).toBeGreaterThan(0)
    // 1° below the horizon and lower. Dusk rooms gain sky, so its level alone would pass.
    for (const night of [0.26, 0.92, 1]) {
      ultraNightGlow.value = night
      expect(shown(SKY)).toEqual([0, 0, 0])
    }
    ultraNightGlow.value = 0
    windowAdaptation.value = 1
    const adapted = 2 ** 2.16
    expect(shown(SKY.map((channel) => channel / adapted))).toEqual([0, 0, 0])
  })

  test('joins the halo after its threshold, which still holds back the room', () => {
    const node = bloom(vec4(0))
    addBloomLight(node, vec3(0.2))
    const { highPassFn } = node as unknown as {
      highPassFn: (inputs: Record<string, Node>) => Node<'vec4'>
    }
    const passed = cpuNode(
      { rgb: 'vec3' },
      ({ rgb }) =>
        highPassFn({ input: vec4(rgb, 1), threshold: vec3(1).x, smoothWidth: vec3(0.5).x }).xyz,
    )
    expect(passed({ rgb: [0.9, 0.9, 0.9] })).toEqual([0.2, 0.2, 0.2])
    expect(passed({ rgb: [4, 4, 4] })[0]).toBeCloseTo(4.2, 10)
  })

  test('is the most a frosted pane or a patch of sun gives it while the window dazzles', () => {
    const node = bloom(vec4(0))
    addBloomLight(node, vec3(0))
    const { highPassFn } = node as unknown as {
      highPassFn: (inputs: Record<string, Node>) => Node<'vec4'>
    }
    const passed = cpuNode(
      { rgb: 'vec3' },
      ({ rgb }) =>
        highPassFn({ input: vec4(rgb, 1), threshold: vec3(1).x, smoothWidth: vec3(0.5).x }).xyz,
    )
    // What the high pass drops stays dropped, and near display white nothing is held back.
    const levels = [0, 0.9, 1.6, 7, 40].map((level) => ({ rgb: [level, level, level] }))
    const free = levels.map((level) => passed(level)[0]!)
    expect(free).toEqual([0, 0, 1.6, 7, 40])
    windowGlare.value = 1
    windowInView.value = 1
    cameraOutside.value = 0
    const held = levels.map((level) => passed(level)[0]!)
    expect(held.slice(0, 2)).toEqual([0, 0])
    expect(held[2]!).toBeGreaterThan(1.55)
    expect(held[3]!).toBeGreaterThan(2.9)
    expect(held[4]!).toBeLessThanOrEqual(3)
    cameraOutside.value = 1
    expect(levels.map((level) => passed(level)[0]!)).toEqual(free)
  })

  test('keeps the hue of the sky and leaves dim light as it is', () => {
    const roll = cpuNode({ rgb: 'vec3' }, ({ rgb }) => rollOff(rgb, luminance(vec3(1))))
    const [r, g, b] = roll({ rgb: [2, 4, 8] })
    expect([g! / r!, b! / r!].map((x) => Number(x.toFixed(6)))).toEqual([2, 4])
    expect(roll({ rgb: [0.1, 0.1, 0.1] })[0]).toBeCloseTo(0.1, 5)
  })
})

describe('the sky behind a see-through surface', () => {
  const SKY = [0.5, 0.6, 0.8]
  const composite = (premultiplied: boolean, glow?: number) =>
    cpuNode(
      { rgb: 'vec3', alpha: 'float' },
      ({ rgb, alpha }) =>
        buildGuardedCompositedScene({
          contentAlpha: alpha,
          sceneRgb: rgb,
          scenePassDepth: { sample: () => vec4(1) },
          camProjInv: mat4(),
          camWorld: mat4(),
          atmosphere: { skyRadiance: () => vec3(0.5, 0.6, 0.8) },
          backdropUniforms: { background: vec3(0), haze: vec3(0), sky: vec3(0), skyDeep: vec3(0) },
          graded: false,
          gradeRgb: (color) => color,
          transparentBackground: false,
          premultiplied,
          glow: glow === undefined ? undefined : vec3(glow),
        }).composited,
    )
  const close = (actual: number[], expected: number[]) =>
    expected.forEach((value, i) => {
      expect(actual[i]).toBeCloseTo(value, 10)
    })

  test('Ultra lays a colour the pass has already weighted over it once, High as before', () => {
    // What blending `[0.2, 0.1, 0.4]` at 25 % over a clear target leaves in the pass.
    const pixel = { rgb: [0.05, 0.025, 0.1], alpha: 0.25 }
    close(
      composite(true)(pixel),
      SKY.map((sky, i) => sky * 0.75 + pixel.rgb[i]!),
    )
    close(
      composite(false)(pixel),
      SKY.map((sky, i) => sky * 0.75 + pixel.rgb[i]! * 0.25),
    )
  })

  test('nothing the passes left on an empty pixel shows, and an opaque one hides the sky', () => {
    for (const premultiplied of [true, false]) {
      close(composite(premultiplied)({ rgb: [1, 1, 1], alpha: 0 }), SKY)
      close(composite(premultiplied)({ rgb: [0.3, 0.2, 0.1], alpha: 1 }), [0.3, 0.2, 0.1])
    }
  })

  test('from indoors the sky and its halo are brighter in Ultra, and the scene is not', () => {
    day(0)
    close(
      composite(true, 0.1)({ rgb: [0, 0, 0], alpha: 0 }),
      SKY.map((sky) => sky * 2.3 + 0.1),
    )
    close(composite(true, 0.1)({ rgb: [0.3, 0.2, 0.1], alpha: 1 }), [0.3, 0.2, 0.1])
    close(composite(false)({ rgb: [0, 0, 0], alpha: 0 }), SKY)
    day(1)
    close(composite(true, 0.1)({ rgb: [0, 0, 0], alpha: 0 }), SKY)
  })
})
