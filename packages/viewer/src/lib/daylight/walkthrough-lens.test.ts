import { afterEach, describe, expect, test } from 'bun:test'
import { OrthographicCamera, PerspectiveCamera, RenderTarget, Scene, Texture, Vector2 } from 'three'
import { Fn, If, int, mix, screenUV, texture, uniform, vec2, vec4 } from 'three/tsl'
import { PassNode } from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { buildFragment, cpuPass } from './__tests__/node-cpu'
import { rcasSharpen } from './rcas-sharpen'
import { LENS_K1, LENS_K2, LENS_RAMP, lensShift, WalkthroughLens } from './walkthrough-lens'

const SIZES: Record<string, [number, number]> = {
  '16:9': [1920, 1080],
  '21:9': [2520, 1080],
  '4:3': [1440, 1080],
  '1:1': [1080, 1080],
  '9:16': [1080, 1920],
}

/** Where the shipped shader reads the picture, for a pixel. */
function reads([width, height]: [number, number], strength = 1) {
  const uv = screenUV.add(lensShift(screenUV, uniform(strength)))
  const run = cpuPass(vec4(uv, 0, 1), [width, height], new Map())
  return (x: number, y: number) => run(x, y).slice(0, 2) as [number, number]
}
const at = ([width, height]: [number, number], x: number, y: number) => [
  (x + 0.5) / width,
  (y + 0.5) / height,
]
/** Pixels along the border of a frame, corners included, and a grid inside it. */
function* pixels([width, height]: [number, number]) {
  for (let i = 0; i <= 24; i++)
    for (let j = 0; j <= 24; j++)
      yield [Math.round((i / 24) * (width - 1)), Math.round((j / 24) * (height - 1))] as const
}

describe('the curve', () => {
  test.each(Object.entries(SIZES))('keeps every read inside a %s frame', (_, size) => {
    const half = size.map((v) => 0.5 / v)
    // The whole ramp, not only its end.
    for (const strength of [0.01, 0.5, 1]) {
      const read = reads(size, strength)
      for (const [x, y] of pixels(size)) {
        const uv = read(x, y)
        const own = at(size, x, y)
        // Inside the outer texel centres: the four texels of a bilinear read are the picture's own.
        for (const [i, v] of uv.entries()) {
          expect(v).toBeGreaterThanOrEqual(half[i]! - 1e-12)
          expect(v).toBeLessThanOrEqual(1 - half[i]! + 1e-12)
          expect(Math.abs(v - 0.5)).toBeLessThanOrEqual(Math.abs(own[i]! - 0.5) + 1e-12)
        }
      }
    }
  })

  test('never folds: along a ray, a pixel farther out reads farther out', () => {
    // What makes that and the frame hold for every size, and not only for those above.
    expect(LENS_K1).toBeLessThanOrEqual(0)
    expect(LENS_K2).toBeLessThanOrEqual(0)
    const size = SIZES['1:1']!
    const read = reads(size)
    let before = 0
    for (let x = size[0] / 2; x < size[0]; x++) {
      const [u] = read(x, x)
      expect(u).toBeGreaterThan(before)
      before = u
    }
  })

  test.each(Object.entries(SIZES))('is subtle, centred and symmetric in %s', (_, size) => {
    const [width, height] = size
    const read = reads(size)
    const diagonal = Math.hypot(width, height) / 2
    const moved = (x: number, y: number) => {
      const [u, v] = read(x, y)
      const [u0, v0] = at(size, x, y)
      return Math.hypot((u - u0!) * width, (v - v0!) * height) / diagonal
    }
    // The centre of an even frame is the corner of four pixels.
    const middle = [read(width / 2 - 1, height / 2 - 1), read(width / 2, height / 2)]
    for (const i of [0, 1]) expect((middle[0]![i]! + middle[1]![i]!) / 2).toBeCloseTo(0.5, 12)
    // The corners hold still: the pixels there and in the middle stand half a pixel away from both.
    for (const [x, y] of [[width / 2, height / 2] as const, [0, 0] as const])
      expect(moved(x, y) * diagonal).toBeLessThan(0.15)
    // No pixel moves by 3 % of the half-diagonal.
    let most = 0
    for (const [x, y] of pixels(size)) {
      most = Math.max(most, moved(x, y))
      const [u, v] = read(x, y)
      const [u1, v1] = read(width - 1 - x, height - 1 - y)
      expect(u + u1).toBeCloseTo(1, 12)
      expect(v + v1).toBeCloseTo(1, 12)
    }
    expect(most).toBeGreaterThan(0.02)
    expect(most).toBeLessThan(0.03)
  })

  test('is a barrel of a wide angle, and no fish-eye: straight lines bow outwards, more so near the edge', () => {
    const [width, height] = SIZES['16:9']!
    const read = reads([width, height])
    expect(LENS_K1 + LENS_K2).toBeLessThanOrEqual(-0.055)
    expect(LENS_K1 + LENS_K2).toBeGreaterThanOrEqual(-0.068)
    /** Where the picture shows, in the row `y`, the upright that stands at `u`. */
    const upright = (u: number, y: number) => {
      let [lo, hi] = [0, width - 1]
      while (hi - lo > 1e-6) {
        const mid = (lo + hi) / 2
        if (read(mid, y)[0] < u) lo = mid
        else hi = mid
      }
      return lo / width
    }
    /** Outward bow of an upright, in heights of the picture. */
    const bow = (u: number) =>
      ((upright(u, height / 2) - upright(u, 0)) * Math.sign(u - 0.5) * width) / height
    expect(bow(0.95)).toBeGreaterThan(bow(0.75))
    expect(bow(0.75)).toBeGreaterThan(bow(0.55))
    expect(bow(0.55)).toBeGreaterThan(0)
    // 11 px of a picture of 900 near its side, and hardly anything in the middle.
    expect(bow(0.95)).toBeGreaterThan(0.01)
    expect(bow(0.95)).toBeLessThan(0.014)
    expect(bow(0.55)).toBeLessThan(0.002)
    // The top edge at its middle reads 4.6 % of the half-height below the frame's own edge.
    expect((read(width / 2, 0)[1] - 0.5 / height) * 2).toBeCloseTo(0.0456, 3)
  })

  test('is the very same coordinate without strength', () => {
    for (const size of Object.values(SIZES)) {
      const read = reads(size, 0)
      for (const [x, y] of pixels(size)) expect(read(x, y)).toEqual(at(size, x, y) as never)
    }
  })
})

describe('the picture', () => {
  /** Where a pixel of `picture` reads its target and an ordinary texture, seen through the lens. */
  function seen(size: [number, number], strength: number) {
    const lens = new WalkthroughLens()
    lens.strength.value = strength
    const target = new RenderTarget(1, 1)
    const map = new Texture()
    const own = texture(target.texture, screenUV, int(0))
    const picture = vec4(own.rg, texture(map, screenUV, int(0)).rg)
    const coordinate = { sample: ([u, v]: number[]) => [u!, v!, 0, 1] }
    return cpuPass(
      lens.bend(picture),
      size,
      new Map([
        [target.texture, coordinate],
        [map, coordinate],
      ]),
    )
  }

  test('reads its own texels without the lens, and the bent ones with it', () => {
    for (const size of Object.values(SIZES)) {
      const [straight, bent, read] = [seen(size, 0), seen(size, 1), reads(size)]
      for (const [x, y] of pixels(size)) {
        const uv = at(size, x, y)
        expect(straight(x, y)).toEqual([...uv, ...uv])
        // A texture that is no rendered picture stays where it is.
        expect(bent(x, y)).toEqual([...read(x, y), ...uv])
      }
    }
  })

  test('takes its overlay along, which is read behind a condition', () => {
    const size: [number, number] = [1600, 900]
    const [scene, over] = [new RenderTarget(1, 1), new RenderTarget(1, 1)]
    const overlay = texture(over.texture, screenUV, int(0))
    const composite = Fn(() => {
      const color = texture(scene.texture, screenUV, int(0)).rgb.toVar()
      If(overlay.a.greaterThan(0), () => {
        color.assign(mix(color, overlay.rgb, overlay.a))
      })
      return vec4(color, 1)
    })
    const lens = new WalkthroughLens()
    for (const strength of [0, 1]) {
      lens.strength.value = strength
      const read = reads(size, strength)
      // An overlay at the right edge, drawn over a scene that holds its own coordinate.
      const run = cpuPass(
        lens.bend(composite()),
        size,
        new Map([
          [scene.texture, { sample: ([u, v]: number[]) => [u!, v!, 0, 1] }],
          [over.texture, { sample: ([u, v]: number[]) => [u!, v!, 1, u! > 0.9 ? 1 : 0] }],
        ]),
      )
      for (const [x, y] of pixels(size)) {
        const [u, v] = strength ? read(x, y) : (at(size, x, y) as [number, number])
        const seen = run(x, y)
        if (!strength) expect(seen).toEqual([u, v, u > 0.9 ? 1 : 0, 1])
        for (const [i, value] of [u, v, u > 0.9 ? 1 : 0].entries())
          expect(seen[i]).toBeCloseTo(value, 12)
      }
    }
  })

  test('is sharpened with neighbours of the bent pixel, one texel away from it', () => {
    const size: [number, number] = [1600, 900]
    const target = new RenderTarget(1, 1)
    const source = texture(target.texture, screenUV, int(0))
    const lens = new WalkthroughLens()
    const sharp = rcasSharpen(source.rgb, source, vec2(1 / 1600, 1 / 900), uniform(1))
    const taps: number[][] = []
    const sample = ([u, v]: number[]) => {
      taps.push([u!, v!])
      return [0.2, 0.2, 0.2, 1]
    }
    for (const strength of [0, 1]) {
      lens.strength.value = strength
      const bent = cpuPass(lens.bend(vec4(sharp, 1)), size, new Map([[target.texture, { sample }]]))
      const read = reads(size, strength)
      for (const [x, y] of [[1590, 40] as const, [700, 890] as const]) {
        taps.length = 0
        bent(x, y)
        const [u, v] = read(x, y)
        const offsets = taps.map(([a, b]) => [
          Math.round((a! - u) * 1600 * 1e6) / 1e6 + 0,
          Math.round((b! - v) * 900 * 1e6) / 1e6 + 0,
        ])
        expect(offsets.sort()).toEqual(
          [
            [0, 0],
            [0, 1],
            [0, -1],
            [1, 0],
            [-1, 0],
          ].sort(),
        )
      }
    }
  })

  test('takes no pass, texture, sampler or read of its own', () => {
    const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
    const source = pass.getTextureNode('output')
    const texel = uniform(new Vector2(1, 1))
    const sharp = vec4(rcasSharpen(source.rgb, source, texel, uniform(0)), 1)
    const plain = buildFragment(sharp).fragmentShader
    const bent = buildFragment(new WalkthroughLens().bend(sharp)).fragmentShader
    for (const use of [/textureSample\(/g, /textureSampleLevel\(/g, /: texture_2d</g, /: sampler/g])
      expect(bent.match(use)?.length).toBe(plain.match(use)!.length)
    pass.dispose()
  })
})

describe('the walkthrough', () => {
  const initial = useViewer.getState()
  afterEach(() => useViewer.setState(initial, true))
  const camera = new PerspectiveCamera()
  const FRAME = 1 / 60
  function ultra() {
    useViewer.setState({ renderQuality: 'ultra', transparentBackground: false, debugAov: 'beauty' })
    const lens = new WalkthroughLens()
    const step = (
      dt = FRAME,
      capture = false,
      eye: PerspectiveCamera | OrthographicCamera = camera,
    ) => lens.advance(useViewer.getState(), eye, dt, capture)
    return { lens, step, strength: () => lens.strength.value }
  }
  const settle = (step: () => boolean) => {
    for (let i = 0; i < 60; i++) step()
  }

  test('brings the lens in and out over a quarter of a second, without a jump', () => {
    const { step, strength } = ultra()
    expect(step()).toBe(false)
    expect(strength()).toBe(0)
    const run = () => {
      const values = [strength()]
      let frames = 1
      while (step()) {
        values.push(strength())
        frames++
      }
      values.push(strength())
      expect(frames * FRAME).toBeGreaterThanOrEqual(LENS_RAMP - 1e-9)
      expect(frames * FRAME).toBeLessThanOrEqual(LENS_RAMP + 2 * FRAME)
      const steps = values.slice(1).map((v, i) => v - values[i]!)
      for (const change of steps) expect(Math.abs(change)).toBeLessThan(0.11)
      // Every step goes the same way, slow at both ends.
      expect(new Set(steps.map(Math.sign).filter(Boolean)).size).toBe(1)
      expect(Math.abs(steps[0]!)).toBeLessThan(0.015)
      expect(Math.abs(steps.at(-1)!)).toBeLessThan(0.015)
    }
    useViewer.getState().enterWalkthrough('walk')
    run()
    expect(strength()).toBe(1)
    // Out of the car and back into it, the lens stays on.
    useViewer.getState().enterWalkthrough('drive')
    expect(step()).toBe(false)
    expect(strength()).toBe(1)
    useViewer.getState().setWalkthroughMode(false)
    run()
    expect(strength()).toBe(0)
    expect(step()).toBe(false)
  })

  test.each(['high', 'ultra'] as const)('is on in %s', (renderQuality) => {
    const { step, strength } = ultra()
    useViewer.setState({ renderQuality })
    useViewer.getState().enterWalkthrough('walk')
    settle(step)
    expect(strength()).toBe(1)
  })

  test('is on at the wheel too', () => {
    const { step, strength } = ultra()
    useViewer.getState().enterWalkthrough('drive')
    settle(step)
    expect(strength()).toBe(1)
    expect(step(FRAME, true)).toBe(false)
    expect(strength()).toBe(0)
  })

  test('starts at the current strength when it is left half way, and a stall skips no ramp', () => {
    const { step, strength } = ultra()
    useViewer.getState().setWalkthroughMode(true)
    expect(step(5)).toBe(true)
    const half = strength()
    expect(half).toBeGreaterThan(0)
    expect(half).toBeLessThan(0.5)
    useViewer.getState().setWalkthroughMode(false)
    step()
    expect(strength()).toBeLessThan(half)
    expect(strength()).toBeGreaterThan(half - 0.11)
  })

  test('is exactly off in every other view', () => {
    const off: [string, () => void][] = [
      ['orbit', () => useViewer.getState().setWalkthroughMode(false)],
      ['drone', () => useViewer.getState().enterWalkthrough('drone')],
      ['medium', () => useViewer.setState({ walkthroughMode: true, renderQuality: 'medium' })],
      ['low', () => useViewer.setState({ walkthroughMode: true, renderQuality: 'low' })],
      ['cut-out', () => useViewer.setState({ walkthroughMode: true, transparentBackground: true })],
      ['diagnostic', () => useViewer.setState({ walkthroughMode: true, debugAov: 'ao' })],
    ]
    for (const [name, enter] of off) {
      const { step, strength } = ultra()
      enter()
      settle(step)
      expect([name, strength()]).toEqual([name, 0])
      useViewer.setState(initial, true)
    }
  })

  test('leaves an orthographic view and a capture at once, and comes back as it was', () => {
    const { step, strength } = ultra()
    useViewer.getState().enterWalkthrough('walk')
    settle(step)
    expect(strength()).toBe(1)
    expect(step(FRAME, true)).toBe(false)
    expect(strength()).toBe(0)
    step()
    expect(strength()).toBe(1)
    step(FRAME, false, new OrthographicCamera())
    expect(strength()).toBe(0)
  })
})
