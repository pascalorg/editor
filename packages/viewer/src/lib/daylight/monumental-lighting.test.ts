import { afterEach, describe, expect, test } from 'bun:test'
import { Vector3 } from 'three'
import { uniform, vec4 } from 'three/tsl'
import { cpuSurface } from './__tests__/node-cpu'
import { feedLamps, type LampFeedLight, lampFeeds } from './room-scene'
import { RoomLighting, type RoomSceneInput } from './rooms'
import { daylightUniforms } from './runtime'
import { atrium, block, cathedral, rect } from './vertical-daylight.fixture'

type Light = Partial<Omit<LampFeedLight, 'getWorldPosition'>> & { at: [number, number, number] }

const feeds: Parameters<typeof lampFeeds.add>[0][] = []
afterEach(() => {
  daylightUniforms.ultraHallBounce.value = 0
  for (const feed of feeds.splice(0)) lampFeeds.delete(feed)
})

/** Lamps as a scene's item lights hand them over. */
function hang(...lights: Light[]) {
  const sources = lights.map(({ at, ...light }, i) => ({
    key: `lamp-${i}`,
    color: '#ffd2a0',
    distance: 24,
    peak: 800,
    ...light,
    getWorldPosition: (out: Vector3) => !!out.set(...at),
  }))
  const feed = { lights: () => sources, intensity: () => 1 }
  lampFeeds.add(feed)
  feeds.push(feed)
  const lamps = feedLamps()
  lampFeeds.delete(feed)
  return lamps
}

function light(input: RoomSceneInput, lamps = input.lamps) {
  const rooms = new RoomLighting()
  rooms.build({ ...input, lamps })
  const room = uniform(0, 'int')
  const shader = () => cpuSurface(vec4(rooms.lightingNode(room).xyz, 1))
  let shade = shader()
  let revision = rooms.lightingRevision
  const index = (id: string) => rooms.rooms.findIndex(({ zone }) => zone.id === id)
  return {
    rooms,
    room: (id: string) => rooms.rooms[index(id)]!,
    /** The scene's own lamps in a room's list, without the unlit one made up for a room with none. */
    lamps: (id: string) => rooms.rooms[index(id)]!.lamps.filter(({ itemId }) => itemId),
    /** What a surface of a room gets, as the scene pass computes it. */
    at(id: string, position: number[], normal: number[]) {
      if (revision !== rooms.lightingRevision) shade = shader()
      revision = rooms.lightingRevision
      room.value = index(id)
      return shade(position, normal).slice(0, 3)
    },
  }
}

/** The nave over a crypt, with a floor between the two that has no hole. */
function nave(storeyZones = true) {
  const scene = cathedral({ storeyZones })
  scene.levels = [...scene.levels, { y: -4, building: 0 }]
  scene.zones.push({ id: 'crypt', levelIndex: 3, polygon: rect(0, 6, 30, 18) })
  scene.covers.push({ object: block([0, -0.3, 0], [30, 0, 24]), kind: 'slab', levelIndex: 0 })
  for (const [min, max] of [
    [
      [-0.15, -4, 6],
      [0.15, -0.3, 18],
    ],
    [
      [29.85, -4, 6],
      [30.15, -0.3, 18],
    ],
    [
      [0, -4, 5.85],
      [30, -0.3, 6.15],
    ],
    [
      [0, -4, 17.85],
      [30, -0.3, 18.15],
    ],
  ] as [[number, number, number], [number, number, number]][])
    scene.walls.push({ object: block(min, max), levelIndex: 3 })
  return scene
}
const CHANDELIERS: Light[] = [5, 15, 25].map((x) => ({ at: [x, 14.5, 12] }))
const UP = [0, 1, 0]
const DOWN = [0, -1, 0]
const NORTH = [0, 0, 1]
const WEST = new Vector3(-1, 0, 0)

describe('the reach of a lamp', () => {
  test('is the one it was given, and what it was for every lamp of a house', () => {
    const at: Light['at'] = [0, 0, 0]
    const range = (distance: number) => hang({ at, distance })[0]!.range
    expect([0, 1, 2.5, 4, 5.5, 9].map(range)).toEqual([5.5, 2.5, 2.5, 4, 5.5, 9])
    expect([12, 24, 28].map(range)).toEqual([12, 24, 28])
    expect(range(55)).toBe(32)
  })

  test('colour, cone and level come through as authored', () => {
    const spot = { direction: [0, -1, 0], angle: 60, softness: 0.5 } as const
    const [lamp] = hang({ at: [0, 9, 0], color: '#ff8040', peak: 900, spot })
    expect(`#${lamp!.color.getHexString()}`).toBe('#ff8040')
    expect(lamp!.candela).toBe(900)
    expect(lamp!.spot!.direction.toArray()).toEqual([0, -1, 0])
    expect(lamp!.spot!.cosOuter).toBeCloseTo(Math.cos(Math.PI / 6), 12)
    expect(lamp!.spot!.cosInner).toBeCloseTo(Math.cos(Math.PI / 12), 12)
  })

  test('lights a façade from 20 m away', () => {
    const floodlight = (distance: number) => {
      const rooms = new RoomLighting()
      rooms.build({ ...cathedral(), lamps: hang({ at: [-20, 5, 12], distance }) })
      expect(rooms.exteriorLamps).toHaveLength(1)
      const wall = cpuSurface(
        vec4(rooms.exteriorLampsNode(uniform(new Vector3(-0.15, 5, 12)), uniform(WEST)), 1),
      )
      return wall([-0.15, 5, 12], [-1, 0, 0])[0]!
    }
    expect(floodlight(9)).toBe(0)
    expect(floodlight(28)).toBeGreaterThan(0)
  })
})

describe('lamps in a volume of several storeys', () => {
  test('a chandelier 14.5 m up lights the floor of the nave and its vaults, not the crypt', () => {
    const dark = light(nave(), [])
    const lit = light(nave(), hang(...CHANDELIERS))
    const places = [
      ['nave', [15, 0, 12], UP],
      ['nave', [12, 4, 17.6], [0, 0, -1]],
      ['nave 2', [15, 26, 6.15], NORTH],
      ['nave 2', [15, 33, 12], DOWN],
    ] as const
    for (const [id, position, normal] of places) {
      expect(dark.at(id, [...position], [...normal])).toEqual([0, 0, 0])
      const [r, g, b] = lit.at(id, [...position], [...normal])
      expect(r!).toBeGreaterThan(0.05)
      expect(r!).toBeGreaterThan(g!)
      expect(g!).toBeGreaterThan(b!)
    }
    expect(lit.lamps('nave').map(({ itemId }) => itemId)).toEqual(['lamp-0', 'lamp-1', 'lamp-2'])
    expect(lit.lamps('crypt')).toEqual([])
    for (const [position, normal] of [
      [[15, -4, 12], UP],
      [[15, -0.3, 12], DOWN],
    ] as const)
      expect(lit.at('crypt', [...position], [...normal])).toEqual([0, 0, 0])
  })

  test('the light runs on without a step where one storey ends and the next begins', () => {
    for (const hall of [0, 1]) {
      daylightUniforms.ultraHallBounce.value = hall
      const { at } = light(nave(), hang(...CHANDELIERS))
      for (const [below, above, y] of [
        ['nave', 'nave 1', 11],
        ['nave 1', 'nave 2', 22],
      ] as const)
        for (const z of [8, 12, 16]) {
          // The west wall, clear of the arcades.
          const [under, over] = [below, above].map((id) => at(id, [0.15, y, z], [1, 0, 0])[0]!)
          expect(under!).toBeGreaterThan(0.05)
          expect(Math.abs(under! / over! - 1)).toBeLessThan(0.02)
        }
    }
  })

  test('its light thins out with distance, as in a nave drawn as one zone', () => {
    const { at } = light(nave(), hang(...CHANDELIERS))
    const [near, far] = [9, 1].map((y) => at('nave', [15, y, 6.15], NORTH)[0]!)
    expect(near!).toBeGreaterThan(far!)
    const whole = light(nave(false), hang(...CHANDELIERS)).at('nave', [15, 1, 6.15], NORTH)[0]!
    expect(far! / whole).toBeGreaterThan(0.6)
    expect(far! / whole).toBeLessThan(1.6)
  })

  test('the meter of a storey counts the light it gets from another', () => {
    const { rooms, room, lamps } = light(nave(), hang(...CHANDELIERS))
    expect(room('nave').lampE).toBeGreaterThan(0)
    expect(room('nave').lampE).toBeLessThan(room('nave 1').lampE)
    const lit = rooms.meter(0, 0)
    expect(lit).toBeGreaterThan(0)
    expect(rooms.uploadedLampCount).toBe(3)
    rooms.setLampStates(() => false)
    expect(rooms.meter(0, 0)).toBe(0)
  })

  test('a storey with an unlit lamp of its own is metered by what the others bring', () => {
    const { rooms, room, lamps } = light(nave(), hang(...CHANDELIERS))
    const top = room('nave 2')
    expect(top.lamps.length).toBeGreaterThan(lamps('nave 2').length)
    const brought = lamps('nave 2').reduce((sum, lamp) => sum + lamp.carried!.light, 0)
    expect(brought).toBeLessThan(top.lampE / 2)
    const index = rooms.rooms.indexOf(top)
    expect(rooms.lampFraction(index) * top.lampE).toBeCloseTo(brought, 10)
    expect(rooms.lampFraction(rooms.rooms.indexOf(room('nave')))).toBeCloseTo(1, 10)
  })

  test('one switch turns a lamp off in every storey, and names them all as changed', () => {
    const { rooms, room, at } = light(nave(), hang(...CHANDELIERS))
    const affected = new Set<number>()
    expect(rooms.setLampStates(() => false, affected)).toBe(true)
    for (const id of ['nave', 'nave 1', 'nave 2']) {
      expect(affected.has(rooms.rooms.indexOf(room(id)))).toBe(true)
      expect(at(id, [15, 12, 6.15], NORTH)).toEqual([0, 0, 0])
    }
    expect(affected.has(rooms.rooms.indexOf(room('crypt')))).toBe(false)
  })

  test('a change of quality tier keeps the lamps of the other storeys and adds none', () => {
    const { rooms, room, lamps } = light(nave(), hang(...CHANDELIERS))
    const lampE = room('nave').lampE
    for (const gain of [2, 1, 2, 1]) {
      rooms.lampGain.value = gain
      rooms.setLampStates(() => true)
      expect(lamps('nave')).toHaveLength(3)
    }
    expect(room('nave').lampE).toBeCloseTo(lampE, 12)
  })

  test('an incremental build finds the same lamps, and drops them with the hole', () => {
    const input = atrium(0)
    const slab = input.covers.at(-1)!
    slab.holes = [rect(3, 1, 8, 7)]
    input.lamps = hang({ at: [5.5, 5, 4], distance: 8 })
    const { rooms, room, lamps } = light(input)
    const rebuild = () => {
      const job = rooms.prepare(input)
      while (!job.advance(8)) {}
      return job.commit() as Set<number> | null
    }
    const before = room('hall').lampE
    expect(before).toBeGreaterThan(0)
    rebuild()
    expect(room('hall').lampE).toBe(before)
    slab.holes = []
    expect(rebuild()?.has(0) ?? true).toBe(true)
    expect(lamps('hall')).toEqual([])
    rooms.dispose()
  })

  test('a spot lights the storeys it points at', () => {
    const aimed = (y: number) => {
      const spot = { direction: [0, y, 0], angle: 70, softness: 0.4 } as const
      return light(nave(), hang({ at: [15, 14.5, 12], spot }))
    }
    const down = aimed(-1)
    expect(down.lamps('nave')).toHaveLength(1)
    expect(down.lamps('nave 2')).toEqual([])
    const up = aimed(1)
    expect(up.lamps('nave')).toEqual([])
    expect(up.lamps('nave 2')).toHaveLength(1)
  })
})

describe('a floor between two rooms', () => {
  test('without a hole keeps every lamp in its own room', () => {
    const above = light(atrium(0), hang({ at: [5, 5, 4] }))
    const below = light(atrium(0), hang({ at: [5, 2, 4] }))
    expect(above.room('gallery').lampE).toBeGreaterThan(0)
    expect(above.lamps('hall')).toEqual([])
    expect(below.room('hall').lampE).toBeGreaterThan(0)
    expect(below.lamps('gallery')).toEqual([])
    for (const normal of [UP, DOWN, NORTH])
      expect(above.at('hall', [5, 1, 4], normal)).toEqual([0, 0, 0])
  })

  test('with a hole beside the lamp still does', () => {
    // The floor is open from x = 6 on.
    const beside = light(atrium(4), hang({ at: [2, 5, 4] }))
    expect(beside.lamps('hall')).toEqual([])
    const over = light(atrium(4), hang({ at: [8, 5, 4] }))
    expect(over.lamps('hall')).toHaveLength(1)
    expect(over.room('hall').lampE).toBeLessThan(over.room('gallery').lampE)
    // The pantry next to the hall lies under an unbroken floor.
    expect(over.lamps('pantry')).toEqual([])
  })

  test('hides a lamp too weak to cross it', () => {
    const { lamps } = light(cathedral(), hang({ at: [15, 17, 12], distance: 5.5 }))
    expect(lamps('nave')).toEqual([])
    expect(lamps('nave 2')).toHaveLength(1)
  })

  test('a storey lights itself as much whether or not its lamps are seen from another', () => {
    const lamps = hang({ at: [8, 5, 4], distance: 5.5 })
    const [open, closed] = [4, 0].map((hole) => light(atrium(hole), lamps).room('gallery'))
    expect(open!.lampE).toBe(closed!.lampE)
    expect(open!.lamps[0]!.intensity).toBe(closed!.lamps[0]!.intensity)
    expect(open!.lamps[0]!.color.equals(closed!.lamps[0]!.color)).toBe(true)
  })
})
