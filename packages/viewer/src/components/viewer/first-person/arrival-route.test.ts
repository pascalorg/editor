import { describe, expect, test } from 'bun:test'
import { BoxGeometry, Mesh, MeshBasicMaterial, Scene } from 'three'
import { createProbe } from './drive-probe'
import {
  type ArrivalWaypoint,
  buildArrivalWaypoints,
  type CarPose,
  carPoint,
  createDrivingState,
  type DrivingState,
  forwardOf,
  MAX_SPEED,
  MAX_STEER,
  type Point,
  sampleArrival,
  stepAutoArrival,
  WHEELBASE,
  wrapAngle,
  yawToward,
} from './driving-physics'
import { createSelfDriving } from './self-driving'

const pairs = (flat: number[]) =>
  flat.flatMap((x, i): Point[] => (i % 2 ? [] : [[x, flat[i + 1]!]]))

/** Boxes round a gated court (world x, z) that the arriving car must not touch. */
const COURT_OBSTACLES: Record<string, [number, number, number, number]> = {
  gatePierNorth: [69.9, -31.0, 71.2, -29.6],
  gatePierSouth: [71.5, -22.9, 72.8, -21.5],
  courtWallWest: [-13.9, -26.34, -7.2, -25.62],
  courtWallEast: [2.2, -26.34, 24.4, -25.62],
  bollards: [3.9, -25.48, 22.9, -25.31],
  canopyPierWest: [-5.05, -20.52, -4.55, -19.64],
  canopyPierEast: [4.55, -20.52, 5.05, -19.64],
  facade: [-11, -16.11, 13, -15],
  facadeWest: [-15, -15.54, -11, -14.8],
  offThePaving: [-14.4, -17.3, 22, -16.11],
}
const LEADING_IN = pairs([84, -28.8, 71.35, -26.25, 56, -23.5, 45, -22.5, 32.5, -21.9, 20, -21.9])
/** Past the canopy, around the island, then in between the canopy piers from the north. */
const ROUND_THE_ISLAND = [
  ...pairs([8, -22.3, -5.77, -23.11, -10.42, -20.9, -18.39, -16.98]),
  ...[16, 56, 96, 136, 176].map((degrees): Point => {
    const angle = (-degrees * Math.PI) / 180
    return [-19.5 + 4.71 * Math.sin(angle), -21.5 + 4.71 * Math.cos(angle)]
  }),
  ...pairs([-16.03, -25.09, -12.44, -23.12, -4.96, -22.51, -3.3, -21.5, -2.18, -20.62]),
]
const STRAIGHT_IN = pairs([10.4, -22.6, 6.4, -21.7])
const parked: CarPose = { position: [1.4, 36, -20.2], yaw: -Math.PI / 2 }
const arrivingAt = (car: CarPose, start: Point, waypoints: Point[]): CarPose => {
  const position: CarPose['position'] = [start[0], car.position[1], start[1]]
  const [x, z] = waypoints[0]!
  return { ...car, arrival: { position, yaw: yawToward(position, [x, 0, z]), waypoints } }
}
const GATES: Point = [96.85, -31.35]
const court = arrivingAt(parked, GATES, [...LEADING_IN, ...ROUND_THE_ISLAND])
const direct = arrivingAt({ ...parked, yaw: Math.PI / 2 }, GATES, [...LEADING_IN, ...STRAIGHT_IN])

/** Outline of a 1.98 x 4.76 m car, sampled every quarter metre. */
function outline({ x, z, yaw }: ArrivalWaypoint) {
  const pose: CarPose = { position: [x, 0, z], yaw }
  const points: [number, number, number][] = []
  for (let along = -2.38; along <= 2.381; along += 0.238)
    points.push(carPoint(pose, 0.99, along, 0), carPoint(pose, -0.99, along, 0))
  for (let across = -0.99; across <= 0.991; across += 0.198)
    points.push(carPoint(pose, across, 2.38, 0), carPoint(pose, across, -2.38, 0))
  return points
}

describe('cinematic arrival', () => {
  test('the route of a gated court starts outside the gates and sweeps the court without touching anything', () => {
    const route = buildArrivalWaypoints(court)
    const gate: [number, number] = [71.35, -26.25]
    expect(Math.hypot(route[0]!.x - gate[0], route[0]!.z - gate[1])).toBeCloseTo(26, 0)
    expect(Math.min(...route.map((p) => Math.hypot(p.x - gate[0], p.z - gate[1])))).toBeLessThan(
      0.3,
    )

    const touched = new Set<string>()
    for (const point of route) {
      for (const [x, , z] of outline(point)) {
        for (const [name, [x0, z0, x1, z1]] of Object.entries(COURT_OBSTACLES))
          if (x > x0 && x < x1 && z > z0 && z < z1) touched.add(name)
        const fromIsland = Math.hypot(x + 19.5, z + 21.5)
        if (fromIsland < 2.6) touched.add('island')
        if (x < -19.5 && fromIsland > 6.79) touched.add('turnaround wall')
      }
    }
    expect([...touched]).toEqual([])
    expect(Math.min(...route.map((p) => p.x))).toBeLessThan(-23)
    // Nothing on the route asks for more lock than the car has.
    const bend = Math.max(...route.map((p) => Math.abs(p.curvature)))
    expect(Math.atan(WHEELBASE * bend)).toBeLessThanOrEqual(MAX_STEER)
    // A curvature jump would twitch the wheel and the camera.
    const jumps = route.slice(1).map((p, i) => Math.abs(p.curvature - route[i]!.curvature))
    expect(Math.max(...jumps)).toBeLessThan(0.06)
  })

  test('driven by itself, a car stops at nothing on it', () => {
    const scene = new Scene()
    for (const [x0, z0, x1, z1] of Object.values(COURT_OBSTACLES)) {
      const box = new Mesh(new BoxGeometry(x1 - x0, 3, z1 - z0), new MeshBasicMaterial())
      scene.add(
        box
          .translateX((x0 + x1) / 2)
          .translateY(37.5)
          .translateZ((z0 + z1) / 2),
      )
    }
    scene.updateMatrixWorld(true)
    const route = buildArrivalWaypoints(court)
    const itself = createSelfDriving(
      route,
      createProbe(scene, null, [], () => undefined),
    )
    const { x, z, yaw } = route[0]!
    let state = createDrivingState({ position: [x, 36, z], yaw }, 'auto-arriving')
    let slowest = MAX_SPEED
    for (let i = 0; i < 3600 && state.phase === 'auto-arriving'; i++) {
      state = itself.step(state, 1 / 60, {})
      if (state.arrivalDistance > 5 && state.arrivalDistance < route.at(-1)!.distance - 3)
        slowest = Math.min(slowest, state.speed)
    }
    expect(state).toMatchObject({ phase: 'driving', gear: 'P' })
    expect(state.position[0]).toBeCloseTo(1.4, 2)
    expect(slowest).toBeGreaterThan(1.5)
  })

  const cases: [string, CarPose][] = [
    ['round the court', court],
    ['straight in', direct],
    ['a car without an arrival spawn', { position: [40, 3, 12], yaw: 0.7 }],
  ]
  test.each(cases)('%s: glides to a stop exactly on the parked pose', (_, car) => {
    const route = buildArrivalWaypoints(car)
    let state: DrivingState = {
      ...createDrivingState({
        position: [route[0]!.x, car.position[1], route[0]!.z],
        yaw: route[0]!.yaw,
      }),
      phase: 'auto-arriving',
    }
    let seconds = 0
    let hardest = 0
    let jump = 0
    let last = state
    while (state.phase === 'auto-arriving' && seconds < 60) {
      last = state
      state = stepAutoArrival(state, route, 1 / 60)
      seconds += 1 / 60
      hardest = Math.max(hardest, Math.abs(state.speed - last.speed) * 60)
      jump = Math.max(jump, Math.abs(state.yaw - last.yaw))
    }
    expect(state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
    expect(seconds).toBeGreaterThan(4)
    expect(seconds).toBeLessThan(32)
    expect(state.position[0]).toBeCloseTo(car.position[0], 2)
    expect(state.position[2]).toBeCloseTo(car.position[2], 2)
    expect(wrapAngle(state.yaw - car.yaw)).toBeCloseTo(0, 2)
    expect(last.speed).toBeLessThan(0.1)
    expect(hardest).toBeLessThan(4.1)
    expect(jump).toBeLessThan(0.05)
  })

  test('joins the route from a car already on it, and restarts for one that is not', () => {
    const route = buildArrivalWaypoints(court)
    const middle = sampleArrival(route, 60)
    const from: CarPose = { position: [middle.x, 36, middle.z + 1.5], yaw: middle.yaw + 0.2 }
    const joined = buildArrivalWaypoints(court, from)
    expect(joined[0]!.x).toBeCloseTo(from.position[0], 6)
    expect(joined[0]!.z).toBeCloseTo(from.position[2], 6)
    expect(wrapAngle(joined[0]!.yaw - from.yaw)).toBeCloseTo(0, 6)
    expect(joined.at(-1)!.x).toBeCloseTo(1.4, 6)
    expect(joined.at(-1)!.distance).toBeLessThan(route.at(-1)!.distance - 50)
    expect(buildArrivalWaypoints(court, { position: [0, 36, 40], yaw: 0 })).toEqual(route)
  })
})

/** Along the centreline of a causeway that swings 35 m over its 182, then round a ring road. */
const causeway = (z: number): Point => [17.5 * (1 - Math.cos((Math.PI * (z - 85)) / 182)), z]
const RING = pairs([
  0, 78, 0.77, 68.81, 3.26, 63.73, 9.85, 57.57, 12.86, 53.84, 14.46, 49.01, 13.63, 43.04, 10.12,
  36.95, 5.74, 33.9,
])

describe('arrival over a causeway', () => {
  const [start, ...along] = Array.from({ length: 18 }, (_, i) => causeway(258 - 10 * i))
  const portal: CarPose = { position: [0, 0.02, 33], yaw: Math.PI / 2 }
  const middle = (z: number) => causeway(z)[0]
  const route = buildArrivalWaypoints(arrivingAt(portal, start!, [...along, ...RING]))

  test('keeps the whole car on the causeway, the neck and the ring road up to the portal', () => {
    expect(route[0]!.x).toBeCloseTo(34.789, 2)
    expect(route[0]!.z).toBe(258)
    expect(route.at(-1)).toMatchObject({ x: expect.closeTo(0, 9), z: 33, speed: 0 })
    for (const p of route.filter((p) => p.z > 88))
      expect(Math.abs(p.x - middle(p.z))).toBeLessThan(0.06)

    const touched = new Set<string>()
    for (const point of route) {
      for (const [x, , z] of outline(point)) {
        const lean = Math.atan(0.30208 * Math.sin((Math.PI * (z - 85)) / 182))
        const fromFountain = Math.hypot(x, z - 48)
        if (z > 85 && Math.abs(x - middle(z)) * Math.cos(lean) > 3.43) touched.add('bridge kerb')
        if (z > 65.66 && z <= 85 && Math.abs(x) > 3.5) touched.add('promenade')
        if (fromFountain < 11) touched.add('roundabout garden')
        if (z < 65 && fromFountain > 18) touched.add('court paving')
        if (z < 30.95) touched.add('portal and lobby glass')
      }
    }
    expect([...touched]).toEqual([])
    const bend = Math.max(...route.map((p) => Math.abs(p.curvature)))
    expect(Math.atan(WHEELBASE * bend)).toBeLessThan(MAX_STEER / 2)
  })

  test('crosses at speed, slows for the ring, and is there within the minute', () => {
    const fastest = Math.max(...route.filter((p) => p.z > 100).map((p) => p.speed))
    const ring = Math.max(...route.filter((p) => p.z < 55).map((p) => p.speed))
    expect(fastest).toBeGreaterThan(12)
    expect(ring).toBeLessThan(7)
    const { x, z, yaw } = route[0]!
    let state = createDrivingState({ position: [x, 0, z], yaw }, 'auto-arriving')
    let seconds = 0
    while (state.phase === 'auto-arriving' && seconds < 60) {
      state = stepAutoArrival(state, route, 1 / 60)
      seconds += 1 / 60
    }
    expect(state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
    expect(seconds).toBeLessThan(45)
    expect(state.position[2]).toBeCloseTo(33, 2)
  })
})

describe('a scene that draws no route', () => {
  // The last two are where showcase scenes once had routes of their own, given to any car there.
  const places: [string, CarPose][] = [
    ['anywhere', { position: [40, 3, 12], yaw: 0.7 }],
    ['in the front yard', { position: [0, 0, 34], yaw: Math.PI / 2 }],
    ['at (0, 48)', { position: [0, 0, 48], yaw: 0 }],
    ['at (1.4, -20.2)', { position: [1.4, 36, -20.2], yaw: -Math.PI / 2 }],
  ]
  test.each(places)('a car %s pulls in from right behind itself', (_, car) => {
    const route = buildArrivalWaypoints(car)
    const [x, , z] = car.position
    expect(route[0]!.x).toBeCloseTo(carPoint(car, 3.2, -26, 0)[0]!, 9)
    expect(route[0]!.z).toBeCloseTo(carPoint(car, 3.2, -26, 0)[2]!, 9)
    for (const p of route) expect(Math.hypot(p.x - x, p.z - z)).toBeLessThan(26.5)
    expect(route.at(-1)!.distance).toBeLessThan(28)
    expect(route.at(-1)).toMatchObject({ x, z, speed: 0 })
    // Always ahead of it, never through it: nothing of the route lies beyond the parked nose.
    const [fx, fz] = forwardOf(car.yaw)
    for (const p of route) expect((p.x - x) * fx + (p.z - z) * fz).toBeLessThan(0.01)
  })

  test.each(places)(
    'a spawn without waypoints leads a car %s from there to its place',
    (_, car) => {
      const position = carPoint(car, 20, -60, 0)
      const yaw = yawToward(position, car.position)
      const route = buildArrivalWaypoints({ ...car, arrival: { position, yaw, waypoints: [] } })
      expect(route[0]).toMatchObject({ x: position[0], z: position[2], yaw })
      expect(route.at(-1)).toMatchObject({ x: car.position[0], z: car.position[2] })
      expect(route.at(-1)!.distance).toBeLessThan(1.1 * Math.hypot(20, 60))
    },
  )
})
