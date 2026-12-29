import { afterEach, describe, expect, test } from 'bun:test'
import { type BufferAttribute, DoubleSide, MathUtils, Vector3 } from 'three'
import { Fn, float, uniform, vec3, vec4 } from 'three/tsl'
import { MeshPhysicalNodeMaterial } from 'three/webgpu'
import { buildFragment, cpuNode } from '../../../lib/daylight/__tests__/node-cpu'
import { shaders } from '../../../lib/daylight/__tests__/rain-shaders'
import { compileWgsl } from '../../../lib/daylight/__tests__/wgsl-cpu'
import { rainFinish, setRainProgram } from '../../../lib/daylight/weather-rain'
import { SEAT_AHEAD, SEAT_LEFT, SEATED_EYE_HEIGHT } from './driving-physics'
import {
  createWindshieldRainRig,
  dropLight,
  WINDSHIELD,
  windshieldFlow,
  windshieldFlowRate,
  windshieldOpacity,
  windshieldRoughness,
  windshieldWater,
} from './windshield-rain'

type N = any
type Rig = ReturnType<typeof createWindshieldRainRig>
type Step = Partial<Parameters<Rig['update']>[0]>
const run = (rig: Rig, seconds: number, step: Step = {}) => {
  for (let i = 0; i < Math.round(seconds * 60); i++)
    rig.update({ dt: 1 / 60, weather: 'rain', speedMs: 0, ...step })
}

// The CPU runner calls a function it does not know by this name.
Object.assign(globalThis, { _acos: Math.acos })

/** The water of the shipped WGSL, run on the CPU. */
const u = {
  uTime: uniform(40),
  uRainIntensity: uniform(1),
  uCarSpeed: uniform(0),
  uLateralG: uniform(0),
  uWiperSweep: uniform(0),
  uWiperActive: uniform(0),
  travel: uniform(3.3),
  stroke: uniform(1.35),
  rest: uniform(0),
  lastCycle: uniform(1000),
}
const dry = Object.entries(u).map(([name, node]) => [name, node.value] as const)
afterEach(() => {
  for (const [name, value] of dry) u[name as keyof typeof u].value = value
  setRainProgram(false)
})
/** As `cpuNode`, but it compiles once for all the points that the same uniforms draw. */
const probe = (read: (water: N) => N) => {
  const node = (Fn as N)(([at, pixel]: N[]) =>
    read(windshieldWater(at.xy, pixel, u as N)),
  ).setLayout({
    name: 'probe',
    type: 'vec3',
    inputs: [
      { name: 'at', type: 'vec3' },
      { name: 'pixel', type: 'float' },
    ],
  })
  const { fragmentShader, uniforms } = buildFragment(vec4(node(vec3(0), float(0)), 1) as N)
  const [from, to] = ['// codes', '@fragment'].map((mark) => fragmentShader.indexOf(mark))
  const code = fragmentShader
    .slice(from, to)
    .replace(/(vec[234])<([fi])32>/g, '$1$2')
    .split(/^(?=fn )/m)
    .filter((part) => part.startsWith('fn '))
    .join('\n')
  let key = ''
  let run: (at: number[], pixel: number) => number[]
  return (x: number, y: number, pixel = 5e-5) => {
    const state = Object.values(u).map(({ value }) => value)
    if (key !== state.join()) {
      key = state.join()
      const bound = code.replace(/\b(?:object|render)\.(\w+)/g, (_, name) => {
        return `(${uniforms.fragment.find((one) => one.name === name)!.node.value})`
      })
      run = compileWgsl(bound, {}).probe as typeof run
    }
    return run([x, y, 0], pixel)
  }
}
const relief = probe(({ height, slope }) => vec3(height, slope.x, slope.y))
const film = probe(({ cover, mist, blade }) => vec3(cover, mist, blade))
const finish = probe(({ slope, cover, mist, blade }) =>
  vec3(windshieldOpacity(slope, cover, mist, blade), windshieldRoughness(cover, mist), cover),
)
/** Points all over the pane that fall on no grid of the shader. */
const pane = Array.from({ length: 1200 }, (_, i) => {
  const [a, b] = [(i * 0.754877666) % 1, (i * 0.569840291) % 1]
  return [(a - 0.5) * 1.2, 0.02 + b * 0.75] as const
})
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length

describe('the weather on the glass', () => {
  test.each([
    ['clear', 0],
    ['fair', 0],
    ['cloudy', 0],
    ['overcast', 0],
    ['rain', 0.55],
    ['storm', 1],
  ] as const)('%s settles at %p, smoothly both ways', (weather, level) => {
    const rig = createWindshieldRainRig()
    const { uRainIntensity } = rig.uniforms
    for (const from of ['clear', 'storm'] as const) {
      run(rig, 6, { weather: from })
      let last = uRainIntensity.value
      for (let i = 0; i < 360; i++) {
        rig.update({ dt: 1 / 60, weather, speedMs: 0 })
        expect(Math.abs(uRainIntensity.value - last)).toBeLessThan(0.01)
        last = uRainIntensity.value
      }
      expect(last).toBeCloseTo(level, 9)
    }
    rig.dispose()
  })

  test('survives a frame of no length, of no number and of a minute', () => {
    const rig = createWindshieldRainRig()
    for (const dt of [0, Number.NaN, 60, -1])
      rig.update({ dt, weather: 'storm', speedMs: 12, lateralG: 9, wiperEnabled: true })
    for (const { value } of Object.values(rig.uniforms)) expect(value).toBeFinite()
    expect(rig.uniforms.uTime.value).toBeLessThanOrEqual(0.1)
    expect(rig.uniforms.uLateralG.value).toBeLessThanOrEqual(1)
    rig.dispose()
  })

  test('dry glass is flat, clear and crystal smooth', () => {
    u.uRainIntensity.value = 0
    for (const [x, y] of pane.slice(0, 40)) {
      expect(relief(x, y)).toEqual([0, 0, 0])
      const [opacity, roughness] = finish(x, y)
      expect(opacity).toBeCloseTo(0.06, 9)
      expect(roughness).toBeCloseTo(0.02, 9)
    }
  })
})

describe('the water', () => {
  test.each([
    [0, 0],
    [18, 0],
    [18, 1],
  ])('slopes as its height does, at %p m/s and %p g', (speed, lateral) => {
    u.uCarSpeed.value = speed
    u.uLateralG.value = lateral
    const e = 2e-7
    let wet = 0
    let close = 0
    for (const [x, y] of pane) {
      const [h, sx, sy] = relief(x, y) as [number, number, number]
      expect(Number.isFinite(h + sx + sy)).toBe(true)
      if ((film(x, y)[0] ?? 0) < 0.999) continue
      wet++
      const dx = (relief(x + e, y)[0]! - relief(x - e, y)[0]!) / (2 * e)
      const dy = (relief(x, y + e)[0]! - relief(x, y - e)[0]!) / (2 * e)
      if (Math.hypot(dx - sx, dy - sy) < 0.03) close++
    }
    expect(wet).toBeGreaterThan(100)
    // What is left lies on the edge of a drop, whose antialiasing has no slope.
    expect(close / wet).toBeGreaterThan(0.93)
  })

  test('stays see-through, clear on the drops and misty between them', () => {
    const seen = pane.map(([x, y]) => finish(x, y) as [number, number, number])
    for (const [opacity, roughness, cover] of seen) {
      expect(opacity).toBeGreaterThanOrEqual(0.06)
      expect(opacity).toBeLessThanOrEqual(0.32)
      if (cover > 0.999) expect(roughness).toBeCloseTo(0.02, 6)
      expect(roughness).toBeLessThanOrEqual(0.22)
    }
    const drops = seen.filter(([, , cover]) => cover > 0.999)
    const misty = seen.filter(([, , cover]) => cover === 0).map(([, roughness]) => roughness)
    expect(Math.max(...drops.map(([opacity]) => opacity))).toBeGreaterThan(0.25)
    expect(mean(misty)).toBeGreaterThan(0.12)
    const share = drops.length / seen.length
    expect(share).toBeGreaterThan(0.08)
    expect(share).toBeLessThan(0.5)
  })

  test('is heavier in a storm than in the rain', () => {
    const cover = () => mean(pane.map(([x, y]) => film(x, y)[0]!))
    const storm = cover()
    u.uRainIntensity.value = 0.55
    expect(cover()).toBeLessThan(storm * 0.9)
  })
})

describe('the flow', () => {
  test('turns round at 6 m/s, without a jump', () => {
    expect(windshieldFlow(0)).toBe(-1)
    expect(windshieldFlow(6)).toBeCloseTo(0, 9)
    expect(windshieldFlow(12)).toBe(1)
    let last = windshieldFlowRate(0)
    expect(last).toBeLessThan(0)
    for (let speed = 0.1; speed < 30; speed += 0.1) {
      const rate = windshieldFlowRate(speed)
      expect(rate).toBeGreaterThanOrEqual(last - 1e-9)
      expect(rate - last).toBeLessThan(0.01)
      last = rate
    }
  })

  /**
   * Metres that the running water moves up the glass, from the change of its height over its slope.
   * The still beads change by nothing. The median leaves out the few that a drop uncovers.
   */
  const drift = (advance: number) => {
    const before = pane.map(([x, y]) => relief(x, y))
    u.travel.value += advance
    const moves = pane.flatMap(([x, y], i) => {
      const [height, , slope] = before[i] as [number, number, number]
      const change = relief(x, y)[0]! - height
      return Math.abs(slope) > 0.05 && Math.abs(change) > 3e-6 ? [-change / slope] : []
    })
    expect(moves.length).toBeGreaterThan(5)
    return moves.sort((a, b) => a - b)[moves.length >> 1]!
  }

  test('carries the drops down a parked car and up a fast one', () => {
    const down = drift(-0.001)
    expect(down).toBeLessThan(-3e-5)
    expect(down).toBeGreaterThan(-4e-4)
    u.uCarSpeed.value = 18
    const up = drift(0.001)
    expect(up).toBeGreaterThan(3e-5)
    expect(up).toBeLessThan(4e-4)
  })

  test('is drawn out along the glass by the wind of a fast road', () => {
    // How much more the water slopes across the glass than up it: a stream slopes only across.
    const drawn = (speed: number) => {
      u.uCarSpeed.value = speed
      const slopes = pane.map(([x, y]) => relief(x, y))
      return mean(slopes.map(([, x]) => Math.abs(x!))) / mean(slopes.map((s) => Math.abs(s[2]!)))
    }
    const [parked, town, road] = [0, 12, 24].map(drawn)
    expect(town!).toBeGreaterThan(parked!)
    expect(road!).toBeGreaterThan(town!)
    expect(road!).toBeGreaterThan(parked! * 1.4)
  })

  test('follows the speed of the car, and reverse is no wind', () => {
    const rig = createWindshieldRainRig()
    run(rig, 3, { speedMs: 18, lateralG: 0.8 })
    expect(rig.uniforms.uCarSpeed.value).toBeCloseTo(18, 3)
    expect(rig.uniforms.uLateralG.value).toBeCloseTo(0.8, 2)
    run(rig, 3, { speedMs: -6 })
    expect(rig.uniforms.uCarSpeed.value).toBeCloseTo(0, 3)
    rig.dispose()
  })
})

describe('the wiper', () => {
  test('sweeps out and back, rests, and stops once the glass has beaded up', () => {
    const rig = createWindshieldRainRig()
    const { uWiperSweep, uWiperActive } = rig.uniforms
    run(rig, 1, { wiperEnabled: false })
    expect([uWiperSweep.value, uWiperActive.value]).toEqual([0, 0])
    const phases: number[] = []
    for (let i = 0; i < 60 * 7; i++) {
      run(rig, 1 / 60, { wiperEnabled: true })
      phases.push(uWiperSweep.value)
      expect(uWiperActive.value).toBe(1)
    }
    expect(Math.max(...phases)).toBeGreaterThan(0.95)
    expect(Math.max(...phases)).toBeLessThan(1)
    const strokes = phases.filter((phase, i) => phase > 0 && !(phases[i - 1]! > 0)).length
    expect(strokes).toBe(3)
    // It finishes the stroke that it is in.
    while (!(uWiperSweep.value > 0.3 && uWiperSweep.value < 0.5))
      run(rig, 1 / 60, { wiperEnabled: true })
    run(rig, 0.2)
    expect(uWiperSweep.value).toBeGreaterThan(0.4)
    run(rig, 5)
    expect([uWiperSweep.value, uWiperActive.value]).toEqual([0, 0])
    rig.dispose()
  })

  test('has nothing to wipe on dry glass', () => {
    const rig = createWindshieldRainRig()
    run(rig, 2, { weather: 'clear', wiperEnabled: true })
    expect(rig.uniforms.uWiperActive.value).toBe(0)
    rig.dispose()
  })

  test('clears the arc behind the blade, and drops come back in three seconds', () => {
    // Halfway out: it has passed over the right of the glass and not over the left.
    const side = (sign: number) =>
      pane.filter(([x, y]) => x * sign > 0.12 && y > 0.05 && Math.hypot(x, y + 0.05) < 0.7)
    const cover = (sign: number) => mean(side(sign).map(([x, y]) => film(x, y)[0]!))
    const before = cover(1)
    const left = cover(-1)
    u.uWiperActive.value = 1
    u.uWiperSweep.value = 0.25
    expect(cover(1)).toBeLessThan(before * 0.12)
    expect(cover(-1)).toBeCloseTo(left, 6)
    u.uWiperSweep.value = 0
    u.rest.value = 0.05
    expect(cover(-1)).toBeLessThan(left * 0.35)
    u.rest.value = 3.2
    expect(cover(1)).toBeCloseTo(before, 6)
    expect(cover(-1)).toBeCloseTo(left, 6)
  })
})

test('the blade pushes a wave of water ahead of it, either way, and leaves none behind', () => {
  u.uWiperActive.value = 1
  const beside = (sweep: number, metres: number) => {
    u.uWiperSweep.value = sweep
    const swung = Math.sin(sweep * Math.PI) ** 2 * MathUtils.degToRad(168) + MathUtils.degToRad(6)
    const covers = Array.from({ length: 60 }, (_, i) => {
      const reach = 0.2 + i * 0.009
      const turn = swung + (metres / reach) * (sweep < 0.5 ? 1 : -1)
      return film(reach * Math.cos(turn), reach * Math.sin(turn) - 0.05)[0]!
    })
    return mean(covers)
  }
  for (const sweep of [0.3, 0.7]) {
    expect(beside(sweep, 0.012)).toBeGreaterThan(0.8)
    expect(beside(sweep, -0.012)).toBeLessThan(0.05)
  }
})

test('a drop has no light of its own: it is as dark as the night, amber by a lamp, black-rimmed', () => {
  const drop = cpuNode({ slope: 'vec3', seen: 'vec3', far: 'vec3' }, (at) =>
    dropLight(at.slope.xy, at.seen, at.far),
  )
  const [night, amber] = [
    [0, 0, 0],
    [2, 1.1, 0.3],
  ]
  const slopes = Array.from({ length: 144 }, (_, i) => {
    const [turn, steep] = [((i % 12) / 12) * Math.PI * 2, Math.floor(i / 12) / 10]
    return [Math.cos(turn) * steep, Math.sin(turn) * steep, 0]
  })
  let brightest = 0
  for (const slope of slopes) {
    expect(drop({ slope, seen: night, far: night })).toEqual([0, 0, 0])
    const [r, g, b] = drop({ slope, seen: night, far: amber }) as [number, number, number]
    expect(r).toBeLessThanOrEqual(2)
    expect(g).toBeCloseTo(r * 0.55, 6)
    expect(b).toBeCloseTo(r * 0.15, 6)
    brightest = Math.max(brightest, r)
    // Under an even sky it never outshines it.
    expect(drop({ slope, seen: [0.3, 0.3, 0.3], far: [0.3, 0.3, 0.3] })[0]).toBeLessThanOrEqual(0.3)
  }
  expect(brightest).toBeGreaterThan(1)
  const grey = [0.3, 0.3, 0.3]
  expect(drop({ slope: [0, 0, 0], seen: grey, far: night })[0]).toBeCloseTo(0.3, 6)
  expect(drop({ slope: [0, -1.1, 0], seen: grey, far: night })[0]).toBeLessThan(0.05)
  // In front of the sky it is as clear as this lets `seen` through: all of it but for a dark rim.
  expect(drop({ slope: [0.3, 0, 0], seen: [1, 1, 1], far: night })[0]).toBeGreaterThan(0.99)
  expect(drop({ slope: [1, 0, 0], seen: [1, 1, 1], far: night })[0]).toBeLessThan(0.4)
})

describe('the pane', () => {
  const rig = createWindshieldRainRig()
  const { geometry } = rig.mesh
  const attribute = (name: string) => geometry.getAttribute(name) as BufferAttribute
  const corner = (u: number, v: number) => {
    const uv = attribute('uv')
    for (let i = 0; i < uv.count; i++)
      if (uv.getX(i) === u && uv.getY(i) === v)
        return new Vector3().fromBufferAttribute(attribute('position'), i)
    throw new Error(`No vertex at ${u}, ${v}`)
  }

  test('stands raked at 28° between the pillars, in front of and above the driver', () => {
    geometry.computeBoundingBox()
    const { min, max } = geometry.boundingBox!
    expect(max.x).toBeCloseTo(WINDSHIELD.cowl.halfWidth, 5)
    expect(min.x).toBeCloseTo(-WINDSHIELD.cowl.halfWidth, 5)
    // The Roadster is 1.18 m high.
    expect(max.y).toBeLessThan(1.18)
    const eye = new Vector3(-SEAT_LEFT, SEATED_EYE_HEIGHT, -SEAT_AHEAD)
    expect(min.y).toBeLessThan(eye.y - 0.15)
    expect(max.y).toBeGreaterThan(eye.y + 0.1)
    const [foot, top] = [corner(0.5, 0), corner(0.5, 1)]
    expect(top.z).toBeLessThan(eye.z - 0.2)
    const rake = Math.atan2(top.y - foot.y, top.z - foot.z)
    expect((rake * 180) / Math.PI).toBeCloseTo(28, 3)
    expect(corner(0, 0).x).toBeLessThan(0)
    expect(corner(0, 0).z).toBeCloseTo(foot.z + WINDSHIELD.wrap, 5)
  })

  test('has clean coordinates, and a frame that points out, right and up', () => {
    const [uv, normal, tangent, position] = ['uv', 'normal', 'tangent', 'position'].map(attribute)
    const [n, t, b, p] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()]
    const up = new Vector3(0, Math.sin(WINDSHIELD.rake), Math.cos(WINDSHIELD.rake))
    for (let i = 0; i < uv!.count; i++) {
      for (const value of [uv!.getX(i), uv!.getY(i)]) {
        expect(value).toBeGreaterThanOrEqual(0)
        expect(value).toBeLessThanOrEqual(1)
      }
      n.fromBufferAttribute(normal!, i)
      t.fromBufferAttribute(tangent!, i)
      expect(n.length()).toBeCloseTo(1, 5)
      expect(n.y).toBeGreaterThan(0.5)
      expect(n.z).toBeLessThan(0)
      expect(t.x).toBeGreaterThan(0.8)
      expect(b.crossVectors(n, t).multiplyScalar(tangent!.getW(i)).dot(up)).toBeGreaterThan(0.8)
      expect(p.fromBufferAttribute(position!, i).length()).toBeFinite()
    }
  })

  test('is a see-through physical glass that no ray and no house rain finds', () => {
    const { material, mesh } = rig
    expect(material).toBeInstanceOf(MeshPhysicalNodeMaterial)
    expect(material).toMatchObject({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      forceSinglePass: true,
      ior: 1.52,
      clearcoat: 1,
      clearcoatRoughness: 0.03,
    })
    const hits: never[] = []
    mesh.raycast({} as never, hits)
    expect(hits).toEqual([])
    setRainProgram(true)
    expect(rainFinish(material)).toBe('')
  })

  test.each([false, true])('compiles to WGSL, with the daylight hooks %p', (daylight) => {
    const { fragmentShader, vertexShader } = shaders(rig.mesh as never, 48, daylight)
    expect(vertexShader).toContain('v_windshieldRight')
    // The water is worked out once, for the colour, and read by the other slots.
    expect(fragmentShader.match(/WindshieldSlope = /g)).toHaveLength(1)
    expect(fragmentShader).not.toContain('NaN')
  })

  test('frees what it made', () => {
    const own = createWindshieldRainRig()
    const freed: string[] = []
    own.mesh.geometry.addEventListener('dispose', () => freed.push('geometry'))
    own.material.addEventListener('dispose', () => freed.push('material'))
    // Three keeps a copy of the road for each target that it draws into.
    const road = own.material.emissiveNode as never as { traverse: (f: (n: any) => void) => void }
    let viewport: any
    road.traverse((node) => {
      if (node.isOutputTextureNode && !node.referenceNode) viewport = node
      else if (node.referenceNode?.isOutputTextureNode) viewport = node.referenceNode
    })
    const [scene, mirror] = [{}, {}].map((target) => viewport.getTextureForReference(target))
    expect(scene).not.toBe(mirror)
    scene.addEventListener('dispose', () => freed.push('scene copy'))
    mirror.addEventListener('dispose', () => freed.push('mirror copy'))
    own.dispose()
    expect(freed.sort()).toEqual(['geometry', 'material', 'mirror copy', 'scene copy'])
  })
})
