import { describe, expect, test } from 'bun:test'
import { Box3, BoxGeometry, Color, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import {
  alphaT,
  anisotropyB,
  anisotropyT,
  Fn,
  float,
  int,
  metalness,
  mix,
  normalize,
  roughness,
  specularColorBlended,
  specularF90,
  vec3,
  vec4,
} from 'three/tsl'
import {
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type Node,
  type NodeBuilder,
} from 'three/webgpu'
import { cpuNode, cpuSurface } from './__tests__/node-cpu'
import { polishedLobe } from './exterior-lamps'
import { daylightRoomContext } from './room-context'
import { RoomLighting, type RoomSceneInput } from './rooms'

type N = any
const ultra = { getMRT: () => ({ has: (name: string) => name === 'reflection' }) }
const lower = { getMRT: () => null }
const builder = (material: object, renderer: object = ultra) =>
  ({ material, renderer }) as unknown as NodeBuilder
const luminance = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!

describe('the image of a lamp in a polished surface', () => {
  const lobe = cpuNode(
    { view: 'vec3', toward: 'vec3', wide: 'float', narrow: 'float', spread: 'float', f0: 'vec3' },
    ({ view, toward, wide, narrow, spread, f0 }) => {
      const axes = [vec3(1, 0, 0), vec3(0, 1, 0)] as const
      const polish = { normal: vec3(0, 0, 1), view: normalize(view), wide, narrow, f0 }
      const at = normalize(toward)
      const brushed = polishedLobe({ ...polish, axes, f90: float(1) }, at, spread)
      const round = polishedLobe({ ...polish, wide: narrow, f90: float(1) }, at, spread)
      return vec3(brushed.x, round.x, round.z)
    },
  )
  const mirror = { wide: 0.05, narrow: 0.05, spread: 0, f0: [1, 1, 1] }

  test('is the same with and without axes where the roughnesses are equal', () => {
    for (const view of [
      [0, 0, 1],
      [0.3, 0.1, 1],
      [-0.8, 0.9, 0.5],
    ])
      for (const toward of [
        [0, 0, 1],
        [0.4, -0.6, 0.7],
      ]) {
        const [brushed, round] = lobe({ ...mirror, view, toward })
        expect(brushed! / round!).toBeCloseTo(1, 5)
      }
  })

  test.each([
    ['round', 0.05, 0.05, 0],
    ['rough', 0.4, 0.4, 0],
    ['brushed', 0.6, 0.1, 0],
    ['close to its lamp', 0.05, 0.05, 0.1],
  ])('gives back no more light than comes in: %s', (_, wide, narrow, spread) => {
    for (const toward of [
      [0, 0, 1],
      [0.7, 0.3, 0.65],
      [0.95, 0, 0.2],
    ]) {
      const length = Math.hypot(...toward)
      // For a unit of light across the beam, the surface catches N·L of it.
      const caught = toward[2]! / length
      const [alphaX, alphaY] = [wide + spread, narrow + spread]
      const steps = 24
      let sent = 0
      // Views by their half vector, as many as the lobe is high there: each weighs 1 / (D N·H).
      for (let i = 0; i < steps; i++)
        for (let k = 0; k < steps; k++) {
          const [u, turn] = [(i + 0.5) / steps, ((k + 0.5) / steps) * 2 * Math.PI]
          const tilt = Math.sqrt(u / (1 - u))
          const half = new Vector3(
            alphaX * tilt * Math.cos(turn),
            alphaY * tilt * Math.sin(turn),
            1,
          ).normalize()
          const sum = (half.x / alphaX) ** 2 + (half.y / alphaY) ** 2 + half.z ** 2
          const D = 1 / (Math.PI * alphaX * alphaY * sum ** 2)
          const from = new Vector3(...toward).normalize()
          const across = from.dot(half)
          const view = half
            .clone()
            .multiplyScalar(2 * across)
            .sub(from)
          if (across <= 0 || view.z <= 0) continue
          const [lit] = lobe({
            view: view.toArray(),
            toward,
            wide,
            narrow,
            spread,
            f0: [1, 1, 1],
          })
          sent += (lit! * view.z * 4 * across) / (D * half.z * steps ** 2)
        }
      expect(sent / caught).toBeLessThan(1.01)
      expect(sent / caught).toBeGreaterThan(0.6)
    }
  })

  test('is drawn out along the brushing and peaks lower for it', () => {
    const at = (view: number[]) =>
      lobe({ view, toward: [0, 0, 1], wide: 0.4, narrow: 0.05, spread: 0, f0: [1, 1, 1] })
    const [peak, round] = at([0, 0, 1])
    expect(peak!).toBeLessThan(round! / 4)
    expect(at([0.4, 0, 1])[0]! / peak!).toBeGreaterThan(20 * (at([0, 0.4, 1])[0]! / peak!))
  })

  test('turns white at a grazing angle, as Fresnel has it', () => {
    const grazing = { ...mirror, f0: [1, 0.7, 0.3], view: [-1, 0, 0.05], toward: [1, 0, 0.05] }
    const [, red, blue] = lobe(grazing)
    expect(blue! / red!).toBeGreaterThan(0.8)
    const [, front, frontBlue] = lobe({ ...grazing, view: [0, 0, 1], toward: [0, 0, 1] })
    expect(frontBlue! / front!).toBeCloseTo(0.3, 5)
  })
})

const roof = new Mesh(new BoxGeometry(20, 0.2, 20), new MeshBasicMaterial())
roof.position.y = 15
roof.updateMatrixWorld()
/** An atrium 20 m high and open to the outside, with uplights and sconces around a column. */
function hall(lamps: [x: number, y: number, z: number][]) {
  const rooms = new RoomLighting()
  rooms.build({
    bounds: new Box3(new Vector3(-10, -5, -10), new Vector3(10, 20, 10)),
    levels: [{ y: -5, building: 0 }],
    zones: [
      {
        id: 'atrium',
        levelIndex: 0,
        open: true,
        polygon: [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
        ],
      },
    ],
    covers: [{ object: roof, kind: 'ceiling' }],
    walls: [],
    openings: [],
    lamps: lamps.map(([x, y, z], i) => ({
      itemId: String(i),
      position: new Vector3(x, y, z),
      color: new Color(1, 0.72, 0.42),
      intensity: 5,
      range: 6,
      on: true,
    })),
    virtualLampsOn: false,
  } as RoomSceneInput)
  return rooms
}

const GOLD = [0.83, 0.61, 0.26]
const F0 = GOLD.map((c) => 0.04 + (c - 0.04) * 0.78)
type Metal = { rough?: number; stretch?: number }
/** The highlight on a brushed gold column, from the eye at the origin. */
function column(rooms: RoomLighting, { rough = 0.22, stretch = 0 }: Metal = {}) {
  const material = new MeshPhysicalNodeMaterial({ anisotropy: stretch })
  const node = Fn(() => {
    metalness.assign(0.78)
    roughness.assign(rough)
    ;(specularColorBlended as N).assign(
      mix(vec3(0.04), vec3(...(GOLD as [number, number, number])), metalness),
    )
    specularF90.assign(1)
    alphaT.assign(mix(roughness.pow2(), 1, stretch ** 2))
    // Brushed round the column, whose front faces the eye.
    ;(anisotropyT as N).assign(vec3(1, 0, 0))
    ;(anisotropyB as N).assign(vec3(0, 1, 0))
    return vec4(rooms.exteriorHighlightNode(builder(material)), 1)
  })() as Node<'vec4'>
  const run = cpuSurface(node)
  return (x: number, y: number, z = -4) => run([x, y, z], [0, 0, 1]).slice(0, 3)
}
const heights = Array.from({ length: 81 }, (_, i) => -4 + i * 0.1)

describe('a brushed gold column in an open hall', () => {
  // The mirror image of each lies on the column, at half its height.
  const lit = hall([
    [0, 3, -3.2],
    [0, -3, -3.2],
  ])

  test('gleams in the warm of its lamps instead of lying flat', () => {
    expect(lit['halls']).toHaveLength(1)
    const lampLight = cpuSurface(vec4(vec3(lit.exteriorMaskNode(int(0))), 1))
    expect(lampLight([0, 0, -4], [0, 0, 1])[0]).toBe(1)
    const at = column(lit)
    const profile = heights.map((y) => at(0, y))
    const peak = profile.reduce((best, c) => (luminance(c) > luminance(best) ? c : best))
    const median = profile.map(luminance).toSorted((a, b) => a - b)[40]!
    expect(luminance(peak)).toBeGreaterThan(0.5)
    expect(luminance(peak)).toBeGreaterThan(8 * median)
    // Gold once, not twice: the hue of the lamp times that of the metal.
    const lamp = new Color(1, 0.72, 0.42).toArray()
    for (const [i, j] of [
      [1, 0],
      [2, 0],
    ] as const)
      expect(peak[i]! / peak[j]!).toBeCloseTo((lamp[i]! * F0[i]!) / (lamp[j]! * F0[j]!), 1)
  })

  test('draws its highlights out along the brushing', () => {
    const width = (stretch: number) => {
      const at = column(lit, { stretch })
      const y = heights.reduce((best, h) =>
        luminance(at(0, h)) > luminance(at(0, best)) ? h : best,
      )
      return luminance(at(0.6, y)) / luminance(at(0, y))
    }
    expect(width(0.7)).toBeGreaterThan(2 * width(0))
  })

  test('fades as it gets rougher, and holds none where it is matte', () => {
    const best = [0.22, 0.4, 0.6, 0.7, 0.9].map((rough) => {
      const at = column(lit, { rough })
      return Math.max(...heights.map((y) => luminance(at(0, y))))
    })
    expect(best).toEqual(best.toSorted((a, b) => b - a))
    expect(best.slice(-2)).toEqual([0, 0])
  })

  test('loses a lamp smoothly at the end of its reach, and with its switch', () => {
    const row = [3, 4, 5, 5.5, 5.9, 6.1].map((distance) => {
      const at = column(hall([[0, 0, -4 + distance]]))
      return luminance(at(0, 0))
    })
    expect(row).toEqual(row.toSorted((a, b) => b - a))
    expect(row[4]!).toBeLessThan(0.02 * row[0]!)
    expect(row[5]).toBe(0)
    const off = hall([[0, 3, -3.2]])
    off.setLampStates(() => false)
    expect(heights.map((y) => luminance(column(off)(0, y)))).toEqual(heights.map(() => 0))
  })

  test('never burns out under many lamps', () => {
    const crowd = hall(Array.from({ length: 12 }, (_, i) => [(i - 6) * 0.05, 1, -3.4]))
    const at = column(crowd, { rough: 0.1 })
    const gain = crowd.lampGain.value * crowd.lampView.value
    for (const y of heights) expect(luminance(at(0, y))).toBeLessThanOrEqual(5 * gain)
  })
})

test('is compiled on Ultra alone, for what is opaque and in the room system', () => {
  const { value } = daylightRoomContext() as {
    value: { getLampHighlight(b: NodeBuilder): unknown }
  }
  const compiled = (material: object, renderer?: object) =>
    value.getLampHighlight(builder(material, renderer)) !== null
  const metal = new MeshStandardNodeMaterial({ metalness: 1 })
  const ground = new MeshStandardNodeMaterial()
  ground.userData.noRooms = true
  expect(compiled(metal)).toBe(true)
  expect(compiled(metal, lower)).toBe(false)
  expect(compiled(metal, { getMRT: () => ({ has: () => false }) })).toBe(false)
  expect(compiled(ground)).toBe(false)
  expect(compiled(new MeshStandardNodeMaterial({ transparent: true }))).toBe(false)
})
