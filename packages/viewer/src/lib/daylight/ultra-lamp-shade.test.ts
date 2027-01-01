import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  Color,
  Data3DTexture,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  Vector3,
} from 'three'
import {
  Fn,
  int,
  mrt,
  normalWorld,
  output,
  positionWorld,
  select,
  texture3D,
  uniform,
  vec3,
  vec4,
} from 'three/tsl'
import {
  NodeFrame,
  NodeMaterial,
  PassNode,
  QuadMesh,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { countSkippedDraw } from '../deferred-programs'
import { cpuSurface } from './__tests__/node-cpu'
import { type CpuTexture, compileWgsl } from './__tests__/wgsl-cpu'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import {
  BOUNCE_TINT_WGSL,
  createLampShade,
  LAMP_SHADE_WGSL,
  withLampLedger,
} from './ultra-lamp-shade'
import { CELL_NEAR, GRID_NEAR } from './ultra-sdf-scene'

const { lampShade } = compileWgsl(LAMP_SHADE_WGSL)
const { bounceTint } = compileWgsl(BOUNCE_TINT_WGSL)
const lum = (c: number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!

type Box = [min: number[], max: number[]]
const span = GRID_NEAR.map((cells) => cells * CELL_NEAR)
/** Distance to the floor y = 0, the wall x = 0 and `boxes`, as the near cascade holds it. */
const field = (boxes: Box[]): CpuTexture => ({
  sample(coord) {
    const p = coord.map((v, i) => (v - 0.5) * span[i]!)
    let d = Math.min(p[0]!, p[1]!)
    for (const [min, max] of boxes) {
      const q = p.map((v, i) => Math.max(min[i]! - v, v - max[i]!))
      const out = Math.hypot(...q.map((v) => Math.max(v, 0)))
      d = Math.min(d, out + Math.min(Math.max(...q), 0))
    }
    return [0, 0, 0, d]
  },
})

const FLOOR = [0, 1, 0]
const WALL = [1, 0, 0]
/** What is left of the light at `p` from one lamp at `lamp`, and the bounced share of that. */
function shade(p: number[], n: number[], lamp: number[], boxes: Box[], loose = false) {
  const none = [0, 0, 0, 0]
  const offset = lamp.map((v, i) => v - p[i]!)
  const near = field(boxes)
  const args = [p, n, loose, [...offset, 1], none, none, none, 0, 0.3, 0, 3.2, near, null]
  return lampShade!(...(args as never[])) as [number, number]
}

describe('the shade of a lamp', () => {
  const lamp = [2, 2.4, 0]
  const vanity: Box = [
    [0, 0.4, -0.6],
    [0.55, 0.87, 0.6],
  ]

  test('leaves an open floor and an open wall exactly as they are', () => {
    for (const [p, n] of [
      [[1.4, 0, 0.4], FLOOR],
      [[0, 1.4, 1.5], WALL],
    ] as const) {
      expect(shade([...p], n, lamp, [vanity])[0]).toBe(1)
      expect(shade([...p], n, lamp, [])[0]).toBe(1)
    }
    // A sconce 10 cm off its own wall, whose light runs along it.
    expect(shade([0, 1.2, 0.5], WALL, [0.1, 1.9, 0], [])[0]).toBeGreaterThan(0.99)
  })

  test('is deep under a cabinet, soft at its edge, and never black', () => {
    const above = [0.6, 2.4, 0]
    const [under] = shade([0.2, 0, 0], FLOOR, above, [vanity])
    expect(under).toBeLessThan(0.35)
    expect(under).toBeGreaterThan(0.1)
    // The box ends 40 cm up: a lamp just past its edge draws that edge within a few centimetres.
    const levels = Array.from(
      { length: 40 },
      (_, i) => shade([0.4 + i * 0.01, 0, 0], FLOOR, above, [vanity])[0],
    )
    for (const [i, level] of levels.entries()) {
      const previous = levels[Math.max(0, i - 1)]!
      expect(level).toBeGreaterThan(previous - 0.02)
      expect(level).toBeLessThan(previous + 0.2)
    }
    expect(levels.at(-1)).toBe(1)
  })

  test('grows with what the light crosses, without a step at the side of a box', () => {
    const slab = (thickness: number): Box => [
      [0.6, 1, -1],
      [1.8, 1 + thickness, 1],
    ]
    const thin = shade([1, 0, 0], FLOOR, lamp, [slab(0.04)])[0]
    const thick = shade([1, 0, 0], FLOOR, lamp, [slab(0.6)])[0]
    expect(thin).toBeGreaterThan(thick + 0.2)
    // The wall behind a plant is seen through the box that bounds it.
    const plant: Box = [
      [-0.05, 0, -0.3],
      [0.4, 1, 0.3],
    ]
    const beside = shade([0, 0.6, 0.31], WALL, lamp, [plant])[0]
    const inside = shade([0, 0.6, 0.29], WALL, lamp, [plant])[0]
    expect(Math.abs(beside - inside)).toBeLessThan(0.12)
  })

  test('does not fall from its own box on a cushion, nor from its fitting on a lamp', () => {
    const sofa: Box = [
      [0.8, 0, -1],
      [1.7, 0.85, 1],
    ]
    const seat = [1.2, 0.42, 0]
    expect(shade(seat, FLOOR, lamp, [sofa], true)[0]).toBe(1)
    const shadeBox: Box = [
      [1.7, 2.1, -0.3],
      [2.3, 2.7, 0.3],
    ]
    expect(shade([1.4, 0, 0.4], FLOOR, lamp, [shadeBox])[0]).toBeGreaterThan(0.98)
  })

  test('leaves a furnished lounge lit: its open floor, walls and seats keep their light', () => {
    const boxes: Box[] = [
      [
        [1.2, 0, -2],
        [2.1, 0.85, 0.2],
      ],
      [
        [2.7, 0, -1.4],
        [3.5, 0.4, -0.4],
      ],
      [
        [0, 0, 1.2],
        [0.5, 0.8, 2.4],
      ],
    ]
    // A chandelier, two table lamps and a sconce, with the light of others further off.
    const lamps = [
      [2.6, 4.2, 0, 1],
      [0.25, 1.2, 1.8, 0.4],
      [3.1, 0.9, -0.9, 0.4],
      [0.12, 1.9, -1, 0.5],
    ]
    const level = (p: number[], n: number[], loose = false) => {
      const [a, b, c, d] = lamps.map(([x, y, z, w]) => [x! - p[0]!, y! - p[1]!, z! - p[2]!, w!])
      const args = [p, n, loose, a, b, c, d, 0.6, 0.8, 0, 3.2, field(boxes), null]
      return (lampShade!(...(args as never[])) as number[])[0]!
    }
    for (const [p, n] of [
      [[3, 0, 1.6], FLOOR],
      [[2.4, 0, 0.9], FLOOR],
      [[0, 1.5, 0.2], WALL],
      [[0, 2.4, 1.8], WALL],
    ] as const)
      expect(level([...p], n)).toBeGreaterThan(0.85)
    expect(level([1.6, 0.42, -1], FLOOR, true)).toBeGreaterThan(0.85)
    // Between the sofa and the table, where every lamp but one is hidden or low.
    expect(level([2.4, 0, -0.9], FLOOR)).toBeGreaterThan(0.6)
  })

  test('fades out before the edge of the cascade', () => {
    const half = span[0]! / 2
    const table = (x: number): Box => [
      [x - 0.5, 0.4, -0.6],
      [x + 0.5, 0.9, 0.6],
    ]
    const levels = [0.74, 0.8, 0.86, 0.92, 0.95].map(
      (share) =>
        shade([share * half, 0, 0], FLOOR, [share * half, 2.4, 0], [table(share * half)])[0],
    )
    for (const [i, level] of levels.entries())
      expect(level).toBeGreaterThanOrEqual(levels[Math.max(0, i - 1)]!)
    expect(levels[0]).toBeLessThan(0.4)
    expect(levels.at(-1)).toBe(1)
  })
})

describe('the hue of the light a room bounces', () => {
  const lamp = [1.47, 0.92, 0.4]
  const share = 0.5
  const bounce = lamp.map((v) => (v * share) / lum(lamp))
  const white = lamp.map((v) => v * 0.3)
  const light = (gathered: number[], base = white, level = 1) => {
    const tint = bounceTint!(gathered, base, bounce, level) as number[]
    return lamp.map((v, i) => v * (1 + tint[i]!))
  }

  test('is that of the walls around, at the same luminance', () => {
    const terracotta = [0.4, 0.125, 0.055].map((v, i) => v * lamp[i]! * 0.05)
    const warm = light(terracotta)
    expect(warm[0]! / warm[2]!).toBeGreaterThan((1.15 * lamp[0]!) / lamp[2]!)
    expect(lum(warm)).toBeCloseTo(lum(lamp), 6)
  })

  test('is that of the lamps in a white room and where nothing is gathered', () => {
    for (const gathered of [lamp.map((v) => v * 0.02), [0, 0, 0]])
      light(gathered).forEach((v, i) => {
        expect(v).toBeCloseTo(lamp[i]!, 6)
      })
    expect(bounceTint!([1, 0, 0], white, [0, 0, 0], 1)).toEqual([0, 0, 0])
  })

  test('keeps the lamps in it between two walls of the same strong green', () => {
    const emerald = [0.012, 0.21, 0.05].map((v, i) => v * lamp[i]!)
    const corner = light(emerald, emerald)
    expect(corner[1]!).toBeGreaterThan(lamp[1]!)
    expect(corner[0]! / corner[1]!).toBeGreaterThan((0.65 * lamp[0]!) / lamp[1]!)
    expect(lum(corner)).toBeCloseTo(lum(lamp), 6)
  })

  test('turns to that of the surface itself in full shade', () => {
    const brick = [0.4, 0.125, 0.055].map((v, i) => v * lamp[i]!)
    const crease = light([0, 0, 0], brick, 0.3)
    expect(crease[0]! / crease[2]!).toBeGreaterThan((1.3 * lamp[0]!) / lamp[2]!)
  })
})

describe('the ledger of the lamps', () => {
  const { lampLevel, ultraNightGlow } = daylightUniforms
  const before = [lampLevel, ultraNightGlow].map((u) => u.value)
  const material = new MeshBasicMaterial()
  const box = (w: number, h: number, d: number, x: number, y: number, z: number) => {
    const mesh = new Mesh(new BoxGeometry(w, h, d), material)
    mesh.position.set(x, y, z)
    mesh.updateMatrixWorld(true)
    return mesh
  }
  const lamp = (itemId: string, x: number, y: number, z: number, intensity: number) => ({
    itemId,
    position: new Vector3(x, y, z),
    color: new Color(1, 0.62, 0.27),
    intensity,
    range: 5.2,
    on: true,
  })

  // Large enough for points in tiles of the room map that are all room: the CPU runner cannot
  // read the finer map of the others.
  beforeAll(() => {
    lampLevel.value = ultraNightGlow.value = 1
    daylightRooms.build({
      bounds: new Box3(new Vector3(0, 0, 0), new Vector3(10, 2.7, 8)),
      levels: [{ y: 0, building: 0 }],
      zones: [
        {
          id: 'suite',
          levelIndex: 0,
          polygon: [
            [0, 0],
            [10, 0],
            [10, 8],
            [0, 8],
          ],
        },
      ],
      covers: [{ object: box(10.2, 0.2, 8.2, 5, 2.8, 4), kind: 'ceiling' }],
      walls: [
        box(0.1, 2.7, 8, -0.05, 1.35, 4),
        box(0.1, 2.7, 8, 10.05, 1.35, 4),
        box(10.2, 2.7, 0.1, 5, 1.35, -0.05),
        box(10.2, 2.7, 0.1, 5, 1.35, 8.05),
      ].map((object) => ({ object, levelIndex: 0 })),
      openings: [],
      // More lamps than the shade follows one by one.
      lamps: [
        lamp('a', 3.5, 2.3, 3, 6),
        lamp('b', 6.5, 2.3, 3, 5),
        lamp('c', 3.5, 2.3, 5, 4),
        lamp('d', 6.5, 2.3, 5, 3),
        lamp('e', 5, 1.2, 4, 2),
        lamp('f', 5, 2.3, 5.4, 2),
      ],
      virtualLampsOn: false,
    } as never)
  })
  afterAll(() => {
    for (const [i, u] of [lampLevel, ultraNightGlow].entries()) u.value = before[i]!
    daylightRooms.build({
      bounds: new Box3(),
      levels: [],
      zones: [],
      covers: [],
      walls: [],
      openings: [],
      lamps: [],
      virtualLampsOn: false,
    } as never)
  })

  test('adds up to the light rooms.ts gives the surface', () => {
    const drawn = cpuSurface(vec4(daylightRooms.lightingNode(int(0)).xyz, 1))
    const ledger = cpuSurface(
      vec4(
        Fn(() => {
          const out = vec3(0).toVar()
          withLampLedger(positionWorld, normalWorld.toVar(), ({ lamps, rest, ambient, loose }) => {
            const four = lamps.reduce((sum, { w }) => sum.add(w), rest)
            out.assign(vec3(four, ambient, select(loose, 1, 0)))
          })
          return out
        })(),
        1,
      ),
    )
    const limit = daylightRooms.lampMaxE.value
    const gain = daylightRooms.lampGain.value * daylightRooms.lampView.value
    for (const [p, n] of [
      [[5, 0, 4], FLOOR],
      [[3, 0, 5], FLOOR],
      [[6.2, 1, 4.4], WALL],
      [
        [4, 1.1, 3],
        [0.6, 0, 0.8],
      ],
      [
        [6, 2.7, 3],
        [0, -1, 0],
      ],
    ] as [number[], number[]][]) {
      const [direct, ambient] = ledger(p, n) as [number, number, number]
      expect(direct).toBeGreaterThan(0)
      expect(ambient).toBeGreaterThan(0)
      const level = limit * (1 - Math.exp(-(direct + ambient) / limit)) * gain
      expect(level / lum(drawn(p, n))).toBeCloseTo(1, 2)
    }
    // A table stands in its room. The floor and the ceiling bound it, whatever the map finds there.
    expect(ledger([5, 0.75, 4], FLOOR)[2]).toBe(1)
    expect(ledger([5, 0, 4], FLOOR)[2]).toBe(0)
    expect(ledger([6, 2.7, 3], [0, -1, 0])[2]).toBe(0)
  })
})

describe('the pass that draws the shade', () => {
  const { ultraNightGlow, ultraCloseLight, cameraOutside } = daylightUniforms
  const gates = [ultraNightGlow, ultraCloseLight, cameraOutside]
  const before = gates.map((u) => u.value)
  afterAll(() => {
    for (const [i, u] of gates.entries()) u.value = before[i]!
  })
  function fixture() {
    const renderer = new WebGPURenderer({
      canvas: { width: 32, height: 24, style: {} } as HTMLCanvasElement,
    })
    renderer.hasFeature = () => false
    Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
    const [scene, camera] = [new Scene(), new PerspectiveCamera()]
    const pass = new PassNode('color', scene, camera)
    pass.setMRT(mrt({ output, normal: normalWorld, reflection: vec4(0) }))
    pass.updateBefore = () => undefined
    // three.js sizes the depth texture as it draws the pass.
    const resize = (width: number, height: number) => {
      pass.getTexture('depth').image = { width, height }
    }
    resize(64, 48)
    const ready = uniform(0)
    const volume = {
      ready,
      centre0: uniform(new Vector3()),
      cache0: texture3D(new Data3DTexture(new Uint8Array(4), 1, 1, 1)),
    } as unknown as Parameters<typeof createLampShade>[1]
    const target = createLampShade(pass, volume, {
      projectionInverse: uniform(new Matrix4()),
      cameraWorld: uniform(new Matrix4()),
    })
    return { renderer, scene, camera, pass, ready, target, resize }
  }

  test('is a shader three.js can write, inside the limits of the device', () => {
    const { renderer, scene, camera, pass, target } = fixture()
    const material = new NodeMaterial()
    material.fragmentNode = target.node
    const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as WGSLNodeBuilder & {
      build(): void
      fragmentShader: string
    }
    Object.assign(builder, { scene, camera })
    builder.build()
    const code = builder.fragmentShader
    expect(code).toContain('fn lampShade')
    expect(code).toContain('lampShade(')
    // Derivatives have no meaning in the loop over the lamps.
    expect(code).not.toContain('textureSample(')
    expect(code).not.toMatch(/undefined|NaN/)
    expect(code.match(/: sampler\b/g)?.length ?? 0).toBeLessThanOrEqual(16)
    expect(code.match(/: texture_/g)!.length).toBeLessThanOrEqual(16)
    material.dispose()
    target.dispose()
    pass.dispose()
  })

  test('draws one neutral frame while no lamp needs shading, and again at another size', () => {
    const { renderer, pass, ready, target, resize } = fixture()
    let draws = 0
    Object.assign(renderer, { render: () => draws++ })
    const frame = new NodeFrame()
    frame.renderer = renderer
    const advance = () => {
      const from = draws
      for (let i = 0; i < 3; i++) {
        frame.update()
        target.updateBefore(frame)
      }
      return draws - from
    }
    ultraNightGlow.value = 0
    ultraCloseLight.value = 1
    cameraOutside.value = 0
    ready.value = 1
    expect(advance()).toBe(1)
    expect([target.renderTarget!.width, target.renderTarget!.height]).toEqual([32, 24])
    resize(80, 48)
    expect(advance()).toBe(1)
    expect(target.renderTarget!.width).toBe(40)
    ultraNightGlow.value = 1
    expect(advance()).toBe(3)
    // Seen from the street, or before the distance field is baked.
    cameraOutside.value = 1
    expect(advance()).toBe(1)
    cameraOutside.value = 0
    ready.value = 0
    expect(advance()).toBe(0)
    target.dispose()
    pass.dispose()
  })

  test('draws its neutral frame again until its program is there', () => {
    const { renderer, pass, ready, target } = fixture()
    let [draws, compiling] = [0, true]
    Object.assign(renderer, {
      render: () => {
        draws++
        if (compiling) countSkippedDraw()
      },
    })
    const frame = new NodeFrame()
    frame.renderer = renderer
    const advance = () => {
      frame.update()
      target.updateBefore(frame)
      return draws
    }
    ready.value = 0
    // Left out, it is black: no light at all instead of light that nothing shades.
    expect([advance(), advance()]).toEqual([1, 2])
    compiling = false
    expect([advance(), advance(), advance()]).toEqual([3, 3, 3])
    target.dispose()
    pass.dispose()
  })
})
