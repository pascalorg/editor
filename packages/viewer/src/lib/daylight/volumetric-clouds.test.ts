import { afterEach, describe, expect, test } from 'bun:test'
import { Color, Matrix4, PerspectiveCamera, Vector3 } from 'three'
import { float, mix, uniform, vec2, vec3, vec4 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { buildFragment, cpuNode, cpuPass } from './__tests__/node-cpu'
import {
  driveHorizon,
  horizonAerialFade,
  horizonFogRange,
  horizonHeading,
  smoothHorizonSky,
  smoothHorizonSkyCpu,
} from './atmospheric-horizon'
import { cloudDeckFor, cloudField, meanDensity } from './cloud-field'
import {
  cloudFlash,
  driftClouds,
  layerSpan,
  lightClouds,
  marchClouds,
  stillNoise,
  volumetricClouds,
} from './volumetric-clouds'

const TOWER = 321
const DECK = { base: 220, top: 420 }
const NOWHERE = 1e7

function deck(cover: number, { base, top } = DECK) {
  cloudField.base.value = base
  cloudField.top.value = top
  cloudField.cover.value = cover
}

function light(elevation: number, options: { cover?: number; through?: number } = {}) {
  const angle = (elevation * Math.PI) / 180
  const night = elevation < -7 ? 1 : 0
  lightClouds({
    sun: { direction: new Vector3(Math.cos(angle), Math.sin(angle), 0), elevation, night },
    sunColor: elevation > 15 ? new Color(1, 0.97, 0.9) : new Color(1, 0.55, 0.25),
    top: night ? new Color(0.002, 0.004, 0.02) : new Color(0.08, 0.22, 0.48),
    horizon: night ? new Color(0.01, 0.015, 0.04) : new Color(0.66, 0.76, 0.8),
    glow: night ? new Color(0.01, 0.015, 0.04) : new Color(1, 0.4, 0.1),
    cover: 0.8,
    ...options,
  })
}

afterEach(() => {
  cloudField.cover.value = 0
  cloudField.drawn.value = 0
  cloudField.drift.value.set(0, 0, 0)
  cloudFlash.lightningIntensity.value = 0
  driveHorizon({ y: 0 }, 6000, false)
})

const along = (x: number, y: number, z: number) => new Vector3(x, y, z).normalize().toArray()
/** A ray fan that meets clouds and gaps alike. */
const fan = (climb: number) =>
  Array.from({ length: 12 }, (_, i) => along(Math.cos(i * 0.52), climb, Math.sin(i * 0.52)))

const marched = cpuNode(
  { eye: 'vec3', direction: 'vec3', reach: 'float' },
  ({ eye, direction, reach }) => {
    const cloud = marchClouds({ eye, direction, reach, jitter: float(0.5), haze: vec3(0.5) })
    return vec3(cloud.a, cloud.r, cloud.b)
  },
)
const hidden = (eye: number[], direction: number[], reach = NOWHERE) =>
  marched({ eye, direction, reach })[0]!

describe('where a ray meets the layer', () => {
  const span = cpuNode({ y: 'float', climb: 'float' }, ({ y, climb }) => {
    const { enter, leave } = layerSpan(y, climb)
    return vec3(enter, leave, 0)
  })

  test.each([
    ['from below, straight up', 1.6, 1, 218.4, 418.4],
    ['from below, at 30 degrees', 20, 0.5, 400, 800],
    ['from inside, up', 300, 1, 0, 120],
    ['from inside, down', 300, -1, 0, 80],
    ['from above, straight down', 480, -1, 60, 260],
    ['from above, at 30 degrees', 480, -0.5, 120, 520],
  ])('%s', (_, y, climb, enter, leave) => {
    deck(0.8)
    const [from, to] = span({ y, climb })
    expect(from).toBeCloseTo(enter, 3)
    expect(to).toBeCloseTo(leave, 3)
  })

  test('not at all when it looks away, or level from outside', () => {
    deck(0.8)
    for (const [y, climb] of [
      [1.6, -0.3],
      [480, 0.3],
    ] as const) {
      const [enter, leave] = span({ y, climb }) as [number, number]
      expect(leave).toBeLessThan(enter)
      for (const direction of fan(climb)) expect(hidden([0, y, 0], direction)).toBe(0)
    }
    for (const y of [1.6, 480])
      for (const direction of fan(0)) expect(hidden([0, y, 0], direction)).toBe(0)
  })
})

describe('what stands in front of the clouds', () => {
  test('a wall in the room, or anything under the layer, hides them all', () => {
    deck(1)
    for (const direction of fan(1.5)) {
      expect(hidden([0, 1.6, 0], direction, 4)).toBe(0)
      expect(hidden([0, 1.6, 0], direction, 200)).toBe(0)
      expect(hidden([0, 1.6, 0], direction)).toBeGreaterThan(0.9)
    }
  })

  test('a spire 120 m away in the clouds ends the ray there', () => {
    deck(0.45)
    const eye = [0, 300, 0]
    for (const direction of fan(0)) {
      const reaches = [1, 30, 60, 120, 240, NOWHERE].map((reach) => hidden(eye, direction, reach))
      for (const [i, share] of reaches.slice(1).entries())
        expect(share).toBeGreaterThanOrEqual(reaches[i]! - 1e-6)
    }
    const open = fan(0).map((direction) => hidden(eye, direction))
    const spire = fan(0).map((direction) => hidden(eye, direction, 120))
    // Most of what the open rays meet stands behind it.
    expect(open.filter((share) => share > 0.9).length).toBeGreaterThan(6)
    expect(spire.filter((share, i) => share < open[i]! - 0.5).length).toBeGreaterThan(6)
  })

  test('surfaces in a cloud sink into it without a line', () => {
    deck(1)
    const direction = along(0.3, -1, 0.1)
    let last = hidden([0, 480, 0], direction, 60)
    for (let reach = 60; reach <= 200; reach += 1) {
      const now = hidden([0, 480, 0], direction, reach)
      expect(Math.abs(now - last)).toBeLessThan(0.07)
      last = now
    }
    expect(last).toBeGreaterThan(0.9)
  })
})

describe('the clouds', () => {
  test('cover more of the sky with the weather, and none of it when it is clear', () => {
    const shares = [0, 0.45, 0.7, 1].map((cover) => {
      deck(cover)
      const all = [0.6, 1, 2].flatMap((climb) => fan(climb).map((d) => hidden([0, 1.6, 0], d)))
      return all.reduce((sum, share) => sum + share, 0) / all.length
    })
    expect(shares[0]).toBeLessThan(0.01)
    expect(shares[1]).toBeGreaterThan(0.1)
    expect(shares[2]).toBeGreaterThan(shares[1]!)
    expect(shares[3]).toBeGreaterThan(0.95)
  })

  test('are finite from everywhere, straight up and down included', () => {
    deck(0.7)
    light(38)
    for (const y of [0, 1.6, 219.99, 220, 300, 420, 480, 2000])
      for (const direction of [[0, 1, 0], [0, -1, 0], [1, 0, 0], along(1, 1e-5, 0), ...fan(-0.2)])
        for (const value of marched({ eye: [0, y, 0], direction, reach: NOWHERE })) {
          expect(Number.isFinite(value)).toBe(true)
          expect(value).toBeGreaterThanOrEqual(0)
        }
  })

  test('hold still for a camera that rises towards them, and away from them', () => {
    light(38)
    deck(0.45)
    const seen = (y: number, direction: number[]) => {
      const [share, red] = marched({ eye: [0, y, 0], direction, reach: NOWHERE })
      return share! * red!
    }
    for (const [y, climb] of [
      [160, 0.12],
      [480, -0.12],
    ] as const) {
      const rays = [climb, climb * 1.3, climb * 1.7, climb * 2.2].flatMap(fan)
      const moved = rays.map((ray) => Math.abs(seen(y + 0.5, ray) - seen(y, ray)))
      // Steps that slide as the camera climbs triple this.
      expect(moved.reduce((sum, change) => sum + change, 0) / rays.length).toBeLessThan(0.016)
    }
  })

  test('have faded out before their far end, so it draws no edge', () => {
    deck(1)
    const at = (distance: number) => hidden([0, 480, 0], along(distance, -60, 0))
    let last = at(3000)
    expect(last).toBeGreaterThan(0.95)
    for (let distance = 3000; distance < 11_500; distance += 50) {
      const now = at(distance)
      // A cut would drop all of it at once.
      expect(Math.abs(now - last)).toBeLessThan(0.25)
      last = now
    }
    expect(last).toBe(0)
  })

  test('are bright by day, warm at golden hour, faint at night and slate in a storm', () => {
    const seen = (elevation: number, through?: number) => {
      light(elevation, { cover: 1, through })
      deck(1)
      const [, red, blue] = marched({
        eye: [0, 480, 0],
        direction: along(0.2, -1, 0.1),
        reach: NOWHERE,
      })
      return { red: red!, blue: blue! }
    }
    const [day, golden, night, storm] = [seen(45), seen(5), seen(-18), seen(45, 0.3)]
    expect(day.red / day.blue).toBeWithin(0.8, 1.25)
    expect(golden.red / golden.blue).toBeGreaterThan(1.35 * (day.red / day.blue))
    expect(night.red).toBeLessThan(0.1 * day.red)
    expect(night.blue).toBeGreaterThan(night.red)
    expect(storm.red).toBeLessThan(0.65 * day.red)
    expect(storm.red / storm.blue).toBeLessThan(day.red / day.blue)
  })

  test('stay far over a house, and let a tower through', () => {
    expect(cloudDeckFor(10).base).toBeGreaterThan(500)
    const { base, top } = cloudDeckFor(TOWER)
    expect(base).toBeWithin(100, TOWER)
    expect(top).toBeWithin(TOWER, 450)
    driftClouds(2, TOWER)
    expect(cloudField.base.value).toBe(base)
    expect(cloudField.top.value).toBe(top)
    expect(cloudField.drift.value.x).toBeCloseTo(12)
  })

  test('have the density of a stretch right, whatever its length', () => {
    const mean = cpuNode({ from: 'float', to: 'float' }, ({ from, to }) =>
      vec3(meanDensity(from, to)),
    )
    for (const [from, to] of [
      [-1, -0.2],
      [-0.5, 0.7],
      [0.9, -0.1],
      [0.05, 0.15],
      [0.1, 0.1],
      [1, 2],
    ] as const) {
      let sum = 0
      for (let i = 0; i < 2000; i++)
        sum += Math.min(1, Math.max(0, (from + ((to - from) * (i + 0.5)) / 2000) / 0.22))
      expect(mean({ from, to })[0]).toBeCloseTo(sum / 2000, 3)
    }
  })

  test('light up around a flash inside them, from all sides, and only while it lasts', () => {
    light(-18)
    deck(1)
    const strike = (level: number, at = [0, 270, -400]) => {
      cloudFlash.lightningPos.value.set(...(at as [number, number, number]))
      cloudFlash.lightningColor.value.setRGB(0.6, 0.8, 1)
      cloudFlash.lightningIntensity.value = level
    }
    const seen = (direction: number[], eye = [0, 2, 0]) =>
      marched({ eye, direction, reach: NOWHERE }) as [number, number, number]
    const [towards, aside, behind] = [
      along(0, 250, -400),
      along(500, 250, -400),
      along(0, 250, 400),
    ]
    const dark = [towards, aside, behind].map((ray) => seen(ray))
    // At 0 neither the place nor the colour of the last flash matters.
    strike(0, [30, 260, -90])
    expect([towards, aside, behind].map((ray) => seen(ray))).toEqual(dark)

    strike(4)
    const lit = [towards, aside, behind].map((ray) => seen(ray))
    const gained = lit.map((colour, i) => colour[1] - dark[i]![1])
    expect(gained[0]).toBeGreaterThan(5 * Math.max(...dark.map((colour) => colour[1])))
    expect(gained[0]).toBeGreaterThan(3 * gained[1]!)
    expect(gained[1]).toBeGreaterThan(gained[2]!)
    expect(gained[2]).toBeGreaterThan(0)
    // It is light, not more cloud, and it has the colour of the flash.
    lit.forEach((colour, i) => {
      expect(colour[0]).toBeCloseTo(dark[i]![0], 6)
      expect(colour[2]).toBeGreaterThan(colour[1])
    })
    // Twice the flash is twice the light, and it is seen from over the clouds as well.
    strike(8)
    expect(seen(towards)[1] - dark[0]![1]).toBeCloseTo(2 * gained[0]!, 4)
    const above: [number[], number[]] = [along(0, -230, -400), [0, 500, 0]]
    const over = seen(...above)[1]
    strike(0)
    expect(over).toBeGreaterThan(4 * seen(...above)[1])
  })

  test('are read with a noise that has no diagonals', () => {
    const noise = cpuNode({ at: 'vec3' }, ({ at }) => vec3(stillNoise(vec2(at.x, at.y))))
    const size = 24
    const values = Array.from({ length: size * size }, (_, i) => {
      const value = noise({ at: [i % size, Math.floor(i / size), 0] })[0]!
      expect(value).toBeWithin(0, 1.0001)
      return value - 0.5
    })
    const alike = (dx: number, dy: number) => {
      let product = 0
      let power = 0
      for (let y = 0; y < size - 3; y++)
        for (let x = 3; x < size - 3; x++) {
          product += values[y * size + x]! * values[(y + dy) * size + x + dx]!
          power += values[y * size + x]! ** 2
        }
      return product / power
    }
    for (const [dx, dy] of [
      [1, 1],
      [-1, 1],
      [2, 1],
      [1, 2],
      [-2, 1],
      [3, 3],
    ] as const)
      expect(Math.abs(alike(dx, dy))).toBeLessThan(0.3)
  })
})

describe('the clouds in the picture', () => {
  const picture = vec3(0.21, 0.34, 0.55)
  const camera = new PerspectiveCamera(50, 1, 0.1, 6000)

  function frame(
    options: { depth?: number; coverage?: number; outdoors?: number; cameraOutside?: number } = {},
  ) {
    const { depth = 1, coverage = 0, outdoors = 1, cameraOutside } = options
    return volumetricClouds(picture, {
      enabled: true,
      depth: uniform(depth),
      coverage: uniform(coverage),
      projectionInverse: uniform(new Matrix4().copy(camera.projectionMatrixInverse)),
      cameraWorld: uniform(new Matrix4().copy(camera.matrixWorld)),
      horizon: () => vec3(0.5),
      outdoors: uniform(outdoors),
      ...(cameraOutside !== undefined ? { cameraOutside: uniform(cameraOutside) } : {}),
    })
  }
  const pixel = (options?: Parameters<typeof frame>[0]) =>
    cpuPass(vec4(frame(options), 1), [8, 8], new Map())(4, 4).slice(0, 3)
  const depthAt = (distance: number) =>
    new Vector3(0, 0, -distance).applyMatrix4(camera.projectionMatrix).z

  function look(from: number, at: number) {
    camera.position.set(0, from, 0)
    camera.lookAt(400, at, 0)
    camera.updateMatrixWorld()
  }

  test('leave it alone, to the node, off Ultra', () => {
    cloudField.drawn.value = 1
    const horizon = () => {
      throw new Error('the clouds were built')
    }
    const off = { depth: float(1), coverage: float(0), outdoors: float(1), horizon }
    const matrix = uniform(new Matrix4())
    expect(
      volumetricClouds(picture, {
        ...off,
        enabled: false,
        projectionInverse: matrix,
        cameraWorld: matrix,
      }),
    ).toBe(picture)
    expect(cloudField.drawn.value).toBe(0)
    frame()
    expect(cloudField.drawn.value).toBe(1)
  })

  test('change no pixel of a clear sky, of a closed room, of a wall or of a ray that misses', () => {
    const same = [0.21, 0.34, 0.55]
    look(1.6, 400)
    light(38)
    deck(1)
    expect(pixel()).not.toEqual(same)
    expect(pixel({ outdoors: 0 })).toEqual(same)
    expect(pixel({ depth: depthAt(4), coverage: 1 })).toEqual(same)
    deck(0.01)
    expect(pixel()).toEqual(same)
    deck(1)
    look(1.6, -50)
    expect(pixel()).toEqual(same)
  })

  test('lie behind a pane and its tint, and over the ground seen from above', () => {
    look(1.6, 400)
    light(38)
    deck(1)
    const change = (options?: Parameters<typeof frame>[0]) => pixel(options)[0]! - 0.21
    expect(change({ coverage: 0.4 })).toBeCloseTo(0.6 * change(), 5)
    expect(change({ coverage: 1 })).toBeCloseTo(0, 6)
    look(480, 0)
    expect(change({ depth: depthAt(620), coverage: 1 })).toBeGreaterThan(0.2)
  })

  test('never veil an indoor room standing inside the cloud deck, while still showing outside windows', () => {
    const same = [0.21, 0.34, 0.55]
    // Camera inside a high-rise suite at y = 195 m while clouds span 164..284 m.
    cloudField.base.value = 164
    cloudField.top.value = 284
    cloudField.cover.value = 1
    light(38)
    look(195, 195)
    // Solid indoor furniture/wall at 10 m must remain completely cloud-free.
    expect(pixel({ depth: depthAt(10), coverage: 1, outdoors: 1, cameraOutside: 0 })).toEqual(same)
    // Open sky seen through the suite window still renders clouds outside.
    expect(pixel({ depth: 1, coverage: 0, outdoors: 1, cameraOutside: 0 })).not.toEqual(same)
  })

  test('bind no texture and no sampler, and are weighed up before they are marched', () => {
    const { fragmentShader } = buildFragment(vec4(frame(), 1))
    expect(fragmentShader).not.toMatch(/: *(sampler|texture_)/)
    const main = fragmentShader.slice(fragmentShader.indexOf('@fragment'))
    const loop = main.indexOf('for (')
    const guards = [...main.slice(0, loop).matchAll(/\bif \(/g)]
    expect(loop).toBeGreaterThan(0)
    expect(main.indexOf('0.02')).toBeLessThan(loop)
    expect(guards.length).toBeGreaterThanOrEqual(3)
    expect(main.slice(0, guards[0]!.index)).not.toMatch(/\b(sin|cos|exp|log2)\(/)
    expect(main.match(/for \(/g)).toHaveLength(1)
  })
})

describe('the horizon', () => {
  const KEYS = ['up', 'down', 'glow', 'veil'] as const
  const weights = cpuNode({ y: 'float' }, ({ y }) => {
    const band = smoothHorizonSky(y)
    return vec3(band.up, band.down, band.glow)
  })
  const veil = cpuNode({ y: 'float' }, ({ y }) => vec3(smoothHorizonSky(y).veil))
  const legacy = (y: number) => ({
    up: y >= 0 ? y ** 0.55 : 0,
    down: y < 0 ? (-y) ** 0.55 : 0,
    glow: Math.exp(-6 * Math.abs(y)),
    veil: Math.min(1, Math.max(0, (y + 0.2) / 0.25)) ** 2 * (3 - 2 * Math.min(1, (y + 0.2) / 0.25)),
  })

  test('is the old one below Ultra, and on Ultra above 3.4 degrees', () => {
    for (const y of [-1, -0.5, -0.1, -0.003, 0, 0.003, 0.03, 0.06, 0.08, 0.3, 1]) {
      const [low, ultra, old] = [smoothHorizonSkyCpu(y, 0), smoothHorizonSkyCpu(y, 1), legacy(y)]
      for (const key of KEYS) {
        expect(low[key]).toBeCloseTo(old[key], 12)
        if (y >= 0.06 && key !== 'veil') expect(ultra[key]).toBeCloseTo(old[key], 12)
      }
    }
  })

  test('is the same for the meters as on the screen', () => {
    for (const smooth of [0, 1]) {
      driveHorizon({ y: 450 }, 6000, smooth === 1)
      for (const y of [-1, -0.35, -0.2, -0.05, -0.01, 0, 0.005, 0.03, 0.2, 1]) {
        const cpu = smoothHorizonSkyCpu(y)
        const [up, down, glow] = weights({ y })
        expect(up).toBeCloseTo(cpu.up, 6)
        expect(down).toBeCloseTo(cpu.down, 6)
        expect(glow).toBeCloseTo(cpu.glow, 6)
        expect(veil({ y })[0]).toBeCloseTo(cpu.veil, 6)
      }
    }
  })

  /** Largest slope, and largest change of slope between two steps of `d`, over a span. */
  function bends(smooth: number, from: number, to: number, d = 1e-4) {
    let slope = 0
    let bend = 0
    for (const key of KEYS) {
      const f = (y: number) => smoothHorizonSkyCpu(y, smooth)[key]
      for (let y = from; y < to; y += d) {
        const [a, b] = [(f(y) - f(y - d)) / d, (f(y + d) - f(y)) / d]
        slope = Math.max(slope, Math.abs(a))
        bend = Math.max(bend, Math.abs(b - a))
      }
    }
    return { slope, bend }
  }

  test.each([1.6, 10, 200, 450])('has no step and no corner around y = 0 from %d m', (y) => {
    driveHorizon({ y }, 6000, true)
    const ultra = bends(1, -0.05, 0.05)
    expect(ultra.slope).toBeLessThan(8)
    expect(ultra.bend).toBeLessThan(0.05)
    // Nor anywhere else on the dome, down to where the ground is looked at from the air.
    expect(bends(1, -0.95, 0.95).bend).toBeLessThan(0.05)
    // The old sky fails both.
    expect(bends(0, -0.05, 0.05).slope).toBeGreaterThan(50)
    expect(bends(0, -0.05, 0.05).bend).toBeGreaterThan(50)
  })

  test('has one colour from the heading the ground fades to, down to the last ground', () => {
    const heading = cpuNode({ direction: 'vec3' }, ({ direction }) =>
      horizonHeading(direction).normalize(),
    )
    for (const height of [1.6, 10, 200, 450, 1500]) {
      const { fogEnd } = driveHorizon({ y: height }, 6000, true)
      for (const climb of [-100, -4, -1, 0, 1, 4, 100]) {
        const target = smoothHorizonSkyCpu(heading({ direction: along(0.6, climb, -0.8) })[1]!)
        expect(target).toEqual({ up: 0, down: 0, glow: 1, veil: 1 })
      }
      for (const distance of [fogEnd, 6000, 1e6])
        expect(smoothHorizonSkyCpu(-height / Math.hypot(height, distance))).toMatchObject({
          down: 0,
          veil: 1,
        })
    }
    driveHorizon({ y: 200 }, 6000, false)
    expect(heading({ direction: [0, 0, -1] })[1]).toBeCloseTo(0.004, 7)
  })

  test('has swallowed the ground before it ends, and keeps its old range below Ultra', () => {
    expect(horizonFogRange(450, 6000, 0)).toEqual({ fogStart: 250, fogEnd: 2600 })
    expect(horizonFogRange(0, 1000, 0)).toEqual({ fogStart: 90, fogEnd: 900 })
    let last = 0
    for (const height of [0, 1.6, 10, 200, 450, 2000, 4000]) {
      const { fogEnd } = horizonFogRange(height, 6000, 1)
      expect(fogEnd).toBeWithin(Math.max(2600, last), 5401)
      last = fogEnd
    }
    const fade = cpuNode({ offset: 'vec3' }, ({ offset }) =>
      vec3(horizonAerialFade(offset), horizonAerialFade(offset, { level: false }), 0),
    )
    for (const ultra of [false, true])
      for (const height of [1.6, 200, 450]) {
        const { fogEnd } = driveHorizon({ y: height }, 6000, ultra)
        let before = 0
        for (let x = 0; x <= 6000; x += 100) {
          const [level, plain] = fade({ offset: [x, -height, 0] }) as [number, number]
          expect(level).toBeGreaterThanOrEqual(plain - 1e-9)
          if (!ultra) expect(level).toBeCloseTo(plain, 9)
          expect(level).toBeGreaterThanOrEqual(before - 1e-9)
          before = level
          if (x >= fogEnd) expect(level).toBe(1)
          if (x <= 50) expect(level).toBe(0)
        }
      }
  })

  test('leaves the ground and the dome no step between them at any height or hour', () => {
    const [top, horizon, ground, soil] = [
      vec3(0.02, 0.05, 0.22),
      vec3(0.3, 0.24, 0.41),
      vec3(0.026, 0.038, 0.076),
      vec3(0.01, 0.012, 0.02),
    ]
    const dome = (y: Node<'float'>) => {
      const band = smoothHorizonSky(y)
      return mix(mix(horizon, top, band.up), ground, band.down)
    }
    const seen = cpuNode({ y: 'float', height: 'float' }, ({ y, height }) => {
      const x = height.div(y.negate().max(1e-6))
      const haze = dome(horizonHeading(vec3(1, 0, 0)).y)
      const land = mix(soil, haze, horizonAerialFade(vec3(x, height.negate(), 0)))
      return x.lessThan(6000).and(y.lessThan(0)).select(land, dome(y))
    })
    const step = 1e-5
    for (const height of [1.6, 10, 200, 450]) {
      const largest = (ultra: boolean) => {
        driveHorizon({ y: height }, 6000, ultra)
        const edge = -height / 6000
        const [a, b] = [edge - step, edge + step].map((y) => seen({ y, height })) as [
          number[],
          number[],
        ]
        return Math.max(...a.map((value, i) => Math.abs(value - b[i]!)))
      }
      expect(largest(true)).toBeLessThan(0.002)
      if (height >= 200) expect(largest(false)).toBeGreaterThan(0.02)
    }
  })
})
