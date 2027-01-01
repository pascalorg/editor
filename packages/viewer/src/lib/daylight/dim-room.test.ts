import { afterEach, describe, expect, test } from 'bun:test'
import { Vector3 } from 'three'
import { vec3 } from 'three/tsl'
import { cpuNode } from './__tests__/node-cpu'
import { lampMood, openDimRoom, roomFillNode } from './dim-room'
import { hallShare } from './hall-light'
import type { RoomLighting } from './rooms'
import { daylightUniforms } from './runtime'

const { ultraDimRoom, ultraRoomFill, ultraFillFloor, ultraNightGlow, ultraLampMood } =
  daylightUniforms
afterEach(() => {
  ultraLampMood.value = 0
  ultraNightGlow.value = 0
  ultraDimRoom.value = 0
  ultraRoomFill.value.set(0, 0, 0, 0)
  ultraFillFloor.value = 0
})

const FLOOR = 3
const pane = (x: number, z: number, kind = 0, gain = 1) => ({
  kind,
  gain,
  width: 1.8,
  height: 1.4,
  normal: new Vector3(x, 0, z),
})
/** One room whose light comes `dayE` from its panes; the shader's day gains are 1 here. */
const house = (dayE: number, portals = [pane(0, 1)]) =>
  ({
    rooms: [{ dayE, portals, centroid: new Vector3(1.5, FLOOR, 1.5) }],
    portalGain: { value: 1 },
    bounceGain: { value: 1 },
  }) as unknown as RoomLighting
/** Irradiance of a small bathroom with one window at midday. */
const DIM = 0.55
const open = (rooms: RoomLighting, irradiance: number, room = 0) =>
  openDimRoom(rooms, room, irradiance, 1)

const fill = cpuNode({ height: 'float', normal: 'vec3' }, ({ height, normal }) =>
  vec3(roomFillNode(vec3(1, height, 1), normal)),
)
const at = (normal: number[], height = FLOOR + 2.3) => fill({ height, normal })[0]!

describe('the exposure of a room on an Ultra day', () => {
  test('rises where the windows leave it dim', () => {
    ultraDimRoom.value = 1
    expect(open(house(DIM), DIM)).toEqual({ stops: 0.6, settled: true })
  })

  test('stays put in a bright room, under lamplight, outdoors, at night and below Ultra', () => {
    ultraDimRoom.value = 1
    expect(open(house(1), 1).stops).toBe(0)
    expect(open(house(DIM * 0.1), DIM).stops).toBe(0)
    expect(open(house(DIM), DIM, -1).stops).toBe(0)
    expect(open(house(0), DIM).stops).toBe(0)
    ultraDimRoom.value = 0
    expect(open(house(DIM), DIM).stops).toBe(0)
    expect(ultraRoomFill.value.toArray()).toEqual([0, 0, 0, 0])
  })

  test('eases in and out, and reports when it rests', () => {
    ultraDimRoom.value = 1
    const rooms = house(DIM)
    const first = openDimRoom(rooms, 0, DIM, 0.3)
    expect(first.stops).toBeGreaterThan(0)
    expect(first.stops).toBeLessThan(0.6)
    expect(first.settled).toBe(false)
    for (let i = 0; i < 40; i++) openDimRoom(rooms, 0, DIM, 0.3)
    expect(openDimRoom(rooms, 0, DIM, 0.3)).toEqual({ stops: 0.6, settled: true })
    expect(openDimRoom(rooms, -1, DIM, 0.3).settled).toBe(false)
    for (let i = 0; i < 40; i++) openDimRoom(rooms, -1, DIM, 0.3)
    expect(openDimRoom(rooms, -1, DIM, 0.3)).toEqual({ stops: 0, settled: true })
  })
})

describe('the light between the surfaces of that room', () => {
  test('is exactly what the room holds while none is opened up', () => {
    for (const normal of [
      [0, 1, 0],
      [0, 0, 1],
      [-1, 0, 0],
    ])
      for (const height of [0, FLOOR, 9]) expect(at(normal, height)).toBe(1)
  })

  test('mostly reaches faces turned away from the window, and adds none to those it lights', () => {
    ultraDimRoom.value = 1
    open(house(DIM), DIM)
    expect(at([0, 0, 1])).toBeCloseTo(6.25, 10)
    expect(at([1, 0, 0])).toBeCloseTo(3, 10)
    expect(at([0, -1, 0])).toBeCloseTo(3, 10)
    expect(at([0, 0, -1])).toBe(1)
  })

  test('builds up from the floor of the room, at any storey', () => {
    ultraDimRoom.value = 1
    open(house(DIM), DIM)
    const heights = [0, 0.8, 1.2, 1.7, 2.2].map((up) => at([0, 0, 1], FLOOR + up))
    expect(heights.slice(0, 2)).toEqual([1, 1])
    expect(heights).toEqual(heights.toSorted((a, b) => a - b))
    expect(heights[4]).toBeCloseTo(6.25, 10)
  })

  test('has no dark wall between facing windows, and ignores doors to other rooms', () => {
    ultraDimRoom.value = 1
    open(house(DIM, [pane(0, 1), pane(0, -1)]), DIM)
    expect(at([0, 0, 1])).toBeCloseTo(3, 10)
    open(house(DIM, [pane(0, 1), pane(1, 0, 1), pane(1, 0, 2, 0)]), DIM)
    expect(at([1, 0, 0])).toBeCloseTo(3, 10)
    expect(at([0, 0, 1])).toBeCloseTo(6.25, 10)
  })
})

describe('the mood of an Ultra night', () => {
  const lamp = (candela?: number, on = true) => ({ on, candela })
  const inRoom = (
    [area, height]: [number, number],
    night: number,
    ...lamps: ReturnType<typeof lamp>[]
  ) => {
    ultraNightGlow.value = night
    const hall = hallShare([{ area, centroid: new Vector3(0, FLOOR, 0), ceilingY: FLOOR + height }])
    return lampMood({ rooms: [{ lamps, hall }] } as unknown as RoomLighting, 0)
  }
  // A tall bathroom with one window.
  const stops = (night: number, ...lamps: ReturnType<typeof lamp>[]) =>
    inRoom([11, 2.7], night, ...lamps)
  // Two bathrooms with a globe on either side of the mirror and one on the ceiling.
  const low = [lamp(2.4), lamp(2.4), lamp(1.8)]
  const bright = [lamp(2.8), lamp(2.8), lamp(5.6)]

  test('keeps a room dark that was lit low, and leaves one that was not alone', () => {
    expect(stops(1, ...low)).toBeCloseTo(-0.383, 3)
    expect(stops(1, ...bright)).toBeCloseTo(0, 10)
  })

  test('is that of a small room: a hall lit by many low fittings keeps its exposure', () => {
    const dining = Array.from({ length: 24 }, () => lamp(2.47))
    expect(inRoom([626, 3.2], 1, ...dining)).toBeCloseTo(0, 10)
    expect(inRoom([49, 6.7], 1, lamp(3))).toBeCloseTo(0, 10)
    expect(inRoom([11, 2.7], 1, ...dining)).toBeCloseTo(-0.318, 2)
    const larger = [11, 25, 30, 40, 50].map((area) => inRoom([area, 2.7], 1, ...low))
    expect(larger[1]).toBe(larger[0]!)
    expect(larger).toEqual(larger.toSorted((a, b) => a - b))
  })

  test('follows the lamps smoothly, and stops at 0.4 EV', () => {
    const levels = [0, 1, 2, 2.5, 3, 3.6, 5].map((candela) => stops(1, lamp(candela)))
    expect(levels[0]).toBeCloseTo(-0.4, 10)
    expect(levels.toSorted((a, b) => a - b)).toEqual(levels)
    expect(levels[4]).toBeCloseTo(-0.13, 2)
  })

  test('leaves real photometric levels and rooms without fittings alone', () => {
    expect(stops(1, lamp(110), lamp(1800))).toBeCloseTo(0, 10)
    expect(stops(1, lamp(undefined))).toBe(0)
    expect(stops(1)).toBe(0)
  })

  test('counts lit lamps only', () => {
    expect(stops(1, ...bright, lamp(0.5, false))).toBeCloseTo(0, 10)
    expect(stops(1, lamp(0.5, false))).toBe(0)
  })

  describe('reaches the glare of its lamps', () => {
    const rooms = [low, bright].map((lamps) => ({ ...house(0, []).rooms[0], lamps, hall: 0 }))
    const enter = (room: number, gain = 1) =>
      openDimRoom({ ...house(0), rooms } as unknown as RoomLighting, room, DIM, gain)

    test('in full from the first evening light, and not outdoors or by day', () => {
      ultraNightGlow.value = 0.1
      enter(0)
      expect(ultraLampMood.value).toBeCloseTo(0.957, 3)
      enter(1)
      expect(ultraLampMood.value).toBeCloseTo(0, 10)
      enter(0)
      enter(-1)
      expect(ultraLampMood.value).toBe(0)
      ultraNightGlow.value = 0
      enter(0)
      expect(ultraLampMood.value).toBe(0)
    })

    test('without a jump from one room to the next', () => {
      ultraNightGlow.value = 1
      enter(0)
      const { settled } = enter(1, 0.3)
      expect(ultraLampMood.value).toBeGreaterThan(0.6)
      expect(settled).toBe(false)
      for (let i = 0; i < 40; i++) enter(1, 0.3)
      expect(enter(1, 0.3)).toEqual({ stops: 0, settled: true })
    })
  })

  test('is absent by day and below Ultra, and comes with the dusk', () => {
    expect(stops(0, ...low)).toBe(0)
    expect(stops(0.5, ...low)).toBeCloseTo(stops(1, ...low) / 2, 10)
    expect(lampMood({ rooms: [] } as unknown as RoomLighting, -1)).toBe(0)
  })
})
