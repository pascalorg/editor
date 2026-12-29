import { afterEach, describe, expect, test } from 'bun:test'
import { BoxGeometry, Mesh, MeshBasicMaterial, type Raycaster, Scene } from 'three'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { createProbe } from './drive-probe'
import {
  buildArrivalWaypoints,
  type CarPose,
  carPoint,
  createDrivingState,
  type DrivingState,
  type Point,
  stepDrivingPhysics,
} from './driving-physics'
import { createSelfDriving } from './self-driving'
import { atGates } from './way-ahead'

type Box = { x: [number, number]; y: [number, number]; z: [number, number]; tilt?: number }
const meshes: Mesh[] = []
afterEach(() => {
  for (const mesh of meshes.splice(0)) mesh.geometry.dispose()
})

/** The compiled scene draws the boxes in place of live meshes if `compiled`. */
function place(boxes: Box[], compiled = false) {
  const scene = new Scene()
  const placed = boxes.map(({ x, y, z, tilt = 0 }) => {
    const size = [x, y, z].map(([a, b]) => b - a) as [number, number, number]
    const mesh = new Mesh(new BoxGeometry(...size), new MeshBasicMaterial())
    mesh.position.set((x[0] + x[1]) / 2, (y[0] + y[1]) / 2, (z[0] + z[1]) / 2)
    mesh.rotation.x = tilt
    meshes.push(mesh)
    scene.add(mesh)
    return mesh
  })
  scene.updateMatrixWorld(true)
  const pick = (ray: Raycaster) => ray.intersectObjects(placed)
  const engine = { compiler: { pick } } as unknown as ViewerEngine
  const own = () => undefined
  const probe = compiled
    ? createProbe(new Scene(), engine, [], own)
    : createProbe(scene, null, [], own)
  return { placed, probe }
}
type Probe = ReturnType<typeof createProbe>

/** Half a car, from its middle to its bumper. */
const TO_BUMPER = 2.38
/** How far north the car comes: to the corner of a bumper that is first there. */
const reaches = (car: CarPose) =>
  Math.min(
    ...[-0.99, 0.99].flatMap((side) =>
      [-TO_BUMPER, TO_BUMPER].map((ahead) => carPoint(car, side, ahead, 0)[2]),
    ),
  )
/** How far its driver gets, and how high, on one pedal. */
function pedal(from: CarPose, probe: Probe, way: 1 | -1, seconds = 2, dt = 1 / 60, boost = false) {
  let state = createDrivingState(from)
  let highest = state.position[1]
  let emergencyStops = 0
  for (let i = 0; i < seconds / dt; i++) {
    const prevSpeed = Math.abs(state.speed)
    const clear =
      way > 0
        ? { clearAhead: probe.clearance(state, 1) }
        : { clearBehind: probe.clearance(state, -1) }
    const pedals = { throttle: way > 0 ? 1 : 0, brake: way > 0 ? 0 : 1, steer: 0, boost }
    state = stepDrivingPhysics(state, { ...pedals, ...clear, ...probe.ground(state) }, dt)
    if (prevSpeed > 1 && Math.abs(state.speed) < 0.01) emergencyStops += 1
    highest = Math.max(highest, state.position[1])
  }
  return { state, highest, emergencyStops }
}

/** The arrival as the controller runs it: put on the ground at the gates, then driven by itself. */
type Options = {
  each?: (seconds: number, placed: Mesh[]) => void
  dt?: number
  compiled?: boolean
}
function arrive(car: CarPose, boxes: Box[], { each, dt = 1 / 60, compiled }: Options = {}) {
  const { placed, probe } = place(boxes, compiled)
  const route = buildArrivalWaypoints(car)
  const start = atGates(probe.cast, car, route)
  start.position[1] = probe.landing(start) ?? start.position[1]
  let state = createDrivingState(start, 'auto-arriving')
  const itself = createSelfDriving(route, probe)
  const heights: number[] = []
  let seconds = 0
  for (; state.phase === 'auto-arriving' && seconds < 90; seconds += dt) {
    each?.(seconds, placed)
    state = itself.step(state, dt, probe.ground(state))
    heights.push(state.position[1])
  }
  return { state, start, heights, probe, seconds }
}

const parked = (state: DrivingState, car: CarPose) => {
  expect(state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
  expect(state.position[0]).toBeCloseTo(car.position[0], 2)
  expect(state.position[2]).toBeCloseTo(car.position[2], 2)
}

const HOME: CarPose = { position: [-4, 0, 4], yaw: 0 }
const DRIVEWAY: Box = { x: [-14, 6], y: [-0.2, 0], z: [-4, 40] }
const WALL: Box = { x: [-14, 6], y: [0, 3], z: [18.9, 19.1] }
/** The middle of a car with its bumper at the wall. */
const AT_THE_WALL = 19.1 + TO_BUMPER

/** A ramp from the ground, at z = 12 + `run`, up to a terrace that ends at z = 12 in a sheer wall. */
function rampTo(grade: number, run = 8) {
  const tilt = Math.atan(grade)
  const rise = run * grade
  const long = run / Math.cos(tilt)
  const [y, z] = [rise / 2 - 0.1 * Math.cos(tilt), 12 + run / 2 - 0.1 * Math.sin(tilt)]
  const ramp: Box = {
    x: [-14, 6],
    y: [y - 0.1, y + 0.1],
    z: [z - long / 2, z + long / 2],
    tilt,
  }
  const terrace: Box = { ...DRIVEWAY, y: [-0.2, rise], z: [-60, 12] }
  const low: Box = { ...DRIVEWAY, z: [11 + run, 90] }
  return { boxes: [low, ramp, terrace], rise }
}

describe('a wall across the way', () => {
  test.each([
    ['on a driveway', [DRIVEWAY, WALL]],
    ['with no floor to be found', [WALL]],
    ['on a driveway that ends at the wall', [{ ...DRIVEWAY, z: [19, 40] }, WALL]],
  ] as [string, Box[]][])('stops the car before it, %s, and its driver has it', (_, boxes) => {
    const { state, start, heights, probe } = arrive(HOME, boxes)
    expect(start.position).toEqual([expect.closeTo(-7.2, 6), expect.closeTo(0, 6), 30])
    expect(state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
    expect(state.position[2]).toBeGreaterThan(AT_THE_WALL)
    expect(state.position[2]).toBeLessThan(AT_THE_WALL + 1)
    expect(Math.max(...heights.map(Math.abs))).toBeLessThan(0.01)

    // The driver gets no farther, and can back away from it.
    expect(pedal(state, probe, 1).state.position[2]).toBeGreaterThan(AT_THE_WALL)
    expect(pedal(state, probe, -1).state.position[2]).toBeGreaterThan(state.position[2] + 2)
  })

  test.each([5, 12, 60])('stops it at %d frames a second too', (fps) => {
    const { probe } = place([DRIVEWAY, WALL])
    const route = buildArrivalWaypoints(HOME)
    const { x, z, yaw } = route[0]!
    let state = createDrivingState({ position: [x, 0, z], yaw }, 'auto-arriving')
    const itself = createSelfDriving(route, probe)
    for (let i = 0; i < 30 * fps; i++) state = itself.step(state, 1 / fps, probe.ground(state))
    expect(state.phase).toBe('driving')
    expect(state.position[2]).toBeGreaterThan(AT_THE_WALL)
  })

  test('that opens in time lets it through', () => {
    const { state, seconds } = arrive(HOME, [DRIVEWAY, WALL], {
      each(seconds, [, wall]) {
        // It has stood before it for a second by then.
        if (seconds > 4.5) wall!.position.y = 20
        wall!.updateMatrixWorld(true)
      },
    })
    parked(state, HOME)
    expect(seconds).toBeGreaterThan(8)
  })

  test('across the car where it starts leaves it there', () => {
    const { state, start } = arrive(HOME, [DRIVEWAY, { ...WALL, z: [29.4, 29.6] }])
    expect(state.phase).toBe('driving')
    expect(state.position[2]).toBe(start.position[2])
    expect(state.position[0]).toBe(start.position[0])
  })
})

describe('a floor that no car takes', () => {
  test.each([
    ['a low wall', { ...WALL, y: [0, 0.5] }],
    ['a planter that is as high as a bonnet', { ...WALL, y: [0, 0.9], z: [14, 19.1] }],
  ] as [string, Box][])('%s stops it', (_, box) => {
    const { state, heights } = arrive(HOME, [DRIVEWAY, box])
    expect(state).toMatchObject({ phase: 'driving', speed: 0 })
    expect(state.position[2]).toBeGreaterThan(AT_THE_WALL)
    expect(Math.max(...heights)).toBeLessThan(0.01)
  })

  test('the edge of a terrace stops it, a kerb does not', () => {
    const terrace = (y: number): Box[] => [
      { ...DRIVEWAY, z: [19, 40], y: [y - 0.2, y] },
      { ...DRIVEWAY, z: [-4, 19] },
    ]
    const edge = arrive(HOME, terrace(0.8))
    expect(edge.state.phase).toBe('driving')
    expect(edge.state.position[2]).toBeGreaterThan(19 + 1.41)
    expect(edge.state.position[1]).toBeCloseTo(0.8, 2)
    parked(arrive(HOME, terrace(0.15)).state, HOME)
  })
})

describe('a wall as low as a bench', () => {
  /** On the driveway at 0, its near side at z = 19 plus half of its thickness. */
  const low = (height: number, thick: number, z = 19): Box => ({
    x: [-14, 6],
    y: [0, height],
    z: [z - thick / 2, z + thick / 2],
  })
  const cases = [0.3, 0.4, 0.5].flatMap((height) =>
    [0.1, 0.2].flatMap((thick) => [false, true].map((live) => [height, thick, live] as const)),
  )

  test.each(cases)(
    '%d m high and %d m thick stops the car (compiled: %p)',
    (up, thick, compiled) => {
      for (const dt of [1 / 60, 0.1]) {
        // The floor is looked at every 0.2 m: a thin wall may be between two of them.
        for (const z of [18.95, 19, 19.05, 19.1, 19.15]) {
          const face = z + thick / 2
          const wall = low(up, thick, z)
          const { state, heights, probe } = arrive(HOME, [DRIVEWAY, wall], { dt, compiled })
          expect(state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
          expect(reaches(state)).toBeGreaterThan(face)
          expect(reaches(state)).toBeLessThan(face + 1)
          expect(Math.max(...heights)).toBeLessThan(0.01)

          const pushed = pedal(state, probe, 1, 3, dt)
          expect(reaches(pushed.state)).toBeGreaterThan(face)
          expect(pushed.highest).toBeLessThan(0.01)
          const back = pedal(state, probe, -1, 3, dt)
          expect(back.state.position[2]).toBeGreaterThan(state.position[2] + 2)
        }
      }
    },
  )

  test.each([
    ['ahead', 1],
    ['behind', -1],
  ] as const)('stops its driver at any speed, %s', (_, way) => {
    for (const dt of [1 / 60, 0.1]) {
      for (const [up, thick] of cases) {
        for (const [from, boost] of [
          [23, false],
          [40, false],
          [70, false],
          [85, true],
        ] as const) {
          const { probe } = place([{ ...DRIVEWAY, z: [-4, 90] }, low(up, thick)])
          const pose: CarPose = { position: [-4, 0, from], yaw: way > 0 ? 0 : Math.PI }
          const { state, highest } = pedal(pose, probe, way, 16, dt, boost)
          expect(reaches(state)).toBeGreaterThan(19 + thick / 2)
          expect(reaches(state)).toBeLessThan(19 + thick / 2 + 1)
          expect(highest).toBeLessThan(0.01)
        }
      }
    }
  })

  test('stops at a low wall with no driveway or an interrupted driveway, and stays at ground height', () => {
    const interrupted: Box = { ...DRIVEWAY, z: [21, 90] }
    for (const compiled of [false, true]) {
      for (const thick of [0.1, 0.2]) {
        const wall = low(0.5, thick, 19)
        const face = 19 + thick / 2
        // Default behind-car arrival on slabless ground: never spawns on the wall height y=0.5.
        const behind = arrive(HOME, [wall], { dt: 0.1, compiled })
        expect(behind.start.position[1]).toBeCloseTo(0, 6)
        expect(Math.max(...behind.heights.map(Math.abs))).toBeLessThan(0.01)
        expect(behind.state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
        expect(reaches(behind.state)).toBeGreaterThan(face)

        // Straight and explicit spawns on slabless ground.
        for (const x of [-4, -7.2]) {
          const arrival: CarPose['arrival'] = { position: [x, 0, 30], yaw: 0, waypoints: [] }
          const res = arrive({ ...HOME, arrival }, [wall], { dt: 0.1, compiled })
          expect(res.start.position[1]).toBeCloseTo(0, 6)
          expect(Math.max(...res.heights.map(Math.abs))).toBeLessThan(0.01)
          expect(res.state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
          expect(reaches(res.state)).toBeGreaterThan(face)
        }

        // Manual W+Shift boost with no driveway and with a driveway ending at z=21.
        for (const floorBoxes of [[], [interrupted]] as Box[][]) {
          const { probe } = place([...floorBoxes, wall], compiled)
          const boost = pedal({ position: [-4, 0, 30], yaw: 0 }, probe, 1, 8, 0.1, true)
          expect(reaches(boost.state)).toBeGreaterThan(face)
          expect(boost.highest).toBeLessThan(0.01)
        }
      }
    }
  })

  test('is seen past the top of a ramp and past its foot', () => {
    for (const grade of [0.1, 0.28]) {
      const { boxes, rise } = rampTo(grade)
      for (const gone of [0.4, 1, 2, 4]) {
        const top = low(rise + 0.5, 0.1, 12 - gone)
        const up = pedal({ position: [-4, 0, 30], yaw: 0 }, place([...boxes, top]).probe, 1, 8)
        expect(up.state.position[2]).toBeGreaterThan(12 - gone + 0.05 + TO_BUMPER - 0.1)
        expect(up.state.position[2]).toBeLessThan(12 - gone + TO_BUMPER + 1.2)
        const foot = low(0.5, 0.1, 20 + gone)
        const down = pedal(
          { position: [-4, rise, 4], yaw: Math.PI },
          place([...boxes, foot]).probe,
          1,
          8,
        )
        expect(down.state.position[2]).toBeLessThan(20 + gone - 0.05 - TO_BUMPER + 0.1)
        expect(down.state.position[2]).toBeGreaterThan(20 + gone - TO_BUMPER - 1.2)
      }
    }
  })
})

describe('what its driver may drive over', () => {
  test('is no wall from afar either: the one under a ramp is', () => {
    const { boxes, rise } = rampTo(0.28)
    const clear = (z: number, ...more: Box[]) => {
      const at = createDrivingState({ position: [-4, 0, z], yaw: 0 })
      return place([...boxes, ...more]).probe.clearance({ ...at, speed: 20 }, 1)
    }
    for (const z of [32, 29, 25]) expect(clear(z)).toBe(Number.POSITIVE_INFINITY)
    const wall: Box = { ...WALL, y: [0, rise + 0.5], z: [23.9, 24] }
    expect(clear(38, wall)).toBeCloseTo(38 - 2 - 24 - 0.35, 1)
  })

  test.each([1 / 60, 0.1])('a kerb of 15 cm, at %d s a frame', (dt) => {
    const kerb: Box = { ...DRIVEWAY, y: [-0.2, 0.15], z: [-40, 19] }
    for (const [way, yaw] of [
      [1, 0],
      [-1, Math.PI],
    ] as const) {
      const { probe } = place([DRIVEWAY, kerb])
      const { state } = pedal({ position: [-4, 0, 23], yaw }, probe, way, 5, dt)
      expect(state.position[2]).toBeLessThan(10)
      expect(state.position[1]).toBeCloseTo(0.15, 2)
      const down = pedal({ position: [-4, 0.15, 15], yaw: Math.PI - yaw }, probe, way, 5, dt)
      expect(down.state.position[2]).toBeGreaterThan(28)
      expect(down.state.position[1]).toBeCloseTo(0, 2)
    }
  })

  test.each([0.1, 0.2, 0.28])('a ramp of %d to a retaining wall, up and down', (grade) => {
    // A short one too: all of the car is on the flat when its nose is over the wall.
    for (const run of [1.2, 3, 8]) {
      const { boxes, rise } = rampTo(grade, run)
      for (const dt of [1 / 60, 0.1]) {
        const { probe } = place(boxes)
        for (const [way, yaw] of [
          [1, 0],
          [-1, Math.PI],
        ] as const) {
          for (const boost of [false, true]) {
            const up = pedal({ position: [-4, 0, 26], yaw }, probe, way, 8, dt, boost)
            expect(up.emergencyStops).toBe(0)
            expect(up.state.position[2]).toBeLessThan(6)
            expect(up.state.position[1]).toBeCloseTo(rise, 2)
            const down = pedal(
              { position: [-4, rise, 6], yaw: Math.PI - yaw },
              probe,
              way,
              8,
              dt,
              boost,
            )
            expect(down.emergencyStops).toBe(0)
            expect(down.state.position[2]).toBeGreaterThan(25)
            expect(down.state.position[1]).toBeCloseTo(0, 2)
          }
        }
      }
    }
  })
})

describe('where the car is put down', () => {
  const land = (y: number, ...boxes: Box[]) =>
    place(boxes).probe.landing({ position: [0, y, 0], yaw: 0 })
  const lawn: Box = { x: [-20, 20], y: [-0.2, 0], z: [-20, 20] }

  test('is the ground that holds it, at the height it is given or under it', () => {
    expect(land(0, lawn)).toBeCloseTo(0, 6)
    expect(land(-0.9, lawn)).toBeCloseTo(0, 6)
    expect(land(9, lawn)).toBeCloseTo(0, 6)
    expect(land(0)).toBeUndefined()
  })

  test('is neither the top of a wall nor a roof', () => {
    const wall: Box = { x: [-0.1, 0.1], y: [0, 3], z: [-9, 9] }
    const roof: Box = { x: [-5, 5], y: [2.8, 3], z: [-5, 5] }
    expect(land(0, wall)).toBeUndefined()
    expect(land(5, wall, lawn)).toBeCloseTo(0, 6)
    expect(land(0, roof)).toBeUndefined()
    expect(land(0, roof, lawn)).toBeCloseTo(0, 6)
    // A deck that the gates stand on is no roof, whatever is over and under it.
    const higher: Box = { ...roof, y: [5.8, 6] }
    expect(land(3, higher, roof, lawn)).toBeCloseTo(3, 6)
  })

  const CANOPY: Box = { x: [-14, 6], y: [2.9, 3], z: [25, 35] }
  /** The scene's own gates, at the place where the car would start without them. */
  const gates = (y: number, drawnAt = y): CarPose['arrival'] => ({
    position: [-7.2, y, 30],
    drawnAt,
    yaw: 0,
    waypoints: [
      [-6.6, 22],
      [-4.7, 13],
    ],
  })

  describe.each([
    ['live', false],
    ['compiled', true],
  ])('under a canopy, %s', (_, compiled) => {
    test.each([
      ['behind the car', HOME],
      ['at the gates of the scene', { ...HOME, arrival: gates(0) }],
      ['at gates that a slab over them has lifted', { ...HOME, arrival: gates(3, 0) }],
    ] as [string, CarPose][])('%s, is the ground and not the canopy', (_, car) => {
      for (const floor of [[], [DRIVEWAY]]) {
        for (const dt of [1 / 60, 0.1]) {
          const blocked = arrive(car, [CANOPY, WALL, ...floor], { dt, compiled })
          expect(blocked.start.position[1]).toBeCloseTo(0, 6)
          expect(Math.max(...blocked.heights.map(Math.abs))).toBeLessThan(0.01)
          expect(blocked.state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
          expect(blocked.state.position[2]).toBeGreaterThan(AT_THE_WALL)

          const free = arrive(car, [CANOPY, ...floor], { dt, compiled })
          parked(free.state, car)
          expect(Math.max(...free.heights.map(Math.abs))).toBeLessThan(0.01)
        }
      }
    })
  })

  test('is a deck that the car or its gates are on, and not the ground below', () => {
    const deck: Box = { ...DRIVEWAY, y: [2.8, 3] }
    const roof: Box = { ...CANOPY, y: [5.8, 6] }
    const upstairs: CarPose = { ...HOME, position: [-4, 3, 4] }
    for (const arrival of [undefined, gates(3), gates(3, 0)]) {
      const car = { ...upstairs, arrival }
      const { start, state } = arrive(car, [DRIVEWAY, deck, roof])
      expect(start.position[1]).toBeCloseTo(3, 6)
      parked(state, car)
      expect(state.position[1]).toBeCloseTo(3, 6)
    }
  })

  test('is up or down the road that leads to the car, past walls on it', () => {
    for (const grade of [0.1, 0.28]) {
      const { boxes, rise } = rampTo(grade)
      const above: CarPose = { position: [-4, rise, 4], yaw: 0 }
      const below: CarPose = { position: [-4, 0, 30], yaw: Math.PI }
      const wall: Box = { ...WALL, y: [0, rise + 0.5], z: [9, 9.2] }
      for (const extra of [[], [wall], [CANOPY, { ...CANOPY, y: [7, 7.2], z: [0, 9] } as Box]]) {
        expect(arrive(above, [...boxes, ...extra]).start.position[1]).toBeCloseTo(0, 2)
        expect(arrive(below, [...boxes, ...extra]).start.position[1]).toBeCloseTo(rise, 2)
      }
      const { state } = arrive(below, boxes)
      parked(state, below)
      expect(state.position[1]).toBeCloseTo(0, 2)
    }
  })
})

describe('a free way', () => {
  test('is driven to its end, with or without a floor', () => {
    for (const boxes of [[DRIVEWAY], []]) {
      const { state, seconds } = arrive(HOME, boxes)
      parked(state, HOME)
      expect(seconds).toBeLessThan(15)
    }
  })

  test('may end up against a wall, between two others', () => {
    const { state } = arrive(HOME, [
      DRIVEWAY,
      { x: [-9, 1], y: [0, 3], z: [1.3, 1.5] },
      { x: [-5.4, -5.2], y: [0, 3], z: [1.5, 8] },
      { x: [-2.8, -2.6], y: [0, 3], z: [1.5, 8] },
    ])
    parked(state, HOME)
  })

  test.each([0.1, 0.2, 0.28])(
    'climbs a ramp of %d to a terrace on a retaining wall, and goes down it',
    (grade) => {
      const { boxes, rise } = rampTo(grade)
      const up: CarPose = { position: [-4, rise, 4], yaw: 0 }
      const gate: CarPose['position'] = [-4, 0, 50]
      const waypoints: Point[] = [
        [-4, 40],
        [-4, 25],
      ]
      const climbed = arrive({ ...up, arrival: { position: gate, yaw: 0, waypoints } }, boxes)
      parked(climbed.state, up)
      expect(climbed.state.position[1]).toBeCloseTo(rise, 2)

      const down: CarPose = { position: [-4, 0, 40], yaw: Math.PI }
      const top: CarPose['position'] = [-4, rise, 0]
      const lowered = arrive(
        { ...down, arrival: { position: top, yaw: Math.PI, waypoints: [] } },
        boxes,
      )
      parked(lowered.state, down)
      expect(lowered.state.position[1]).toBeCloseTo(0, 2)
    },
  )

  test('may start on a ramp, right at the wall under it', () => {
    const { boxes, rise } = rampTo(0.28)
    const car: CarPose = { position: [-4, rise, -6], yaw: 0 }
    for (const z of [12.6, 13, 14]) {
      const position: CarPose['position'] = [-4, rise - 0.28 * (z - 12), z]
      const arrival = { position, yaw: 0, waypoints: [[-4, 8]] as Point[] }
      parked(arrive({ ...car, arrival }, boxes).state, car)
    }
  })

  test('goes round a bend whose walls are straight ahead of it', () => {
    const car: CarPose = { position: [20, 0, 0], yaw: -Math.PI / 2 }
    const waypoints: Point[] = [
      [0, 20],
      [0, 8],
      [2.3, 2.3],
      [8, 0],
    ]
    const arrival = { position: [0, 0, 35] as CarPose['position'], yaw: 0, waypoints }
    const { state, seconds } = arrive({ ...car, arrival }, [
      { x: [-20, 40], y: [-0.2, 0], z: [-20, 40] },
      { x: [-3, 30], y: [0, 3], z: [-2.2, -2] },
      { x: [-2.2, -2], y: [0, 3], z: [-2, 40] },
    ])
    parked(state, car)
    expect(seconds).toBeLessThan(20)
  })
})
