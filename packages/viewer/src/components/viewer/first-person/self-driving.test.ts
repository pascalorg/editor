import { afterEach, describe, expect, test } from 'bun:test'
import { BoxGeometry, Mesh, MeshBasicMaterial, Scene } from 'three'
import { createProbe } from './drive-probe'
import {
  buildArrivalWaypoints,
  type CarPose,
  createDrivingState,
  type DrivingState,
  type Point,
  stepDrivingPhysics,
} from './driving-physics'
import { createSelfDriving } from './self-driving'

type Box = { x: [number, number]; y: [number, number]; z: [number, number]; tilt?: number }
const meshes: Mesh[] = []
afterEach(() => {
  for (const mesh of meshes.splice(0)) mesh.geometry.dispose()
})

function place(boxes: Box[]) {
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
  return { placed, probe: createProbe(scene, null, [], () => undefined) }
}

/** The arrival as the controller runs it: put on the ground at the gates, then driven by itself. */
function arrive(car: CarPose, boxes: Box[], each?: (seconds: number, placed: Mesh[]) => void) {
  const { placed, probe } = place(boxes)
  const route = buildArrivalWaypoints(car)
  const { x, z, yaw } = route[0]!
  const start: CarPose = { position: [x, (car.arrival ?? car).position[1], z], yaw }
  start.position[1] = probe.landing(start) ?? start.position[1]
  let state = createDrivingState(start, 'auto-arriving')
  const itself = createSelfDriving(route, probe)
  const heights: number[] = []
  let seconds = 0
  for (; state.phase === 'auto-arriving' && seconds < 90; seconds += 1 / 60) {
    each?.(seconds, placed)
    state = itself.step(state, 1 / 60, probe.ground(state))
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
/** The middle of a car that is 2.38 m long ahead of it, its nose at the wall. */
const AT_THE_WALL = 19.1 + 2.38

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
    const drive = (throttle: number, brake: number) => {
      let next = state
      for (let i = 0; i < 120; i++) {
        const clear = {
          clearAhead: probe.clearance(next, 1),
          clearBehind: probe.clearance(next, -1),
        }
        const input = { throttle, brake, steer: 0, ...clear, ...probe.ground(next) }
        next = stepDrivingPhysics(next, input, 1 / 60)
      }
      return next.position
    }
    expect(drive(1, 0)[2]).toBeGreaterThan(AT_THE_WALL)
    expect(drive(0, 1)[2]).toBeGreaterThan(state.position[2] + 2)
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
    const { state, seconds } = arrive(HOME, [DRIVEWAY, WALL], (seconds, [, wall]) => {
      // It has stood before it for a second by then.
      if (seconds > 4.5) wall!.position.y = 20
      wall!.updateMatrixWorld(true)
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
    expect(state.position[2]).toBeGreaterThan(19.1 + 1.41)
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

describe('where the car is put down', () => {
  const land = (y: number, ...boxes: Box[]) =>
    place(boxes).probe.landing({ position: [0, y, 0], yaw: 0 })
  const lawn: Box = { x: [-20, 20], y: [-0.2, 0], z: [-20, 20] }

  test('is the ground that holds it, over or under the height it is given', () => {
    expect(land(0, lawn)).toBeCloseTo(0, 6)
    expect(land(-5, lawn)).toBeCloseTo(0, 6)
    expect(land(9, lawn)).toBeCloseTo(0, 6)
    expect(land(0)).toBeUndefined()
  })

  test('is neither the top of a wall nor a roof over the ground', () => {
    const wall: Box = { x: [-0.1, 0.1], y: [0, 3], z: [-9, 9] }
    const roof: Box = { x: [-5, 5], y: [2.8, 3], z: [-5, 5] }
    expect(land(0, wall)).toBeUndefined()
    expect(land(-2, wall, lawn)).toBeCloseTo(0, 6)
    expect(land(-1.2, roof, lawn)).toBeCloseTo(0, 6)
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
      const tilt = Math.atan(grade)
      const run = 8
      const rise = run * grade
      const long = run / Math.cos(tilt)
      // The top of the ramp goes from (z 20, y 0) to (z 12, y rise).
      const middle = [rise / 2 - 0.1 * Math.cos(tilt), 16 - 0.1 * Math.sin(tilt)] as const
      const ramp: Box = {
        x: [-14, 6],
        y: [middle[0] - 0.1, middle[0] + 0.1],
        z: [middle[1] - long / 2, middle[1] + long / 2],
        tilt,
      }
      const terrace: Box = { ...DRIVEWAY, y: [-0.2, rise], z: [-4, 12] }
      const low: Box = { ...DRIVEWAY, z: [19.99, 60] }
      const up: CarPose = { position: [-4, rise, 4], yaw: 0 }
      const gate: CarPose['position'] = [-4, 0, 50]
      const waypoints: Point[] = [
        [-4, 40],
        [-4, 25],
      ]
      const climbed = arrive({ ...up, arrival: { position: gate, yaw: 0, waypoints } }, [
        low,
        ramp,
        terrace,
      ])
      parked(climbed.state, up)
      expect(climbed.state.position[1]).toBeCloseTo(rise, 2)

      const down: CarPose = { position: [-4, 0, 40], yaw: Math.PI }
      const top: CarPose['position'] = [-4, rise, 0]
      const lowered = arrive({ ...down, arrival: { position: top, yaw: Math.PI, waypoints: [] } }, [
        low,
        ramp,
        terrace,
      ])
      parked(lowered.state, down)
      expect(lowered.state.position[1]).toBeCloseTo(0, 2)
    },
  )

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
