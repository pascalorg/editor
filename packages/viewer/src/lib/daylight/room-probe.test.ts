import { afterEach, describe, expect, test } from 'bun:test'
import { BufferGeometry, Color, Float32BufferAttribute, Mesh, Vector3 } from 'three'
import { float, vec3, vec4 } from 'three/tsl'
import { cpuSurface } from './__tests__/node-cpu'
import { RoomLighting, type RoomSceneInput } from './rooms'
import { daylightUniforms } from './runtime'
import { atrium, block, rect } from './vertical-daylight.fixture'

const { ultraNightGlow, cameraOutside, lampLevel } = daylightUniforms
const gates = [ultraNightGlow, cameraOutside, lampLevel]
const before = gates.map(({ value }) => value)
afterEach(() => {
  for (const [i, gate] of gates.entries()) gate.value = before[i]!
})
const hours = [
  { hour: 'noon', night: 0 },
  { hour: 'dusk', night: 1 },
]
const at = (night: number, outside: number) => {
  ultraNightGlow.value = lampLevel.value = night
  cameraOutside.value = outside
}

/** The way a face is turned, and the room it is lit as: undefined for the outside. */
type Look = (position: number[], normal: number[]) => string | undefined

function look(input: RoomSceneInput) {
  const rooms = new RoomLighting()
  rooms.build(input)
  rooms.updateSky(
    () => new Color(1, 1, 1),
    new Vector3(0, 1, 0),
    new Color(1, 1, 1),
    1 - lampLevel.value,
  )
  const probe = rooms.probeHeader(rooms.probeRoomNode()).room
  const index = cpuSurface(vec4(vec3(float(probe)), 1))
  const lit = cpuSurface(rooms.lightingNode(rooms.probeRoomNode()))
  const room: Look = (position, normal) =>
    rooms.rooms[Math.round(index(position, normal)[0]!)]?.zone.id
  return { rooms, room, lit }
}

/**
 * A lit living room 4 × 4 m, its walls `thick` around that, a bedroom behind a 7 cm partition at
 * x = 4 and in its west wall a window from z = 1.5 to 2.5.
 */
function house(thick: number, shift = 0): RoomSceneInput {
  const [x0, x1, z0, z1] = [shift, shift + 8, shift, shift + 4]
  const wall = (min: [number, number, number], max: [number, number, number]) => ({
    object: block(min, max),
    levelIndex: 0,
  })
  const [low, high] = [shift + 1.5, shift + 2.5]
  const glass = block([x0 - thick / 2 - 0.01, 0.9, low], [x0 - thick / 2 + 0.01, 2.1, high])
  glass.userData.slotId = 'glass'
  return {
    ...atrium(0),
    levels: [{ y: 0, building: 0 }],
    zones: [
      { id: 'living', levelIndex: 0, polygon: rect(x0, z0, x0 + 4 - 0.035, z1) },
      { id: 'bedroom', levelIndex: 0, polygon: rect(x0 + 4 + 0.035, z0, x1, z1) },
    ],
    covers: [
      {
        object: block([x0 - thick, 2.7, z0 - thick], [x1 + thick, 2.9, z1 + thick]),
        kind: 'roof',
      },
    ],
    walls: [
      wall([x0 - thick, 0, z0 - thick], [x1 + thick, 2.7, z0]),
      wall([x0 - thick, 0, z1], [x1 + thick, 2.7, z1 + thick]),
      wall([x1, 0, z0], [x1 + thick, 2.7, z1]),
      wall([x0 - thick, 0, z0], [x0, 2.7, low]),
      wall([x0 - thick, 0, high], [x0, 2.7, z1]),
      wall([x0 - thick, 0, low], [x0, 0.9, high]),
      wall([x0 - thick, 2.1, low], [x0, 2.7, high]),
      wall([x0 + 4 - 0.035, 0, z0], [x0 + 4 + 0.035, 2.7, z1]),
    ],
    openings: [{ object: glass, kind: 'window', id: 'window' }],
    lamps: ['living', 'bedroom'].map((itemId, i) => ({
      itemId,
      position: new Vector3(x0 + 2 + i * 4, 2.4, z0 + 2),
      color: new Color(1, 0.8, 0.6),
      intensity: 10,
      range: 6,
      on: true,
    })),
  }
}

describe.each(hours)('a house at $hour', ({ night }) => {
  // The map has cells of 10 cm: a wall may stand anywhere on them.
  const shifts = [0, 0.02, 0.05, 0.08]

  test.each([0.11, 0.3])('its walls of %d m are outside on their outer face alone', (thick) => {
    for (const outside of [0, 1]) {
      at(night, outside)
      for (const shift of shifts) {
        const { room } = look(house(thick, shift))
        for (let z = 0.15; z < 3.9; z += 0.45) {
          const on = (x: number, facing: number, y = 1.4) =>
            room([x + shift, y, z + shift], [facing, 0, 0])
          expect(on(-thick, -1)).toBeUndefined()
          expect(on(8 + thick, 1)).toBeUndefined()
          expect(on(0, 1)).toBe('living')
          expect(on(8, -1)).toBe('bedroom')
          // Either side of a thin partition is of the room before it, not of the one behind.
          expect(on(4 - 0.035, -1)).toBe('living')
          expect(on(4 + 0.035, 1)).toBe('bedroom')
        }
      }
    }
  })

  test.each([0.11, 0.3])(
    'through a window in a wall of %d m each side keeps its light',
    (thick) => {
      const sides = [0, 1].map((outside) => {
        at(night, outside)
        const { room, lit } = look(house(thick))
        const [pane, z] = [-thick / 2, 2]
        // The frame of the window: its own two faces, and what stands on the sill inside.
        expect(room([pane - 0.03, 1.5, z], [-1, 0, 0])).toBeUndefined()
        expect(room([pane + 0.03, 1.5, z], [1, 0, 0])).toBe('living')
        expect(room([0.02, 0.92, z], [0, 1, 0])).toBe('living')
        const [facade, back] = [
          lit([-thick, 1.4, 1], [-1, 0, 0]),
          lit([4 - 0.035, 1.4, z], [-1, 0, 0]),
        ]
        // All of the sky and none of the lamps on the facade, whoever looks at it from wherever.
        expect(facade[3]).toBe(1)
        expect(back[3]).toBeLessThan(0.5)
        expect(back[0]).toBeGreaterThan(0.05)
        return [facade, back]
      })
      expect(sides[0]).toEqual(sides[1]!)
    },
  )

  test('what stands over its ceiling is outside', () => {
    at(night, 1)
    const { room } = look(house(0.3))
    expect(room([2, 2.7, 2], [0, -1, 0])).toBe('living')
    expect(room([2, 2.9, 2], [0, 1, 0])).toBeUndefined()
    expect(room([2, 3.6, 2], [1, 0, 0])).toBeUndefined()
  })
})

/** A roof over 0…8 × 0…8 m from `eaves` at x = 0 and 8 up to `ridge` in the middle, 25 cm thick. */
function pitched(eaves: number, ridge: number) {
  const positions: number[] = []
  const quad = (points: number[][]) => {
    const [a, b, c, d] = points as [number[], number[], number[], number[]]
    positions.push(...a, ...b, ...c, ...a, ...c, ...d)
  }
  for (const lift of [0, 0.25]) {
    const [low, high] = [eaves + lift, ridge + lift]
    const west = [
      [0, low, 0],
      [4, high, 0],
      [4, high, 8],
      [0, low, 8],
    ]
    const east = [
      [4, high, 0],
      [8, low, 0],
      [8, low, 8],
      [4, high, 8],
    ]
    for (const side of [west, east]) quad(lift ? [...side].reverse() : side)
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  const mesh = new Mesh(geometry, block([0, 0, 0], [1, 1, 1]).material)
  mesh.updateMatrixWorld(true)
  return mesh
}

/** A kitchen under a ceiling at `ceiling`, beside a house whose upper floor lies at 3.68 m. */
function wing(ceiling: number): RoomSceneInput {
  return {
    ...atrium(0),
    levels: [0, 3.68].map((y) => ({ y, building: 0 })),
    zones: [
      { id: 'kitchen', levelIndex: 0, polygon: rect(0, 0, 8, 8) },
      { id: 'bedroom', levelIndex: 1, polygon: rect(8, 0, 14, 8) },
    ],
    covers: [
      {
        object: block([0, ceiling, 0], [8, ceiling + 0.05, 8]),
        kind: 'ceiling',
        levelIndex: 0,
        // A chute, under one of the columns that measure the ceiling.
        holes: [rect(1, 1, 1.7, 1.7)],
      },
      { object: block([8, 6.5, 0], [14, 6.6, 8]), kind: 'ceiling', levelIndex: 1 },
      { object: pitched(ceiling + 0.3, ceiling + 2.5), kind: 'roof' },
    ],
    walls: [],
    openings: [],
  }
}

describe.each(hours)('a room ends at its own ceiling at $hour', ({ night }) => {
  test('a storey that begins just under it takes neither its roof nor a dormer on that for it', () => {
    at(night, 1)
    const { room, rooms } = look(wing(3.81))
    expect(room([0.05, 3.79, 4], [1, 0, 0])).toBe('kitchen')
    expect(room([4, 3.81, 4], [0, -1, 0])).toBe('kitchen')
    // Up the slope, on the side of a dormer and in front of it.
    for (const x of [1, 3, 5, 7]) expect(room([x, 5, 4], [0.5, 0.86, 0])).toBeUndefined()
    expect(room([3, 5.2, 4], [0, 0, 1])).toBeUndefined()
    expect(room([3, 5.2, 4], [-1, 0, 0])).toBeUndefined()
    expect(room([8.4, 5.2, 4], [1, 0, 0])).toBe('bedroom')
    // Neither does a lamp on that roof light the kitchen.
    expect(rooms.roomAt(new Vector3(4, 5.2, 4))).toBe(-1)
    expect(rooms.rooms[rooms.roomAt(new Vector3(4, 3.8, 4))]!.zone.id).toBe('kitchen')
  })

  test('a hall two storeys high goes on to its ceiling', () => {
    at(night, 1)
    const { room } = look(wing(6.4))
    for (const y of [1, 3.7, 5, 6.35]) expect(room([0.05, y, 4], [1, 0, 0])).toBe('kitchen')
    expect(room([4, 6.4, 4], [0, -1, 0])).toBe('kitchen')
    // The roof over a low side of it, and a table on a gallery.
    expect(room([0.4, 6.2, 4], [-0.55, 0.83, 0])).toBeUndefined()
    expect(room([4, 4.4, 4], [0, 1, 0])).toBe('kitchen')
    expect(room([4, 7.5, 4], [1, 0, 0])).toBeUndefined()
  })

  test('under a bare roof it goes on to the ridge', () => {
    at(night, 0)
    const scene = wing(3)
    scene.levels = scene.levels.slice(0, 1)
    scene.zones = scene.zones.slice(0, 1)
    scene.covers = [{ object: pitched(3, 7), kind: 'roof' }]
    const { room } = look(scene)
    for (const [x, y] of [
      [0.1, 3.1],
      [2, 5],
      [3.9, 6.9],
    ] as const)
      expect(room([x, y, 4], [0.7, -0.7, 0])).toBe('kitchen')
    expect(room([3.95, 6.8, 0.02], [0, 0, 1])).toBe('kitchen')
    expect(room([4, 7.6, 4], [1, 0, 0])).toBeUndefined()
  })

  test('the edge of a slab that its void passes is still in it', () => {
    at(night, 0)
    // Slab from 0 to 6 m, 2.8 to 3 m high, open from there to 10 m.
    const { room } = look(atrium(4))
    for (const y of [2.79, 2.9, 2.99]) expect(room([6, y, 4], [1, 0, 0])).toBe('hall')
  })
})
