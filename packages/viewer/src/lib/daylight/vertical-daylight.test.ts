import { describe, expect, test } from 'bun:test'
import { Color, Vector3 } from 'three'
import { Fn, float, uniform, vec3, vec4 } from 'three/tsl'
import { cpuSurface } from './__tests__/node-cpu'
import { RoomLighting, type RoomSceneInput } from './rooms'
import { type DaylightRoom, daylightLinks } from './vertical-daylight'
import { atrium, block, cathedral, rect } from './vertical-daylight.fixture'

const WHITE = new Color(1, 1, 1)
/** An even sky and no sun, unless given. */
function light(input: RoomSceneInput, sun = 0) {
  const rooms = new RoomLighting()
  rooms.build(input)
  rooms.updateSky(() => WHITE.clone(), new Vector3(0, 1, 0), WHITE, sun)
  return rooms
}
const read = (rooms: RoomLighting) =>
  Object.fromEntries(rooms.rooms.map((room) => [room.zone.id, room]))

describe('daylight down an open volume', () => {
  test('a nave drawn storey by storey is as light as its aisles, not a cellar between them', () => {
    const rooms = light(cathedral())
    const { nave, north, south, 'nave 1': first, 'nave 2': clerestory } = read(rooms)
    expect(nave!.portals.every((portal) => portal.kind === 1)).toBe(true)
    expect(nave!.dayE / north!.dayE).toBeGreaterThan(0.6)
    expect(nave!.dayE / north!.dayE).toBeLessThan(1.5)
    expect(south!.dayE).toBeCloseTo(north!.dayE, 6)
    // It thins out on the way down.
    expect(first!.dayE).toBeGreaterThan(nave!.dayE)
    expect(clerestory!.dayE).toBeGreaterThan(first!.dayE)
    expect(rooms.isRoomDark(0)).toBe(false)
    expect(nave!.skyVisibility).toBeGreaterThan(0.25)
  })

  test('the clerestory alone lights the nave, and through its arcades the blind aisles', () => {
    const { nave, north } = read(light(cathedral({ aisleWindows: false })))
    expect(nave!.dayE).toBeGreaterThan(0.06)
    expect(north!.dayE).toBeGreaterThan(0)
    expect(north!.dayE).toBeLessThan(nave!.dayE)
  })

  test('storey zones change the light of a nave by less than its own height does', () => {
    const drawn = read(light(cathedral()))
    const { nave } = read(light(cathedral({ storeyZones: false })))
    // One zone spreads the light over all 33 m; three keep more of it at the top.
    expect(drawn.nave!.dayE).toBeLessThan(nave!.dayE)
    expect(drawn['nave 2']!.dayE).toBeGreaterThan(nave!.dayE)
    expect(drawn.nave!.dayE).toBeGreaterThan(nave!.dayE / 3)
  })

  test('an open-plan ground floor takes the light of the storeys above as one space', () => {
    const { nave, north, 'nave 1': first } = read(light(cathedral({ group: true })))
    expect(nave!.dayE).toBe(north!.dayE)
    expect(nave!.dayE).toBeGreaterThan(0.1)
    expect(nave!.dayE).toBeLessThan(first!.dayE)
  })

  test('a hall gets light through a hole in its ceiling, in proportion to a small one', () => {
    const halls = [0, 1, 2, 4, 10].map((hole) => read(light(atrium(hole))))
    const dayE = halls.map(({ hall }) => hall!.dayE)
    expect(dayE[0]).toBe(0)
    for (let i = 1; i < dayE.length; i++) {
      expect(dayE[i]!).toBeGreaterThan(dayE[i - 1]!)
      expect(dayE[i]!).toBeLessThan(halls[i]!.gallery!.dayE)
    }
    expect(dayE[2]! / dayE[1]!).toBeGreaterThan(1.7)
    expect(dayE[2]! / dayE[1]!).toBeLessThan(2.4)
    // Sky visibility fades out with it: no step up to that of a room with windows.
    expect(halls[1]!.hall!.skyVisibility).toBeLessThan(0.25)
  })

  test('a room without windows or openings stays exactly dark, beside or under a bright one', () => {
    for (const hole of [0, 4]) {
      const { pantry } = read(light(atrium(hole), 3))
      expect(pantry).toMatchObject({ enclosed: true, dayE: 0, skyVisibility: 0, skyArea: 0 })
    }
    const rooms = light(atrium(0), 3)
    const { hall, gallery } = read(rooms)
    expect(hall).toMatchObject({ enclosed: true, dayE: 0, skyVisibility: 0, skyArea: 0 })
    expect(rooms.isRoomDark(0)).toBe(true)
    // A space that opens to no other keeps exactly the glazing it has.
    expect(gallery!.skyArea).toBeCloseTo(2 * 8 * (5.6 - 3.8), 5)
  })

  test('openings hand light over and make none', () => {
    const total = (input: RoomSceneInput) => {
      const rooms = light(input)
      return rooms.rooms.reduce((sum, room) => sum + room.dayE * room.surfaces, 0)
    }
    // Less the two halves of the open floor, which no longer hold light back.
    const closed = total(atrium(0))
    expect(total(atrium(4))).toBeGreaterThan(closed)
    expect(total(atrium(4))).toBeLessThan(closed * 1.35)
  })

  test('a declared slab hole counts, and closing it brings the dark back without a full rebuild', () => {
    const input = atrium(0)
    const slab = input.covers.at(-1)!
    slab.holes = [rect(4, 2, 7, 6)]
    const rooms = light(input)
    const open = rooms.rooms[0]!.dayE
    expect(open).toBeGreaterThan(0)
    slab.holes = []
    const job = rooms.prepare(input)
    while (!job.advance(8)) {}
    // Null when every room is redone.
    expect((job.commit() as Set<number> | null)?.has(0) ?? true).toBe(true)
    expect(rooms.rooms[0]!).toMatchObject({ dayE: 0, skyVisibility: 0 })
    rooms.dispose()
  })

  test('a hole under a roofless terrace lets in the sky and the sun', () => {
    const input = atrium(4)
    input.covers.shift()
    const overcast = read(light(input))
    expect(overcast.gallery!.enclosed).toBe(false)
    expect(overcast.hall!.enclosed).toBe(true)
    expect(overcast.hall!.dayE).toBeGreaterThan(0)
    expect(read(light(input, 3)).hall!.dayE).toBeGreaterThan(overcast.hall!.dayE)
    expect(overcast.pantry!.dayE).toBe(0)
  })

  test('an outside door upstairs lights the hall below as far as it is open', () => {
    const input = atrium(4)
    input.openings = []
    // A doorway in the west wall of the gallery, in place of its windows.
    input.walls = input.walls.filter(({ levelIndex }) => levelIndex === 0)
    const wall = (min: [number, number, number], max: [number, number, number]) =>
      input.walls.push({ object: block(min, max), levelIndex: 1 })
    wall([0, 3, -0.15], [10, 6, 0.15])
    wall([0, 3, 7.85], [10, 6, 8.15])
    wall([9.85, 3, 0], [10.15, 6, 8])
    wall([-0.15, 3, 0], [0.15, 6, 3])
    wall([-0.15, 3, 5], [0.15, 6, 8])
    input.openings.push({ object: block([-0.03, 3, 3], [0.03, 5.2, 5]), kind: 'door', id: 'door' })
    const rooms = light(input)
    const open = rooms.rooms[0]!.dayE
    expect(open).toBeGreaterThan(0)
    const affected = new Set<number>()
    rooms.updateDoors(() => 0, affected)
    expect(affected.has(0)).toBe(true)
    expect(affected.has(1)).toBe(false)
    expect(rooms.rooms[0]!.dayE).toBe(0)
    rooms.updateDoors(() => 1)
    expect(rooms.rooms[0]!.dayE).toBeCloseTo(open, 9)
  })
})

describe('daylight through side openings', () => {
  /** Two rooms, a window in the first, and a doorless opening `width` m wide between them. */
  const pair = (width: number) => {
    const input = atrium(0)
    input.zones = [
      { id: 'lit', levelIndex: 0, polygon: rect(0, 0, 5, 8) },
      { id: 'blind', levelIndex: 0, polygon: rect(5, 0, 10, 8) },
    ]
    input.levels.length = 1
    input.walls = input.walls.filter(({ levelIndex }) => levelIndex === 0)
    const wall = (z0: number, z1: number) =>
      input.walls.push({ object: block([4.9, 0, z0], [5.1, 3, z1]), levelIndex: 0 })
    wall(0, 4 - width / 2)
    wall(4 + width / 2, 8)
    input.openings = input.openings.slice(0, 1)
    input.openings[0]!.object.position.set(-2.5, -3, 0)
    input.openings[0]!.object.updateMatrixWorld(true)
    return read(light(input))
  }

  test('a wide arch joins two rooms; an ordinary doorway leaves its room blind', () => {
    const arch = pair(5)
    expect(arch.blind!.dayE).toBeGreaterThan(arch.lit!.dayE * 0.2)
    expect(arch.blind!.dayE).toBeLessThan(arch.lit!.dayE)
    const doorway = pair(1)
    expect(doorway.lit!.dayE).toBeGreaterThan(0)
    expect(doorway.blind).toMatchObject({ dayE: 0, skyVisibility: 0 })
  })

  test('a wall too thick for the rays that find openings still parts two rooms', () => {
    const { lit, blind } = pair(5)
    const wall = (gate: boolean) =>
      ({
        id: 'wall',
        levelIndex: 0,
        revision: '',
        bottom: 0,
        top: [3, 3],
        frame: [5, 0, -Math.PI / 2],
        wall: { start: [0, 0], end: [8, 0], thickness: 2 },
        footprint: rect(4, 0, 6, 8),
        bodySections: [{ bottom: 0, footprints: [rect(4, 0, 6, 8)] }],
        openings: gate ? [{ t0: 0.25, t1: 0.75, sill: 0, head: 3 }] : [],
      }) as unknown as NonNullable<RoomSceneInput['documentWalls']>[number]
    const share = (gate: boolean) => {
      const steps = daylightLinks({
        levels: [{ y: 0, building: 0 }],
        rooms: [lit, blind] as DaylightRoom[],
        openings: [
          {
            a: 0,
            b: 1,
            center: new Vector3(5, 1.5, 4),
            normal: new Vector3(1, 0, 0),
            width: 8,
            height: 3,
          },
        ],
        documentWalls: [wall(gate)],
        covers: () => [],
        measured: new Map(),
      })
      let step = steps.next()
      while (!step.done) step = steps.next()
      return step.value.between[0]!.area
    }
    expect(share(false)).toBe(0)
    expect(share(true) / 24).toBeCloseTo(0.5, 1)
  })
})

describe('where one storey of an open volume ends and the next begins', () => {
  /** The room a wall belongs to at a height, as `probeRoomNode` finds it. */
  const storey = (y: number, floor: number, [lower, upper]: readonly [string, string]) =>
    y < floor + 0.12 ? lower : upper

  function shading(rooms: RoomLighting) {
    const room = uniform(0, 'int')
    const lit = cpuSurface(vec4(rooms.lightingNode(room).xyz, 1))
    /** [share of the storey next to it, 0, 0]. */
    const blend = cpuSurface(
      Fn(() => {
        const beside = float(0).toVar()
        rooms.acrossStoreys(rooms.probeHeader(room, true).room, (_, share, other) => {
          beside.addAssign(other.select(share, float(0)))
        })
        return vec4(vec3(beside, 0, 0), 1)
      })(),
    )
    const run = (shade: typeof lit) => (id: string, position: number[], normal: number[]) => {
      room.value = rooms.rooms.findIndex(({ zone }) => zone.id === id)
      return shade(position, normal)[0]!
    }
    return { light: run(lit), share: run(blend) }
  }

  test('daylight runs up a wall without a step', () => {
    const rooms = light(cathedral())
    const { 'nave 1': first, 'nave 2': clerestory } = read(rooms)
    expect(clerestory!.dayE / first!.dayE).toBeGreaterThan(1.2)
    const { light: at } = shading(rooms)
    const heights = Array.from({ length: 161 }, (_, i) => 18.12 + i * 0.05)
    const wall = heights.map((y) =>
      at(storey(y, 22, ['nave 1', 'nave 2']), [0.15, y, 12], [1, 0, 0]),
    )
    const steps = wall.slice(1).map((v, i) => Math.abs(v / wall[i]! - 1))
    // It brightens eight times over, never by a jump: each 5 cm adds about what the last did.
    expect(wall.at(-1)! / wall[0]!).toBeGreaterThan(5)
    expect(Math.max(...steps)).toBeLessThan(0.025)
    const jolts = steps.slice(1).map((v, i) => Math.abs(v - steps[i]!))
    expect(Math.max(...jolts)).toBeLessThan(0.0015)
  })

  test('each storey keeps its own light 4 m from the plane, and half of it there', () => {
    const { share } = shading(light(cathedral()))
    const at = (y: number) => share(storey(y, 22, ['nave 1', 'nave 2']), [0.15, y, 12], [1, 0, 0])
    expect(at(17.9)).toBe(0)
    expect(at(26.2)).toBe(0)
    expect(at(22.1199)).toBeCloseTo(0.5, 3)
    expect(at(22.1201)).toBeCloseTo(0.5, 3)
    expect(at(20)).toBeGreaterThan(0.05)
    expect(at(20)).toBeLessThan(at(21))
  })

  test('a slab parts two storeys to the centimetre, under it and beside its hole', () => {
    const sealed = light(atrium(0))
    expect(sealed['storeyBlends'].texels).toBe(0)
    const { share } = shading(sealed)
    const both = (x: number, shares = share) =>
      [2.79, 3.13].map((y) => shares(storey(y, 3, ['hall', 'gallery']), [x, y, 0.15], [0, 0, 1]))
    for (const x of [1, 5, 9]) expect(both(x)).toEqual([0, 0])
    // Slab from 0 to 6 m, open from there to 10 m.
    const open = shading(light(atrium(4))).share
    for (const x of [0.5, 3, 5.5]) expect(both(x, open)).toEqual([0, 0])
    for (const beside of both(8, open)) expect(beside).toBeGreaterThan(0.2)
    // The wall under the slab's edge faces the void, and the back of it the covered part.
    const edge = (facing: number) =>
      [2.79, 3.13].map((y) => open(storey(y, 3, ['hall', 'gallery']), [6, y, 2], [facing, 0, 0]))
    expect(edge(1)).toEqual(both(8, open))
    expect(edge(-1)).toEqual([0, 0])
    expect(open('pantry', [12, 2.79, 0.15], [0, 0, 1])).toBe(0)
  })

  test('storeys pulled apart are lit apart', () => {
    const rooms = light(cathedral())
    const at = (pulled = 0) => shading(rooms).share('nave 1', [0.15, 21.5 + pulled, 12], [1, 0, 0])
    expect(at()).toBeGreaterThan(0.3)
    rooms.setLevelPresentation([0, 5, 10], [true, true, true], [])
    expect(at(5)).toBe(0)
  })
})
