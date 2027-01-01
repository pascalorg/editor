// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { describe, expect, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  Color,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  Vector3,
} from 'three'
import { normalWorld, positionWorld } from 'three/tsl'
import { MeshStandardNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { ROOM_HEADER_STRIDE, RoomLighting, type RoomSceneInput } from './rooms'

const material = new MeshBasicMaterial()

function box(w: number, h: number, d: number, x: number, y: number, z: number) {
  const mesh = new Mesh(new BoxGeometry(w, h, d), material)
  mesh.position.set(x, y, z)
  mesh.updateMatrixWorld(true)
  return mesh
}

function lamp(itemId: string, position: Vector3, color: Color, intensity = 10, range = 6) {
  return { itemId, position, color, intensity, range, on: true }
}

function westWindow(): RoomSceneInput['openings'][number] {
  const window = new Group()
  window.position.set(-0.05, 1.5, 2)
  const glass = box(0.02, 1.2, 1, 0, 0, 0)
  glass.userData.slotId = 'glass'
  window.add(glass)
  window.updateMatrixWorld(true)
  return { object: window, kind: 'window', id: 'window' }
}

/**
 * Two 4 × 4 m rooms side by side (x 0…4 and 4…8), 2.7 m high, under one ceiling slab: a
 * partition at x = 4 with a 1 m doorway, exterior walls all round, one window in the west wall.
 */
function twoRooms(): RoomSceneInput {
  const walls = [
    // partition at x = 4, doorway between z = 1.5 and 2.5
    box(0.1, 2.7, 1.5, 4, 1.35, 0.75),
    box(0.1, 2.7, 1.5, 4, 1.35, 3.25),
    // exterior
    box(8.2, 2.7, 0.1, 4, 1.35, -0.05),
    box(8.2, 2.7, 0.1, 4, 1.35, 4.05),
    box(0.1, 2.7, 4, 8.05, 1.35, 2),
    // west wall with a window hole (sill 0.9 m, head 2.1 m, z 1.5…2.5)
    box(0.1, 0.9, 4, -0.05, 0.45, 2),
    box(0.1, 0.6, 4, -0.05, 2.4, 2),
    box(0.1, 1.2, 1.5, -0.05, 1.5, 0.75),
    box(0.1, 1.2, 1.5, -0.05, 1.5, 3.25),
  ].map((object) => ({ object, levelIndex: 0 }))
  return {
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(8, 2.7, 4)),
    levels: [{ y: 0, building: 0 }],
    zones: [
      { id: 'west', levelIndex: 0, polygon: square(0, 0, 4) },
      { id: 'east', levelIndex: 0, polygon: square(4, 0, 4) },
    ],
    covers: [{ object: box(8.2, 0.2, 4.2, 4, 2.8, 2), kind: 'ceiling' }],
    walls,
    openings: [westWindow()],
    lamps: [lamp('lamp', new Vector3(6, 2.3, 2), new Color(1, 0.9, 0.8))],
    virtualLampsOn: false,
  }
}

describe('room lighting', () => {
  test('finds enclosed rooms, the window portal and the doorway between the rooms', () => {
    const rooms = new RoomLighting()
    rooms.build(twoRooms())
    expect(rooms.rooms.map((room) => room.enclosed)).toEqual([true, true])
    expect(rooms.roomAt(new Vector3(1, 1, 1))).toBe(0)
    expect(rooms.roomAt(new Vector3(7, 1, 1))).toBe(1)
    expect(rooms.roomAt(new Vector3(-3, 1, 1))).toBe(-1)
    // the window lights the west room, facing in (+x)
    const windows = rooms.portals.filter((portal) => portal.kind === 0)
    expect(windows).toHaveLength(1)
    expect(windows[0]!.room).toBe(0)
    expect(windows[0]!.normal.x).toBeCloseTo(1)
    // the doorway is the only walkable opening (the window has a sill)
    expect(rooms.openings).toHaveLength(1)
    expect(new Set([rooms.openings[0]!.a, rooms.openings[0]!.b])).toEqual(new Set([0, 1]))
    expect(rooms.openings[0]!.width).toBeGreaterThan(0.6)
  })

  test('a lamp on a wall, and no other, lights that wall from close by', () => {
    const input = twoRooms()
    const white = new Color(1, 1, 1)
    const pendant = lamp('pendant', new Vector3(2, 1.9, 2), white)
    const sconce = lamp('sconce', new Vector3(2, 1.9, 0.1), white)
    const garden = lamp('garden', new Vector3(-3, 1.9, 2), white)
    input.lamps = [pendant, sconce, garden]
    const rooms = new RoomLighting()
    rooms.build(input)
    const shares = () =>
      Object.fromEntries(rooms.rooms[0]!.lamps.map((l) => [l.itemId, rooms.wallShare(l)]))
    expect(rooms.exteriorLamps.map((l) => l.itemId)).toEqual(['garden'])
    expect(shares()).toEqual({ pendant: 0, sconce: 1 })
    rooms.setLampStates(() => false)
    expect(shares()).toEqual({ pendant: 0, sconce: 1 })
  })

  test('both sides of an opaque door seal completely after the last animation step', () => {
    const input = twoRooms()
    input.openings.push({ object: box(0.05, 2.2, 1, 4, 1.1, 2), kind: 'door', id: 'door' })
    const rooms = new RoomLighting()
    rooms.build(input)
    const doors = rooms.portals.filter((portal) => portal.doorId === 'door')
    expect(doors.map((p) => p.kind)).toEqual([1, 1])
    for (const gain of [0.5, 0.005, 0, 1]) {
      const affected = new Set<number>()
      rooms.updateDoors(() => gain, affected)
      expect(affected).toEqual(new Set([0, 1]))
      for (const portal of doors) {
        expect(portal.gain).toBe(gain)
        const base = rooms['portalBase'] + rooms.portals.indexOf(portal) * 4
        expect(rooms['data'][(base + 3) * 4 + 2]).toBe(Math.fround(gain))
      }
    }
  })

  test.each([
    [-5, true],
    [-8, false],
  ] as const)(
    'a 2 m exterior lamp at x=%s invalidates the west room according to its 6 m rendered range',
    (x, expected) => {
      const rooms = new RoomLighting()
      const input = twoRooms()
      const lamp = input.lamps[0]!
      lamp.position.set(x, 1, 2)
      lamp.range = 2
      rooms.build(input)
      expect(rooms.exteriorLamps[0]?.itemId).toBe(lamp.itemId)
      const affected = new Set<number>()
      expect(rooms.setLampStates(() => false, affected)).toBe(true)
      expect(affected.has(0)).toBe(expected)
    },
  )

  test('measures a doorway in a rotated building along its wall, never with a negative width', () => {
    // Off the grid axes the room boundary is a staircase of cells; clustering it as if it ran
    // along one axis gave negative widths, portals that took light away (black rooms, streaks).
    const input = twoRooms()
    const angle = 0.7
    const turn = (x: number, z: number): [number, number] => [
      x * Math.cos(angle) + z * Math.sin(angle),
      -x * Math.sin(angle) + z * Math.cos(angle),
    ]
    const building = new Group()
    building.rotation.y = angle
    for (const { object } of [...input.walls, ...input.covers]) building.add(object)
    building.add(input.openings[0]!.object)
    building.updateMatrixWorld(true)
    const zones = input.zones.map((zone) => ({
      ...zone,
      polygon: zone.polygon.map(([x, z]) => turn(x, z)),
    }))
    const { bounds } = bare({ levels: input.levels, zones })
    const rooms = new RoomLighting()
    rooms.build({ ...input, zones, bounds, lamps: [] })

    expect(rooms.openings.every((opening) => opening.width > 0)).toBe(true)
    const doorway = rooms.openings.filter((o) => new Set([o.a, o.b]).size === 2 && o.b >= 0)
    expect(doorway).toHaveLength(1)
    expect(doorway[0]!.width).toBeGreaterThan(0.6)
    expect(doorway[0]!.width).toBeLessThan(1.6)
    // It faces across the partition (the building's local x axis).
    const across = new Vector3(Math.cos(angle), 0, -Math.sin(angle))
    expect(Math.abs(doorway[0]!.normal.dot(across))).toBeGreaterThan(0.9)
    expect(rooms.portals.every((portal) => portal.width > 0)).toBe(true)
  })

  test('puts lamps in their room, a virtual lamp in rooms without one, and meters daylight', () => {
    const rooms = new RoomLighting()
    rooms.build(twoRooms())
    expect(rooms.rooms[1]!.lamps.map((lamp) => lamp.itemId)).toEqual(['lamp'])
    expect(rooms.rooms[0]!.lamps).toHaveLength(1)
    expect(rooms.rooms[0]!.lamps[0]!.itemId).toBeUndefined()
    // soft cap: never above the room target
    expect(rooms.rooms[1]!.lampE).toBeLessThanOrEqual(1.1)
    rooms.updateSky(
      () => new Color(1, 1, 1),
      new Vector3(-1, 0.5, 0).normalize(),
      new Color(1, 1, 1),
      3,
    )
    expect(rooms.rooms[0]!.dayE).toBeGreaterThan(rooms.rooms[1]!.dayE)
    // lamp switches flow into the meter
    const lit = rooms.meter(1, 0)
    rooms.setLampStates(() => false)
    expect(rooms.meter(1, 0)).toBeLessThan(lit)
  })

  test('a lamp switch reaches every room of an open-plan group', () => {
    // Open-plan rooms share one pooled lamp list; it must sit once in the data texture, or a
    // switch rewrites only one room's copy and the other keeps shining (a seam at the threshold).
    const input = twoRooms()
    const rooms = new RoomLighting()
    rooms.build({ ...input, zones: input.zones.map((zone) => ({ ...zone, group: 'open' })) })
    const data = () => (rooms as unknown as { data: Float32Array }).data
    const header = (room: number) => [
      data()[room * ROOM_HEADER_STRIDE * 4 + 1]!,
      data()[room * ROOM_HEADER_STRIDE * 4 + 2]!,
    ]
    const bounceRgb = (room: number) => {
      const o = (room * ROOM_HEADER_STRIDE + 3) * 4
      return [data()[o]!, data()[o + 1]!, data()[o + 2]!]
    }
    expect(header(0)).toEqual(header(1))
    const lampRadiance = (room: number) => {
      const [start, count] = header(room)
      let sum = 0
      for (let k = 0; k < count!; k++) {
        const t = (start! + k * 2 + 1) * 4
        sum += data()[t]! + data()[t + 1]! + data()[t + 2]!
      }
      return sum
    }
    const glow = (room: number) => {
      const pane = rooms['u'].glow.value.image.data as Float32Array
      const o = room * 4
      return pane[o]! + pane[o + 1]! + pane[o + 2]!
    }
    expect(glow(0)).toBeCloseTo(lampRadiance(0))
    expect(glow(1)).toBeCloseTo(lampRadiance(1))
    expect(lampRadiance(0)).toBeGreaterThan(0)
    // Open-plan rooms share the same physically normalized split-flux lamp bounce.
    expect(bounceRgb(0)).toEqual(bounceRgb(1))
    expect(bounceRgb(0)[0]!).toBeGreaterThan(0.01)
    expect(bounceRgb(0)[0]!).toBeLessThan(0.25)
    rooms.setLampStates(() => false)
    expect(lampRadiance(0)).toBe(0)
    expect(lampRadiance(1)).toBe(0)
    expect(glow(0)).toBe(0)
    expect(glow(1)).toBe(0)
    // Strictly zero indirect bounce when all lamps are switched off.
    expect(bounceRgb(0)).toEqual([0, 0, 0])
    expect(bounceRgb(1)).toEqual([0, 0, 0])
  })

  test('heroShadowLamp selects overhead ceiling lamps (>= 2m) and ignores low floor lamps or off lamps', () => {
    const input = twoRooms()
    input.lamps = [
      lamp('floor-lamp', new Vector3(5.2, 1.4, 2), new Color(1, 0.85, 0.65), 30),
      lamp('ceiling-lamp', new Vector3(6.5, 2.35, 2), new Color(1, 0.9, 0.78), 10, 9),
    ]
    const rooms = new RoomLighting()
    rooms.build(input)
    const cam = new Vector3(5.0, 1.6, 2)
    const hero = rooms.heroShadowLamp(1, cam)
    expect(hero).not.toBeNull()
    expect(hero!.position.y).toBeCloseTo(2.35)
    expect(hero!.floorY).toBe(0)
    rooms.setLampStates(() => false)
    expect(rooms.heroShadowLamp(1, cam)).toBeNull()
  })

  test('a camera in a hidden level is outdoors', () => {
    const rooms = new RoomLighting()
    rooms.build(twoRooms())
    const eye = new Vector3(1, 1.6, 1)
    expect(rooms.isEnclosedAt(eye)).toEqual({ room: 0, inside: true })
    rooms.levelShown = [false]
    expect(rooms.isEnclosedAt(eye)).toEqual({ room: -1, inside: false })
  })

  test("lit rooms in view lower an outside camera's exposure, never raise it", () => {
    const rooms = new RoomLighting()
    rooms.build(twoRooms())
    const camera = new PerspectiveCamera(50, 1.5, 0.1, 500)
    camera.position.set(4, 14, 9)
    camera.lookAt(4, 0, 2)
    camera.updateMatrixWorld()
    // Night: the moonlit exterior reads far darker than the lamplit rooms seen from above.
    const night = rooms.viewedMeter(camera, 0.02, 0.01)
    expect(night.roomsE).toBeGreaterThan(0.1)
    expect(night.sceneE).toBeGreaterThan(0.04)
    expect(night.sceneE).toBeLessThan(night.roomsE)
    // The eye adapts from the blue moonlit outdoors towards the warm lamplit rooms.
    const moonlight = new Color(0.05, 0.07, 0.14)
    const adapted = rooms.viewedMeter(camera, 0.02, 0.01, moonlight, 0.07).illuminant!
    expect(adapted.r / adapted.b).toBeGreaterThan(moonlight.r / moonlight.b)
    // Day: the exterior outshines the rooms; the reading stays the exterior's.
    expect(rooms.viewedMeter(camera, 5, 2).sceneE).toBe(5)
    // Looking away, the rooms don't count.
    camera.lookAt(4, 14, 100)
    camera.updateMatrixWorld()
    expect(rooms.viewedMeter(camera, 0.02, 0.01)).toEqual({
      sceneE: 0.02,
      roomsE: 0,
      illuminant: null,
    })
  })

  test('every floor of a 40-storey tower keeps its own rooms', () => {
    const levels = Array.from({ length: 40 }, (_, f) => ({ y: f * 3.2, building: 0 }))
    const rooms = new RoomLighting()
    rooms.build(
      bare({
        levels,
        zones: levels.map((_, f) => ({
          id: `floor ${f}`,
          levelIndex: f,
          polygon: square(0, 0, 8),
        })),
      }),
    )
    for (let f = 0; f < 40; f++)
      expect(rooms.rooms[rooms.roomAt(new Vector3(4, f * 3.2 + 1.2, 4))]!.zone.id).toBe(
        `floor ${f}`,
      )
  })

  test('side-by-side buildings with different floor heights each keep their floors', () => {
    const rooms = new RoomLighting()
    rooms.build(
      bare({
        levels: [
          { y: 0, building: 0 },
          { y: 3, building: 0 },
          { y: 0, building: 1 },
          { y: 3.6, building: 1 },
        ],
        zones: [
          { id: 'a0', levelIndex: 0, polygon: square(0, 0, 8) },
          { id: 'a1', levelIndex: 1, polygon: square(0, 0, 8) },
          { id: 'b0', levelIndex: 2, polygon: square(8.2, 0, 8) },
          { id: 'b1', levelIndex: 3, polygon: square(8.2, 0, 8) },
        ],
      }),
    )
    const at = (x: number, y: number) => rooms.rooms[rooms.roomAt(new Vector3(x, y, 4))]?.zone.id
    expect(at(4, 1.2)).toBe('a0')
    expect(at(12, 1.2)).toBe('b0')
    // 3.3 m: building A is on its upper floor, building B still on its ground floor.
    expect(at(4, 3.3)).toBe('a1')
    expect(at(12, 3.3)).toBe('b0')
    expect(at(12, 4.8)).toBe('b1')
  })

  test('a courtyard (zone hole) is outside the room around it', () => {
    const rooms = new RoomLighting()
    rooms.build(
      bare({
        levels: [{ y: 0, building: 0 }],
        zones: [{ id: 'ring', levelIndex: 0, polygon: square(0, 0, 20), holes: [square(6, 6, 8)] }],
      }),
    )
    expect(rooms.roomAt(new Vector3(2, 1, 2))).toBe(0)
    expect(rooms.roomAt(new Vector3(10, 1, 10))).toBe(-1)
  })

  test('a 300 × 200 m hall costs memory along its walls, not its area', () => {
    const rooms = new RoomLighting()
    rooms.build(
      bare({
        levels: [{ y: 0, building: 0 }],
        zones: [{ id: 'hall', levelIndex: 0, polygon: rect(0, 0, 300, 200) }],
      }),
    )
    // A dense 10 cm map of the floor would be 6 M cells; the tiled map keeps only the perimeter.
    expect(rooms.map.memoryBytes()).toBeLessThan(2 * 2 ** 20)
    expect(rooms.roomAt(new Vector3(150, 1, 100))).toBe(0)
    expect(rooms.roomAt(new Vector3(0.05, 1, 100))).toBe(0)
    expect(rooms.roomAt(new Vector3(-2, 1, 100))).toBe(-1)
  })

  test('a completely sealed blind room has skyVisibility 0, stays invariant between midday and blue hour, and defaults its lamps on', () => {
    const walls = [
      box(4.2, 2.7, 0.1, 2, 1.35, -0.05),
      box(4.2, 2.7, 0.1, 2, 1.35, 4.05),
      box(0.1, 2.7, 4.2, -0.05, 1.35, 2),
      box(0.1, 2.7, 4.2, 4.05, 1.35, 2),
    ].map((object) => ({ object, levelIndex: 0 }))
    const rooms = new RoomLighting()
    rooms.build({
      bounds: new Box3(new Vector3(0, 0, 0), new Vector3(4, 2.7, 4)),
      levels: [{ y: 0, building: 0 }],
      zones: [{ id: 'vault', levelIndex: 0, polygon: square(0, 0, 4) }],
      covers: [{ object: box(4.2, 0.2, 4.2, 2, 2.8, 2), kind: 'ceiling' }],
      walls,
      openings: [],
      lamps: [lamp('vault_lamp:0', new Vector3(2, 2.3, 2), new Color(1, 0.85, 0.65))],
      virtualLampsOn: false,
    })

    // Header h2.w stores skyVisibility === 0 for a blind room.
    expect(rooms.rooms[0]!.enclosed).toBe(true)
    expect(rooms.rooms[0]!.skyVisibility).toBe(0)
    expect(rooms.skyAffectedRooms().has(0)).toBe(false)
    const data = (rooms as unknown as { data: Float32Array }).data
    expect(data[2 * 4 + 3]).toBe(0)

    // Midday vs Blue Hour sky must produce IDENTICAL meter() and roomIlluminant() in the blind room.
    rooms.updateSky(
      () => new Color(1.0, 1.0, 1.0),
      new Vector3(0, 1, 0),
      new Color(1, 0.98, 0.94),
      3.4,
    )
    expect(rooms.rooms[0]!.dayE).toBe(0)
    expect(rooms.isRoomDark(0)).toBe(true)
    expect(rooms.darkRoomLampKeys().has('vault_lamp:0')).toBe(true)

    const middayMeter = rooms.meter(0, 2.5)
    const middayIllum = rooms.roomIlluminant(0, new Color(3.0, 2.9, 2.7), 2.5)!

    rooms.updateSky(
      () => new Color(0.05, 0.1, 0.4),
      new Vector3(0, -0.1, 1).normalize(),
      new Color(0.2, 0.35, 0.9),
      0.08,
    )
    const blueMeter = rooms.meter(0, 0.12)
    const blueIllum = rooms.roomIlluminant(0, new Color(0.15, 0.25, 0.95), 0.12)!

    expect(blueMeter).toBeCloseTo(middayMeter, 6)
    expect(blueIllum.r).toBeCloseTo(middayIllum.r, 6)
    expect(blueIllum.g).toBeCloseTo(middayIllum.g, 6)
    expect(blueIllum.b).toBeCloseTo(middayIllum.b, 6)
  })

  test('a windowed room keeps non-zero skyVisibility and responds to midday vs blue hour', () => {
    const rooms = new RoomLighting()
    rooms.build(twoRooms())
    // West room (0) has an exterior window; East room (1) has no exterior windows of its own.
    expect(rooms.rooms[0]!.skyVisibility).toBeGreaterThan(0.2)
    expect(rooms.rooms[0]!.skyVisibility).toBeLessThanOrEqual(1)
    expect(rooms.rooms[1]!.skyVisibility).toBe(0)

    rooms.updateSky(
      () => new Color(1, 1, 1),
      new Vector3(-1, 0.5, 0).normalize(),
      new Color(1, 1, 1),
      3.4,
    )
    expect(rooms.isRoomDark(0)).toBe(false)
    expect(rooms.isRoomDark(1)).toBe(true)
    expect(rooms.darkRoomLampKeys().has('lamp')).toBe(true)

    const westMidday = rooms.meter(0, 2.5)
    rooms.updateSky(
      () => new Color(0.05, 0.1, 0.4),
      new Vector3(-1, -0.1, 0).normalize(),
      new Color(0.2, 0.35, 0.9),
      0.08,
    )
    const westBlue = rooms.meter(0, 0.12)
    expect(westMidday).toBeGreaterThan(westBlue * 3)

    // With zero daylight/lamp irradiance, both portal rooms match the shader skyScale (0.85 + 0.15 * vis).
    rooms.updateSky(() => new Color(0, 0, 0), new Vector3(0, 1, 0), new Color(0, 0, 0), 0)
    rooms.setLampStates(() => false)
    const skyE = 2.0
    const indoorEnv = rooms.indoorEnv.value as number
    expect(rooms.meter(0, skyE)).toBeCloseTo(
      skyE * indoorEnv * (0.85 + 0.15 * rooms.rooms[0]!.skyVisibility),
      6,
    )
    expect(rooms.meter(1, skyE)).toBeCloseTo(
      skyE * indoorEnv * (0.85 + 0.15 * rooms.rooms[1]!.skyVisibility),
      6,
    )
  })

  test('skyAffectedRooms includes portal-connected windowless corridors and excludes sealed blind rooms', () => {
    const walls = [
      // West wall with window hole (sill 0.9 m, head 2.1 m, z 1.5..2.5)
      box(0.1, 0.9, 4, -0.05, 0.45, 2),
      box(0.1, 0.6, 4, -0.05, 2.4, 2),
      box(0.1, 1.2, 1.5, -0.05, 1.5, 0.75),
      box(0.1, 1.2, 1.5, -0.05, 1.5, 3.25),
      // Partitions at x = 4 and x = 8, each with a 1 m doorway (z 1.5..2.5)
      box(0.1, 2.7, 1.5, 4, 1.35, 0.75),
      box(0.1, 2.7, 1.5, 4, 1.35, 3.25),
      box(0.1, 2.7, 1.5, 8, 1.35, 0.75),
      box(0.1, 2.7, 1.5, 8, 1.35, 3.25),
      // East exterior wall of hall2 (x = 12) + north/south exterior walls along x 0..12
      box(0.1, 2.7, 4, 12.05, 1.35, 2),
      box(12.2, 2.7, 0.1, 6, 1.35, -0.05),
      box(12.2, 2.7, 0.1, 6, 1.35, 4.05),
      // Sealed blind vault at x 20..24
      box(4.2, 2.7, 0.1, 22, 1.35, -0.05),
      box(4.2, 2.7, 0.1, 22, 1.35, 4.05),
      box(0.1, 2.7, 4.2, 19.95, 1.35, 2),
      box(0.1, 2.7, 4.2, 24.05, 1.35, 2),
    ].map((object) => ({ object, levelIndex: 0 }))
    const rooms = new RoomLighting()
    rooms.build({
      bounds: new Box3(new Vector3(0, 0, 0), new Vector3(24, 2.7, 4)),
      levels: [{ y: 0, building: 0 }],
      zones: [
        { id: 'win', levelIndex: 0, polygon: square(0, 0, 4) },
        { id: 'hall1', levelIndex: 0, polygon: square(4, 0, 4) },
        { id: 'hall2', levelIndex: 0, polygon: square(8, 0, 4) },
        { id: 'vault', levelIndex: 0, polygon: square(20, 0, 4) },
      ],
      covers: [
        { object: box(12.2, 0.2, 4.2, 6, 2.8, 2), kind: 'ceiling' },
        { object: box(4.2, 0.2, 4.2, 22, 2.8, 2), kind: 'ceiling' },
      ],
      walls,
      openings: [westWindow()],
      lamps: [],
      virtualLampsOn: false,
    })

    expect(rooms.rooms).toHaveLength(4)
    expect(rooms.rooms.every((room) => room.enclosed)).toBe(true)
    expect(rooms.rooms[0]!.skyVisibility).toBeGreaterThan(0)
    expect(rooms.rooms[1]!.skyVisibility).toBe(0)
    expect(rooms.rooms[2]!.skyVisibility).toBe(0)
    expect(rooms.rooms[2]!.portals.length).toBeGreaterThan(0)
    expect(rooms.rooms[3]!.portals).toHaveLength(0)

    const affected = rooms.skyAffectedRooms()
    expect(affected.has(0)).toBe(true)
    expect(affected.has(1)).toBe(true)
    expect(affected.has(2)).toBe(true)
    expect(affected.has(3)).toBe(false)
  })
})

describe('room map edge cases', () => {
  test('a room off the tile grid builds and resolves (tile rects in whole tiles)', () => {
    const rooms = new RoomLighting()
    rooms.build(
      bare({
        levels: [{ y: 0, building: 0 }],
        zones: [{ id: 'r', levelIndex: 0, polygon: square(27.55, 0, 8) }],
      }),
    )
    expect(rooms.roomAt(new Vector3(31, 1, 4))).toBe(0)
  })

  test('the index texture stays within the device limit on a vast site', () => {
    const rooms = new RoomLighting()
    rooms.map.textureLimit = 2048
    rooms.build(
      bare({
        levels: [{ y: 0, building: 0 }],
        zones: [
          { id: 'a', levelIndex: 0, polygon: square(0, 0, 2) },
          { id: 'b', levelIndex: 0, polygon: square(20000, 20000, 2) },
        ],
      }),
    )
    const index = (rooms.map.u.index.value as { image: { width: number; height: number } }).image
    expect(index.width).toBeLessThanOrEqual(2048)
    expect(index.height).toBeLessThanOrEqual(2048)
    expect(rooms.roomAt(new Vector3(1, 1, 1))).toBe(0)
    expect(rooms.roomAt(new Vector3(20001, 1, 20001))).toBe(1)
  })

  test('where rooms overlap, the smallest wins (a floor-wide room never swallows the rooms in it)', () => {
    const rooms = new RoomLighting()
    rooms.build(
      bare({
        levels: [{ y: 0, building: 0 }],
        zones: [
          { id: 'kitchen', levelIndex: 0, polygon: square(0, 0, 5) },
          { id: 'bedroom', levelIndex: 0, polygon: square(5, 0, 5) },
          // Listed last, as an automatic room added after the drawn ones would be.
          { id: 'whole floor', levelIndex: 0, polygon: square(0, 0, 10) },
        ],
      }),
    )
    const at = (x: number, z: number) => rooms.rooms[rooms.roomAt(new Vector3(x, 1, z))]?.zone.id
    expect(at(2, 2)).toBe('kitchen')
    expect(at(7, 2)).toBe('bedroom')
    expect(at(5, 8)).toBe('whole floor')
  })

  test('a room never reaches past its walls, wherever its outline runs inside them', () => {
    // A house turned 40° off the grid, 0.3 m walls. Its room outline can run along the walls'
    // outside faces (faces locked to the line), their centres, or their inside faces. A wall's
    // outside face looks 18 cm out for its room: it must find none anywhere along the wall,
    // while the wall's own thickness (window reveals) still belongs to the room.
    const angle = (40 * Math.PI) / 180
    const turn = (x: number, z: number): [number, number] => [
      x * Math.cos(angle) + z * Math.sin(angle),
      -x * Math.sin(angle) + z * Math.cos(angle),
    ]
    const thickness = 0.3
    for (const outline of [0, thickness / 2, thickness]) {
      // Outside faces on the 8 × 6 m rectangle; the room outline sits `outline` inside them.
      const building = new Group()
      building.rotation.y = angle
      const walls = [
        box(8, 2.7, thickness, 4, 1.35, thickness / 2),
        box(8, 2.7, thickness, 4, 1.35, 6 - thickness / 2),
        box(thickness, 2.7, 6, thickness / 2, 1.35, 3),
        box(thickness, 2.7, 6, 8 - thickness / 2, 1.35, 3),
      ]
      for (const wall of walls) building.add(wall)
      building.updateMatrixWorld(true)
      const rooms = new RoomLighting()
      rooms.build({
        ...bare({
          levels: [{ y: 0, building: 0 }],
          zones: [
            {
              id: 'room',
              levelIndex: 0,
              polygon: rect(outline, outline, 8 - outline, 6 - outline).map(([x, z]) => turn(x, z)),
            },
          ],
        }),
        walls: walls.map((object) => ({ object, levelIndex: 0 })),
      })
      const at = (x: number, z: number) => {
        const [wx, wz] = turn(x, z)
        return rooms.roomAt(new Vector3(wx, 1, wz))
      }
      for (let d = 0.02; d < 8; d += 0.02) {
        expect(at(d, -0.18)).toBe(-1)
        expect(at(d, 6.18)).toBe(-1)
      }
      for (let d = 0.02; d < 6; d += 0.02) {
        expect(at(-0.18, d)).toBe(-1)
        expect(at(8.18, d)).toBe(-1)
      }
      // Inside the wall, 5 cm past the room's outline, and in the room itself.
      for (let d = 0.5; d < 7.5; d += 0.02) expect(at(d, Math.max(outline - 0.05, 0.05))).toBe(0)
      expect(at(4, 3)).toBe(0)
    }
  })

  test('a building turned off the world axes reads exactly like the same building drawn square', () => {
    // Two rooms behind 0.3 m walls with the outside faces on the outline, plus a second building
    // 20 m away at its own angle. Whatever the angles, every point finds the room it finds when
    // the buildings are square: no stepped edges along the walls.
    const scene = (angles: [number, number]) => {
      const zones: RoomSceneInput['zones'] = []
      const walls: RoomSceneInput['walls'] = []
      const place = angles.map((angle, b) => {
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        // Turned about the site's origin, so the building keeps its place on the cell grid.
        const at = (x: number, z: number): [number, number] => [
          (b * 20 + x) * cos + z * sin,
          -(b * 20 + x) * sin + z * cos,
        ]
        const building = new Group()
        building.position.set(b * 20 * cos, 0, -b * 20 * sin)
        building.rotation.y = angle
        const meshes = [
          box(8, 2.7, 0.3, 4, 1.35, 0.15),
          box(8, 2.7, 0.3, 4, 1.35, 5.85),
          box(0.3, 2.7, 6, 0.15, 1.35, 3),
          box(0.3, 2.7, 6, 7.85, 1.35, 3),
          box(0.1, 2.7, 6, 4, 1.35, 3),
        ]
        for (const mesh of meshes) building.add(mesh)
        building.updateMatrixWorld(true)
        for (const object of meshes) walls.push({ object, levelIndex: b })
        zones.push(
          { id: `${b} west`, levelIndex: b, polygon: rect(0, 0, 4, 6).map(([x, z]) => at(x, z)) },
          { id: `${b} east`, levelIndex: b, polygon: rect(4, 0, 8, 6).map(([x, z]) => at(x, z)) },
        )
        return at
      })
      const rooms = new RoomLighting()
      rooms.build({
        ...bare({
          levels: [
            { y: 0, building: 0 },
            { y: 0, building: 1 },
          ],
          zones,
        }),
        walls,
      })
      // Every 3.7 cm across each building and half a metre around it (never on a cell's edge,
      // where rounding alone would decide).
      const found: number[] = []
      for (const at of place)
        for (let x = -0.4873; x < 8.5; x += 0.037)
          for (let z = -0.4873; z < 6.5; z += 0.037) {
            const [wx, wz] = at(x, z)
            found.push(rooms.roomAt(new Vector3(wx, 1, wz)))
          }
      return found
    }
    const square = scene([0, 0])
    expect(new Set(square)).toEqual(new Set([-1, 0, 1, 2, 3]))
    expect(scene([0.7, 0.7])).toEqual(square)
    expect(scene([(40 * Math.PI) / 180, -0.3])).toEqual(square)
  })

  test('a pavilion in a courtyard keeps its room inside the wing around it', () => {
    // The C-shaped wing's rooms and the pavilion are far enough apart to form separate clusters,
    // but the wing's cluster rect covers the courtyard.
    const rooms = new RoomLighting()
    rooms.build(
      bare({
        levels: [{ y: 0, building: 0 }],
        zones: [
          { id: 'west', levelIndex: 0, polygon: rect(0, 0, 6, 40) },
          { id: 'north', levelIndex: 0, polygon: rect(6, 0, 40, 6) },
          { id: 'south', levelIndex: 0, polygon: rect(6, 34, 40, 40) },
          { id: 'pavilion', levelIndex: 0, polygon: rect(20, 17, 26, 23) },
        ],
      }),
    )
    expect(rooms.rooms[rooms.roomAt(new Vector3(23, 1, 20))]?.zone.id).toBe('pavilion')
    expect(rooms.roomAt(new Vector3(33, 1, 20))).toBe(-1)
  })

  test('a level opens from above only when every level over it is hidden', () => {
    const rooms = new RoomLighting()
    rooms.build(
      bare({
        levels: [
          { y: 0, building: 0 },
          { y: 3, building: 0 },
          { y: 6, building: 0 },
        ],
        zones: [0, 1, 2].map((f) => ({ id: `f${f}`, levelIndex: f, polygon: square(0, 0, 8) })),
      }),
    )
    const none = [false, false, false]
    // A middle floor hidden while the top one shows: the ground floor stays covered.
    rooms.setLevelPresentation([0, 0, 0], [true, false, true], none)
    expect(rooms.levelFocused).toEqual([false, false, false])
    rooms.setLevelPresentation([0, 0, 0], [true, false, false], none)
    expect(rooms.levelFocused).toEqual([true, false, false])
    // The selected level of a cutaway is focused even with nothing hidden over it.
    rooms.setLevelPresentation([0, 0, 0], [true, true, true], [false, false, true])
    expect(rooms.levelFocused).toEqual([false, false, true])
  })
})

function rect(x0: number, z0: number, x1: number, z1: number): [number, number][] {
  return [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ]
}

function square(x: number, z: number, size: number): [number, number][] {
  return rect(x, z, x + size, z + size)
}

/** Rooms without walls, covers or openings: only the room map matters. */
function bare(input: Pick<RoomSceneInput, 'levels' | 'zones'>): RoomSceneInput {
  const bounds = new Box3()
  for (const zone of input.zones)
    for (const [x, z] of zone.polygon) bounds.expandByPoint(new Vector3(x, 0, z))
  return { ...input, bounds, covers: [], walls: [], openings: [], lamps: [], virtualLampsOn: false }
}

const daySky = [
  () => new Color(0.4, 0.5, 0.7),
  new Vector3(1, 1, 0).normalize(),
  new Color(1, 0.9, 0.7),
  3,
] as const
const duskSky = [
  () => new Color(0.2, 0.3, 0.4),
  new Vector3(-1, 1, 0).normalize(),
  new Color(1, 0.6, 0.4),
  1,
] as const
const hole = square(1, 1, 1)
const changes = {
  wall: (input: RoomSceneInput) => (input.walls[0]!.object.position.z += 0.3),
  window: (input: RoomSceneInput) => (input.openings[0]!.object.position.z += 0.2),
  cover: (input: RoomSceneInput) => (input.covers[0]!.object.position.y += 0.4),
  zone: (input: RoomSceneInput) => (input.zones[0]!.holes = [hole]),
  lamp: (input: RoomSceneInput) => (input.lamps[0]!.position.x -= 4),
  level: (input: RoomSceneInput) => (input.levels[0]!.y += 0.1),
}
test.each(Object.keys(changes) as (keyof typeof changes)[])(
  'staged %s edit retains full-build texture and portal parity',
  (change) => {
    const input = twoRooms()
    const staged = new RoomLighting()
    staged.build(input)
    staged.updateSky(...daySky)
    changes[change](input)
    const replacement = staged.prepare(input)
    replacement.advance(0)
    // The sky can keep changing while geometry is being built.
    staged.updateSky(...duskSky)
    while (!replacement.advance()) {}
    replacement.commit()
    const full = new RoomLighting()
    full.build(input)
    full.updateSky(...duskSky)
    for (const key of ['atlas', 'index', 'levels'] as const)
      expect(staged.map.u[key].value.image.data).toEqual(full.map.u[key].value.image.data)
    expect((staged as any).u.data.value.image.data).toEqual((full as any).u.data.value.image.data)
    expect([staged.rooms, staged.portals, staged.openings]).toEqual([
      full.rooms,
      full.portals,
      full.openings,
    ])
    staged.dispose()
    full.dispose()
  },
)

test('exterior spill and lamps compile with one WGSL table and the same night gate', () => {
  const lighting = new RoomLighting()
  const renderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (g: unknown) => g } })
  const mat = new MeshStandardNodeMaterial()
  mat.fragmentNode = lighting
    .exteriorSpillNode(positionWorld, normalWorld)
    .add(lighting.exteriorLampsNode(positionWorld, normalWorld))
  const mesh = new Mesh(new BoxGeometry(), mat)
  const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
  Object.assign(builder, { scene: new Scene(), camera: new PerspectiveCamera() })
  builder.build()
  const code: string = builder.fragmentShader
  expect(code.match(/: texture_2d<f32>/g)).toHaveLength(1)
  const gate = code.match(/mix\( 0\.25, 0\.0, (render\.nodeUniform\d+) \)/)![1]
  expect(
    code.split('\n').some((l) => l.includes('1.0 - smoothstep( 0.0, 0.12,') && l.includes(gate!)),
  ).toBe(true)
  mesh.geometry.dispose()
  mat.dispose()
  lighting.dispose()
})

describe('overhead cover voting', () => {
  function hall(open = false) {
    return bare({
      levels: [{ y: 7, building: 0 }],
      zones: [{ id: 'hall', levelIndex: 0, open, polygon: square(0, 0, 12) }],
    })
  }
  test.each([3, 8, 120])('Ultra night distributes virtual lamps over a %i m hall', (height) => {
    const input = hall()
    input.virtualLampsOn = true
    input.covers = [{ object: box(12, 0.25, 12, 6, 7 + height + 0.125, 6), kind: 'roof' }]
    const lighting = new RoomLighting()
    lighting.build(input)
    const room = lighting.rooms[0]!
    const high = lighting['data'].slice()
    expect(room.lamps).toHaveLength(1)
    expect(room.lamps[0]!.position.y).toBeCloseTo(7 + height - 0.35)
    expect(room.lamps[0]!.range).toBeCloseTo(12 * 1.41 * 0.9)
    lighting.lampGain.value = 1.85
    lighting.setLampStates(() => true)
    if (height <= 8) expect(lighting['data']).toEqual(high)
    else {
      expect(room.lamps).toHaveLength(8)
      for (const [i, l] of room.lamps.entries()) expect(l.position.y).toBeCloseTo(14.5 + 15 * i, 6)
      expect(room.lamps.every((l) => l.range >= 19 && l.color.r > l.color.b)).toBe(true)
      expect(lighting['data'][12]).toBeGreaterThan(0.1)
      expect(lighting['data'][12]).toBeGreaterThan(10 * high[12]!)
      lighting.setLampStates(() => false)
      expect(Array.from(lighting['data'].slice(12, 15))).toEqual([0, 0, 0])
      lighting.lampGain.value = 1
      lighting.setLampStates(() => true)
      expect(lighting['data']).toEqual(high)
      lighting.lampGain.value = 1.85
      input.lamps = [lamp('fixture', new Vector3(6, 56, 6), new Color(1, 1, 1))]
      lighting.build(input)
      expect(lighting.rooms[0]!.lamps.map((l) => l.itemId)).toEqual(['fixture'])
    }
    lighting.dispose()
  })

  test('a 178 m hall with a central opening is covered beyond the old reach', () => {
    const input = hall()
    // Actual cut geometry. No triangle lies on the centre ray.
    input.covers = [
      box(5, 0.2, 12, 2.5, 185, 6),
      box(5, 0.2, 12, 9.5, 185, 6),
      box(2, 0.2, 5, 6, 185, 2.5),
      box(2, 0.2, 5, 6, 185, 9.5),
    ].map((object) => ({ object, kind: 'roof' }))
    const lighting = new RoomLighting()
    lighting.build(input)
    expect(lighting.rooms[0]!.enclosure).toEqual({ reason: 'covered', samples: 9, covered: 8 })
    expect(lighting.rooms[0]!.ceilingY).toBeCloseTo(184.9)
    expect(lighting.isEnclosedAt(new Vector3(3, 170, 3)).inside).toBe(true)
    lighting.dispose()
  })
  test('intermediate floors retain the hall ID and defer to upper open zones', () => {
    const input = hall()
    input.levels.push({ y: 30, building: 0 }, { y: 187, building: 0 })
    input.covers = [{ object: box(12, 0.2, 12, 6, 185, 6), kind: 'roof' }]
    input.zones.push({ id: 'terrace', levelIndex: 1, polygon: square(8, 0, 15), open: true })
    const lighting = new RoomLighting()
    lighting.build(input)
    expect(lighting.rooms).toHaveLength(2)
    expect(lighting.isEnclosedAt(new Vector3(3, 170, 3))).toEqual({ room: 0, inside: true })
    expect(lighting.isEnclosedAt(new Vector3(10, 32, 3))).toEqual({ room: 1, inside: false })
    expect(lighting.isEnclosedAt(new Vector3(3, 188, 3))).toEqual({ room: -1, inside: false })
    lighting.dispose()
  })
  test('a partial canopy, empty shaft and explicit terrace are excluded for distinct reasons', () => {
    const input = hall()
    const lighting = new RoomLighting()
    for (const [width, open, reason] of [
      [0, false, 'no-cover'],
      [3, false, 'partial-cover'],
      [12, true, 'open-air'],
    ] as const) {
      input.zones[0]!.open = open
      input.covers = width ? [{ object: box(width, 0.2, 12, 6, 185, 6), kind: 'roof' }] : []
      lighting.build(input)
      expect(lighting.rooms[0]!.enclosure.reason).toBe(reason)
      expect(lighting.rooms[0]!.enclosed).toBe(false)
      expect(lighting.rooms[0]!.lamps).toHaveLength(0)
    }
    lighting.dispose()
  })
  test('zone holes are excluded from the vote and slab holes let rays through to the sky', () => {
    const input = hall()
    input.zones[0]!.holes = [square(5, 5, 2)]
    input.covers = [{ object: box(12, 0.2, 12, 6, 12, 6), kind: 'slab', holes: [square(1, 1, 10)] }]
    const lighting = new RoomLighting()
    lighting.build(input)
    expect(lighting.rooms[0]!.enclosure).toEqual({ reason: 'no-cover', samples: 8, covered: 0 })
    input.covers[0]!.holes = [square(5, 5, 2)]
    lighting.build(input)
    expect(lighting.rooms[0]!.enclosure).toEqual({ reason: 'covered', samples: 8, covered: 8 })
    lighting.dispose()
  })
})
