import { afterEach, describe, expect, test } from 'bun:test'
import { Box3, BoxGeometry, Color, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { int, normalWorld, positionWorld, uniform, vec4 } from 'three/tsl'
import { buildFragment, cpuSurface } from './__tests__/node-cpu'
import { calibrateCaptureLight } from './capture-light'
import { hallShare } from './hall-light'
import { practicalIrradianceDelta } from './ies-profiles'
import { ROOM_HEADER_STRIDE, RoomLighting, type RoomSceneInput } from './rooms'
import { daylightUniforms } from './runtime'

const { ultraHallBounce } = daylightUniforms
afterEach(() => {
  ultraHallBounce.value = 0
})

const UP = [0, 1, 0]
const DOWN = [0, -1, 0]
const EAST = [1, 0, 0]
const WEST = [-1, 0, 0]

const material = new MeshBasicMaterial()
/** A box from its lowest to its highest corner. */
function box(min: [number, number, number], max: [number, number, number]) {
  const size = max.map((v, i) => v - min[i]!) as [number, number, number]
  const mesh = new Mesh(new BoxGeometry(...size), material)
  mesh.position.set(...(min.map((v, i) => v + size[i]! / 2) as [number, number, number]))
  mesh.updateMatrixWorld(true)
  return mesh
}
const lamp = (itemId: string, x: number, y: number, z: number, intensity = 5) => ({
  itemId,
  position: new Vector3(x, y, z),
  color: new Color(1, 0.6, 0.3),
  intensity,
  range: 5,
  on: true,
})
const rect = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

/** The light of every room and lamp of `rooms` as they are now, as the scene pass computes it. */
function shading(rooms: RoomLighting, probe?: number[]) {
  const room = uniform(0, 'int')
  const indoors = cpuSurface(vec4(rooms.lightingNode(room).xyz, 1), probe)
  const outdoors = cpuSurface(vec4(rooms.exteriorLampsNode(positionWorld, normalWorld), 1))
  return {
    in(index: number, position: number[], normal: number[]) {
      room.value = index
      return indoors(position, normal).slice(0, 3)
    },
    out: (position: number[], normal: number[]) => outdoors(position, normal).slice(0, 3),
  }
}

const HALL = 0
const BATH = 1
/**
 * A hall 12 × 12 m and 6 m high with a doorway in its east wall, to a bathroom 3 × 3.5 m and 2.7 m
 * high. Lamps by the west wall of the hall, one in the bathroom.
 */
function house() {
  const rooms = new RoomLighting()
  rooms.build({
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(15, 6, 12)),
    levels: [{ y: 0, building: 0 }],
    zones: [
      { id: 'hall', levelIndex: 0, polygon: rect(0, 0, 12, 12) },
      { id: 'bath', levelIndex: 0, polygon: rect(12, 4, 15, 7.5) },
    ],
    covers: [
      { object: box([0, 6, 0], [12, 6.2, 12]), kind: 'ceiling' },
      { object: box([12.1, 2.7, 4], [15, 2.9, 7.5]), kind: 'ceiling' },
    ],
    walls: [
      box([-0.1, 0, 0], [0, 6, 12]),
      box([0, 0, -0.1], [12, 6, 0]),
      box([0, 0, 12], [12, 6, 12.1]),
      box([11.95, 0, 0], [12.05, 6, 5]),
      box([11.95, 0, 6], [12.05, 6, 12]),
      box([12, 0, 3.9], [15, 2.7, 4]),
      box([12, 0, 7.5], [15, 2.7, 7.6]),
      box([15, 0, 4], [15.1, 2.7, 7.5]),
    ].map((object) => ({ object, levelIndex: 0 })),
    openings: [],
    lamps: [lamp('a', 1.5, 2.2, 2), lamp('b', 1.5, 2.2, 10), lamp('c', 14, 2.2, 6)],
    virtualLampsOn: false,
  } as RoomSceneInput)
  return rooms
}

describe('the lamp light between the surfaces of a hall', () => {
  // In the far corner no lamp of the hall reaches the wall.
  const corner = [11.5, 5, 11.5]

  test('carries further on an Ultra night, and stays exact in a small room and below Ultra', () => {
    const rooms = house()
    expect(rooms.rooms.map((room) => room.enclosed)).toEqual([true, true])
    const samples = () => {
      const light = shading(rooms)
      return {
        corner: light.in(HALL, corner, WEST),
        ceiling: light.in(HALL, [6, 5.9, 11], DOWN),
        pool: light.in(HALL, [1.5, 0, 2], UP),
        bath: [UP, DOWN, EAST, WEST].map((face) => light.in(BATH, [14, 1, 6.5], face)),
      }
    }
    const high = samples()
    ultraHallBounce.value = 1
    const ultra = samples()
    expect(high.corner[0]).toBeGreaterThan(0)
    // Slightly under the full gain: the soft clamp of all lamp light comes after it.
    for (const at of ['corner', 'ceiling'] as const)
      for (const i of [0, 1, 2]) expect(ultra[at][i]! / high[at][i]!).toBeCloseTo(2.5, 1)
    // What a lamp lights itself hardly changes.
    expect(ultra.pool[0]! / high.pool[0]!).toBeLessThan(1.15)
    expect(ultra.bath).toEqual(high.bath)

    // Below Ultra the gain a hall holds changes nothing.
    ultraHallBounce.value = 0
    const slot = (HALL * ROOM_HEADER_STRIDE + 4) * 4 + 3
    expect(rooms['data'][slot]).toBe(2.5)
    rooms['data'][slot] = 1
    expect(samples()).toEqual(high)
  })

  test('grows as much when it comes from the room probes', () => {
    const rooms = house()
    rooms.gi.published.value = 1
    rooms.gi.presented.value = 1
    rooms.gi.lastPublished.value = -1
    rooms.rooms.forEach((room, i) => {
      room.skyVisibility = 1
      rooms['data'][(i * ROOM_HEADER_STRIDE + 2) * 4 + 3] = 1
      rooms.markRoomGIPublished(i)
    })
    const light = shading(rooms, [0.06, 0, 0, 0])
    const analytical = shading(house())
    const samples = () => [light.in(HALL, corner, WEST)[0]!, light.in(BATH, [14, 2, 7], DOWN)[0]!]
    const [hall, bath] = samples()
    // The probes took over from the light every point of a room shares.
    expect(hall).not.toBeCloseTo(analytical.in(HALL, corner, WEST)[0]!, 3)
    expect(hall).toBeGreaterThan(0.02)
    ultraHallBounce.value = 1
    expect(samples()[0]! / hall!).toBeCloseTo(2.5, 6)
    expect(samples()[1]).toBe(bath!)
  })

  test('meets the light of the next room in the doorway', () => {
    const rooms = house()
    expect(rooms.openings).toHaveLength(1)
    ultraHallBounce.value = 1
    const light = shading(rooms)
    const threshold = [rooms.openings[0]!.center.x, 0, rooms.openings[0]!.center.z]
    const [hall, bath] = [HALL, BATH].map((room) => light.in(room, threshold, UP))
    expect(hall![0]).toBeGreaterThan(0)
    for (const i of [0, 1, 2]) expect(hall![i]).toBeCloseTo(bath![i]!, 6)
  })

  test('counts in the soft clamp that the light profiles of fittings are corrected after', () => {
    const { uniforms } = buildFragment(
      vec4(practicalIrradianceDelta(house(), {}, int(HALL), true), 1),
    )
    const read = uniforms.fragment.map(({ node }) => node as unknown)
    expect(read).toContain(ultraHallBounce)
  })

  test('goes out with the lamps, and never enters the exposure or a probe', () => {
    const rooms = house()
    const metered = () => rooms.rooms.map((_, i) => rooms.meter(i, 0.02))
    const before = metered()
    ultraHallBounce.value = 1
    expect(metered()).toEqual(before)
    const dim = () => shading(rooms).in(HALL, corner, WEST)
    const full = dim()
    const restore = calibrateCaptureLight()
    const captured = dim()
    restore()
    expect(dim()).toEqual(full)
    ultraHallBounce.value = 0
    expect(dim()).toEqual(captured)
    ultraHallBounce.value = 1
    rooms.setLampStates(() => false)
    expect(dim()).toEqual([0, 0, 0])
    expect(rooms['data'][(HALL * ROOM_HEADER_STRIDE + 4) * 4 + 3]).toBe(1)
  })
})

test('a space becomes a hall by its floor or its height, open-plan members together', () => {
  const space = (area: number, height: number, floor = 3) => ({
    area,
    centroid: new Vector3(0, floor, 0),
    ceilingY: floor + height,
  })
  const share = (area: number, height: number) => hallShare([space(area, height)])
  expect(share(11, 2.7)).toBe(0)
  expect(share(40, 3.5)).toBe(0)
  expect(share(625, 3.2)).toBe(1)
  expect(share(60, 6.7)).toBe(1)
  const grown = [40, 45, 55, 60].map((area) => share(area, 2.7))
  expect(grown).toEqual(grown.toSorted((a, b) => a - b))
  expect(share(50, 2.7)).toBeCloseTo(0.5, 10)
  expect(hallShare([space(35, 2.7), space(30, 2.7)])).toBe(1)
})

/**
 * An atrium 20 × 20 m under a roof at 40 m, above a storey 7 m high, lit by wall lamps up to 30 m.
 */
function atrium({
  roofed = true,
  top = 40,
  lamps = 24,
  polygon = rect(-10, -10, 10, 10),
  corners = rect(-9, -9, 9, 9),
} = {}) {
  const rooms = new RoomLighting()
  rooms.build({
    bounds: new Box3(new Vector3(-10, 0, -10), new Vector3(10, top, 10)),
    levels: [
      { y: 0, building: 0 },
      { y: 7, building: 0 },
      { y: 14, building: 0 },
    ],
    zones: [{ id: 'atrium', levelIndex: 1, polygon, open: true }],
    covers: roofed ? [{ object: box([-10, top, -10], [10, top + 0.2, 10]), kind: 'roof' }] : [],
    walls: [],
    openings: [],
    lamps: Array.from({ length: lamps }, (_, i) =>
      lamp(String(i), corners[i % 4]![0], 8 + (i % 12) * 2, corners[i % 4]![1]),
    ),
    virtualLampsOn: false,
  } as RoomSceneInput)
  return rooms
}

describe('a tall roofed space open to the outside', () => {
  // Between the lamps, at the height of storeys its own room does not reach.
  const middle = [
    [0, 9, 0],
    [2, 16, 0],
    [0, 28, 2],
  ]

  test('is dark between its lamps below Ultra, and holds their light on an Ultra night', () => {
    const rooms = atrium()
    expect(rooms.rooms[0]!.enclosed).toBe(false)
    expect(rooms.exteriorLamps).toHaveLength(24)
    const { out } = shading(rooms)
    for (const at of middle) expect(out(at, EAST)).toEqual([0, 0, 0])
    ultraHallBounce.value = 1
    const [low, , high] = middle.map((at) => out(at, EAST))
    expect(low![0]).toBeGreaterThan(0.02)
    // Warm like the lamps, and the same up the shaft.
    expect(low![2]! / low![0]!).toBeCloseTo(0.3, 5)
    expect(high).toEqual(low!)
    // Ceilings catch more of it than floors.
    expect(out(middle[1]!, DOWN)[0]).toBeGreaterThan(out(middle[1]!, UP)[0]!)
  })

  test('keeps it off the outer face of its walls, the storey below and the ground around', () => {
    ultraHallBounce.value = 1
    const { out } = shading(atrium())
    const inner = out([9.9, 35, 0], WEST)
    expect(inner[0]).toBeGreaterThan(0)
    expect(out([10.2, 35, 0], EAST)).toEqual([0, 0, 0])
    expect(out([0, 6.7, 0], DOWN)).toEqual([0, 0, 0])
    expect(out([0, 0, 0], UP)).toEqual([0, 0, 0])
    expect(out([14, 7, 0], UP)).toEqual([0, 0, 0])
    expect(out([0, 40.3, 0], UP)).toEqual([0, 0, 0])
    // Without a hard edge.
    const fade = [9.5, 10.5, 11, 11.5, 12].map((x) => out([x, 35, 0], [0, 0, 1])[0]!)
    expect(fade).toEqual(fade.toSorted((a, b) => b - a))
    expect(fade.at(-1)).toBe(0)
    expect(fade[2]).toBeCloseTo(fade[0]! / 2, 2)
  })

  // The footprint of the Burj atrium: a bowed front, which its bounding box overshoots.
  const bowed: [number, number][] = [
    [-10, -10],
    [10, -10],
    [10, 5],
    [6, 7.6],
    [0, 8.5],
    [-6, 7.6],
    [-10, 5],
  ]
  const turned = (degrees: number, points: readonly [number, number][]) => {
    const [cos, sin] = [Math.cos, Math.sin].map((f) => f((degrees * Math.PI) / 180))
    return points.map(([x, z]): [number, number] => [x * cos! + z * sin!, z * cos! - x * sin!])
  }
  // Its court is outside.
  const u: [number, number][] = [
    [-10, -10],
    [10, -10],
    [10, 10],
    [5, 10],
    [5, -5],
    [-5, -5],
    [-5, 10],
    [-10, 10],
  ]
  test.each([
    ['bowed', 0, bowed],
    ['bowed and turned', 35, bowed],
    ['U-shaped', 0, u],
    ['U-shaped and turned', 200, u],
  ] as const)('follows its outline when that is %s', (_, degrees, outline) => {
    ultraHallBounce.value = 1
    const polygon = turned(degrees, outline)
    const rooms = atrium({ polygon, corners: turned(degrees, rect(-8, -8, 8, 3)) })
    const { out } = shading(rooms)
    polygon.forEach(([x, z], i) => {
      const [nx, nz] = polygon[(i + 1) % polygon.length]!
      const length = Math.hypot(nx - x, nz - z)
      const away = [(nz - z) / length, 0, (x - nx) / length]
      const inwards = away.map((v) => -v)
      // Above the reach of the lamps themselves.
      const wall = [(x + nx) / 2, 37, (z + nz) / 2]
      const off = (distance: number) => wall.map((v, axis) => v + away[axis]! * distance)
      expect(out(off(0.2), away)).toEqual([0, 0, 0])
      expect(out(off(-0.2), inwards)[0]).toBeGreaterThan(0.02)
    })
  })

  test('goes out lamp by lamp', () => {
    ultraHallBounce.value = 1
    const rooms = atrium()
    const held = () => shading(rooms).out(middle[1]!, EAST)[0]!
    const full = held()
    rooms.setLampStates((l) => Number(l.itemId) < 12)
    const half = held()
    expect(half).toBeLessThan(full * 0.6)
    expect(half).toBeGreaterThan(full * 0.4)
    rooms.setLampStates(() => false)
    expect(held()).toBe(0)
  })

  test('is neither a courtyard, nor a porch, nor a dark shaft', () => {
    ultraHallBounce.value = 1
    const lit = (rooms: RoomLighting) => shading(rooms).out([0, 8.5, 0], EAST)
    expect(lit(atrium({ roofed: false }))).toEqual([0, 0, 0])
    expect(lit(atrium({ top: 10 }))).toEqual([0, 0, 0])
    expect(lit(atrium({ lamps: 0 }))).toEqual([0, 0, 0])
  })
})

test('a tall enclosed shaft, whose bounce is drawn at the level of one storey, is not flooded', () => {
  const rooms = new RoomLighting()
  const shaft = (height: number) => {
    rooms.lampGain.value = 1.85
    rooms.build({
      bounds: new Box3(new Vector3(0, 0, 0), new Vector3(10, height, 10)),
      levels: [{ y: 0, building: 0 }],
      zones: [{ id: 'shaft', levelIndex: 0, polygon: rect(0, 0, 10, 10) }],
      covers: [{ object: box([0, height, 0], [10, height + 0.2, 10]), kind: 'roof' }],
      walls: [],
      openings: [],
      lamps: [],
      virtualLampsOn: true,
    } as RoomSceneInput)
    return rooms.rooms[0]!.hallGain
  }
  expect(shaft(6)).toBe(2.5)
  expect(shaft(150)).toBeLessThan(1.2)
})
