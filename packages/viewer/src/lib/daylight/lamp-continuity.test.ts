import { expect, test } from 'bun:test'
import { Color, PerspectiveCamera, Vector3 } from 'three'
import {
  type SpotFrame,
  type SpotHold,
  spotIntensity,
  updateSpotHolds,
  viewOf,
} from './lamp-continuity'
import type { RoomLamp } from './rooms'

type At = [x: number, y: number, z: number]
const lamp = (itemId: string, at: At, intensity: number): RoomLamp => ({
  itemId,
  position: new Vector3(...at),
  color: new Color(1, 1, 1),
  range: 6,
  intensity,
  on: true,
})

/**
 * A hotel tea gallery, metres over its floor: brass lamps on coffee tables, arc lamps, a pendant and
 * brighter lamps under a 6.7 m ceiling.
 */
const gallery = () => [
  lamp('table-a', [18.72, 0.88, 17.78], 6.97),
  lamp('table-b', [23.45, 0.88, 12.25], 6.97),
  lamp('table-c', [22.5, 0.92, 15.6], 6.97),
  lamp('table-d', [20.25, 0.88, 24.8], 6.97),
  lamp('arc-a', [23.35, 1.57, 24.48], 8.13),
  lamp('arc-b', [25.23, 1.57, 15.6], 8.13),
  lamp('pendant', [22.51, 4.85, 15.67], 10.98),
  lamp('ceiling-a', [16.2, 5.29, 8], 11.22),
  lamp('ceiling-b', [18.4, 5.29, 16.5], 11.22),
  lamp('ceiling-c', [21, 5.29, 25], 11.22),
  lamp('ceiling-d', [25.4, 5.29, 14], 11.22),
  lamp('ceiling-e', [24.8, 5.29, 21.5], 11.22),
]

const FRAME = 1 / 60

/** Drives the spots of `rooms` from a camera, as the viewer does. */
function stage(rooms: RoomLamp[][], { ultra = true, oneShadow = false } = {}) {
  const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 500)
  const holds: (SpotHold | undefined)[] = [undefined, undefined, undefined]
  const frame = (motion: SpotFrame['motion'], room = 0, delta = FRAME) => {
    camera.updateMatrixWorld()
    const fading = updateSpotHolds(holds, {
      room,
      floor: 0,
      eye: camera.position,
      view: ultra ? viewOf(camera) : undefined,
      oneShadow,
      motion,
      delta,
      lampsOf: (index) => rooms[index],
      strength: ({ intensity }) => intensity,
    })
    return { fading, lit: lit() }
  }
  const lit = () =>
    Object.fromEntries(
      holds
        .filter((hold) => hold?.level)
        .map((hold) => [hold!.lamp.itemId!, spotIntensity(hold!.lamp.intensity, hold!.level)]),
    )
  const slots = () => holds.map((hold) => (hold?.level ? hold.lamp.itemId : undefined))
  return { camera, frame, slots }
}
type Stage = ReturnType<typeof stage>

/** Walks along `heading` from `target`, facing it, at 1.5 m/s. */
function walk(
  { camera, frame }: Stage,
  target: RoomLamp,
  heading: number,
  from: number,
  to: number,
) {
  const steps = Math.round(Math.abs(to - from) / (1.5 * FRAME))
  const path: { distance: number; pool: number }[] = []
  let jump = 0
  let before: Record<string, number> | undefined
  for (let i = 0; i <= steps; i++) {
    const distance = from + ((to - from) * i) / steps
    camera.position.set(
      target.position.x + Math.cos(heading) * distance,
      1.6,
      target.position.z + Math.sin(heading) * distance,
    )
    camera.lookAt(target.position)
    const { lit } = frame(i ? 'walk' : 'cut')
    if (before)
      for (const id of new Set([...Object.keys(before), ...Object.keys(lit)]))
        jump = Math.max(jump, Math.abs((lit[id] ?? 0) - (before[id] ?? 0)))
    before = lit
    path.push({ distance, pool: lit[target.itemId!] ?? 0 })
  }
  const lostAt = path.find(({ pool }, i) => i && !pool && path[i - 1]!.pool)?.distance
  return { path, jump, lostAt }
}

const HEADING = Math.PI / 4

test('nearness alone takes the pool of a table lamp away about 5 m back', () => {
  const lamps = gallery()
  const { path, lostAt } = walk(stage([lamps], { ultra: false }), lamps[0]!, HEADING, 1.2, 12)
  expect(path[0]!.pool).toBeCloseTo(6.97)
  expect(lostAt).toBeGreaterThan(4)
  expect(lostAt).toBeLessThan(6)
})

test('on Ultra a table lamp in view keeps its whole pool from 1 m to 12 m', () => {
  const lamps = gallery()
  const { path, lostAt } = walk(stage([lamps]), lamps[0]!, HEADING, 1.2, 12)
  expect(lostAt).toBeUndefined()
  expect(Math.min(...path.map(({ pool }) => pool))).toBeCloseTo(6.97)
})

test('on Ultra a table lamp has its whole pool once the eye has walked up to it', () => {
  const lamps = gallery()
  for (const target of lamps.slice(0, 4))
    for (let heading = 0; heading < 8; heading++) {
      const set = stage([lamps])
      walk(set, target, (heading * Math.PI) / 4, 9, 1.2)
      while (set.frame('still').fading);
      expect(set.frame('still').lit[target.itemId!]).toBeCloseTo(6.97)
    }
})

test('of lamps about as near, the one in view comes first', () => {
  const front = lamp('front', [0, 0.9, -5], 7)
  const rooms = [[-1, 0, 1].map((x) => lamp(`behind${x}`, [x, 2.5, 4], 7)).concat(front)]
  expect(stage(rooms, { ultra: false }).frame('cut').lit).not.toHaveProperty('front')
  expect(stage(rooms).frame('cut').lit).toHaveProperty('front')
})

test('turning around on the spot keeps the lamps close by lit', () => {
  const lamps = gallery()
  for (const target of lamps.slice(0, 4))
    for (let side = 0; side < 8; side++) {
      const { camera, frame } = stage([lamps])
      const angle = (side * Math.PI) / 4
      const { x, z } = target.position
      camera.position.set(x + Math.cos(angle) * 2, 1.6, z + Math.sin(angle) * 2)
      camera.lookAt(target.position)
      frame('cut')
      // Two turns at 90 degrees a second.
      for (let i = 0; i < 8 / FRAME; i++) {
        camera.rotateOnWorldAxis(new Vector3(0, 1, 0), (Math.PI / 2) * FRAME)
        const { lit } = frame('walk')
        if (viewOf(camera).containsPoint(target.position))
          expect(lit[target.itemId!]).toBeCloseTo(6.97)
      }
    }
})

test.each([true, false])('no spot changes by a visible step while walking (Ultra %p)', (ultra) => {
  const lamps = gallery()
  for (const target of lamps.slice(0, 4))
    for (const [from, to] of [
      [1.2, 12],
      [12, 1.2],
    ] as const)
      for (let heading = 0; heading < 8; heading++) {
        const { jump } = walk(stage([lamps], { ultra }), target, (heading * Math.PI) / 4, from, to)
        // 7 is a spot switched off in one frame.
        expect(jump).toBeLessThan(0.45)
      }
})

test('a fade runs to its end after the eye stops, and only then rests', () => {
  const lamps = gallery()
  const set = stage([lamps], { ultra: false })
  walk(set, lamps[0]!, HEADING, 1.2, 4)
  let distance = 4
  let last = set.frame('still')
  while (!last.fading && distance < 8) {
    distance += 0.05
    set.camera.position.x = lamps[0]!.position.x + Math.cos(HEADING) * distance
    set.camera.position.z = lamps[0]!.position.z + Math.sin(HEADING) * distance
    last = set.frame('walk')
  }
  expect(last.fading).toBe(true)
  let frames = 0
  while (set.frame('still').fading) frames++
  // Out, then in: 0.45 s each.
  expect(frames * FRAME).toBeGreaterThan(0.8)
  expect(frames * FRAME).toBeLessThan(1)
  expect(Object.values(set.frame('still').lit)).toEqual([7, 7, 7])
})

test('switches and cuts show at once', () => {
  const lamps = [1, 2, 3, 4].map((x) => lamp(`l${x}`, [x, 2, 0], 6))
  const set = stage([lamps], { ultra: false })
  expect(set.frame('cut').lit).toEqual({ l1: 6, l2: 6, l3: 6 })
  lamps[0]!.on = false
  expect(set.frame('still').lit).toEqual({ l2: 6, l3: 6, l4: 6 })
  lamps[0]!.on = true
  set.camera.position.x = -4
  expect(set.frame('cut')).toEqual({ fading: false, lit: { l1: 6, l2: 6, l3: 6 } })
})

test('walking out of a room fades its spots, and a room that goes away takes them at once', () => {
  const rooms = [[lamp('a', [0, 1, 0], 6)], [lamp('b', [9, 1, 0], 6)]]
  const set = stage(rooms)
  set.frame('cut')
  const out = set.frame('walk', -1)
  expect(out.fading).toBe(true)
  expect(out.lit.a).toBeGreaterThan(5.9)
  rooms[0] = []
  expect(set.frame('still', -1).lit).toEqual({})

  rooms[0] = [lamp('a', [0, 1, 0], 6)]
  set.frame('cut')
  expect(set.frame('still', -1).lit).toEqual({})
})

test('walking into the next room hands the spots over, and stopping there does not cut it short', () => {
  const rooms = [[lamp('a', [0, 1, 0], 6)], [lamp('b', [9, 1, 0], 6)]]
  const set = stage(rooms)
  set.frame('cut')
  const { a, b } = set.frame('walk', 1).lit
  expect(a).toBeGreaterThan(5.9)
  expect(b).toBeGreaterThan(0)
  expect(b).toBeLessThan(0.1)
  expect(set.frame('still', 1).lit.a).toBeGreaterThan(5.8)
  while (set.frame('still', 1).fading);
  expect(set.frame('still', 1).lit).toEqual({ b: 6 })
})

test('a rebuild of the rooms and a trip outside keep each lamp on the spot that has its shadow map', () => {
  const rooms = [[0, 9].map((x) => lamp(`l${x}`, [x, 2, 0], 6))]
  const set = stage(rooms, { ultra: false })
  set.frame('cut')
  expect(set.slots()).toEqual(['l0', 'l9', undefined])
  rooms[0] = rooms[0]!.map((old) => ({ ...old, position: old.position.clone() }))
  expect(set.frame('walk')).toEqual({ fading: false, lit: { l0: 6, l9: 6 } })
  set.frame('still', -1)
  set.camera.position.x = 9
  set.frame('cut')
  expect(set.slots()).toEqual(['l0', 'l9', undefined])
})

test('the only spot with a shadow goes to the strongest lamp', () => {
  const rooms = [[1, 2, 3].map((x) => lamp(`l${x}`, [x, 2, 0], 8 - x))]
  const set = stage(rooms, { ultra: false, oneShadow: true })
  set.frame('cut')
  expect(set.slots()[0]).toBe('l1')
  rooms[0]![0]!.on = false
  set.frame('still')
  expect(set.slots()[0]).toBe('l2')
})

test('lit spots keep their lamps while the view moves, and ask for one frame at rest', () => {
  const lamps = [lamp('west', [0, 1, 0], 5), lamp('east', [20, 1, 0], 5)]
  const holds: (SpotHold | undefined)[] = [undefined]
  let asked = 0
  const frame = (x: number, moving: boolean) =>
    updateSpotHolds(holds, {
      room: 0,
      floor: 0,
      eye: new Vector3(x, 1.6, 0),
      oneShadow: true,
      motion: 'still',
      delta: FRAME,
      lampsOf: () => lamps,
      strength: ({ intensity }) => intensity,
      keep: moving
        ? { current: (held) => (held.on ? held : undefined), waiting: () => asked++ }
        : undefined,
    })
  frame(1, true)
  expect([holds[0]?.owner, asked]).toEqual(['west', 0])
  frame(19, true)
  expect([holds[0]?.owner, holds[0]?.level, asked]).toEqual(['west', 1, 1])
  frame(19, false)
  expect([holds[0]?.owner, asked]).toEqual(['east', 1])
  // A lamp switched off gives its spot up at once, moving or not.
  lamps[1]!.on = false
  frame(19, true)
  expect(holds[0]?.owner).toBe('west')
})
