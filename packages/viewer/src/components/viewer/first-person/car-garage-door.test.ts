import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import {
  BoxGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Raycaster,
  Scene,
  Vector3,
} from 'three'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { openingHitMaterial } from '../../../systems/wall/opening-pick-volume'
import {
  giveGaragesBack,
  isComingTo,
  OPENING_MS,
  OPENS_AT,
  openGaragesFor,
} from './car-garage-door'
import { createProbe } from './drive-probe'
import {
  type ArrivalWaypoint,
  buildArrivalWaypoints,
  type CarPose,
  carPoint,
  createDrivingState,
  type Point,
  parseArrivalWaypoints,
  stepAutoArrival,
  WHEELBASE,
} from './driving-physics'
import { createSelfDriving } from './self-driving'

/** The portal of a garage below its house: 4.4 x 2.75 m in the wall at x = 14, its sill 32.4 m up. */
const PORTAL = { width: 4.4, height: 2.75 }
const portal = new Matrix4().makeRotationY(Math.PI / 2).setPosition(14, 32.4 + 1.375, 2.2)
/** A car's nose is at +Z, half a turn from where its yaw looks. */
const carAt = (x: number, y: number, z: number, yaw: number) =>
  new Matrix4().makeRotationY(yaw + Math.PI).setPosition(x, y, z)
const WEST = Math.PI / 2

describe('a garage that a car comes to', () => {
  const comes = (car: Matrix4) => isComingTo(car, portal, PORTAL)

  test('is the one ahead of it, within reach', () => {
    expect(comes(carAt(14 + OPENS_AT - 0.1, 32.4, 2.2, WEST))).toBe(true)
    expect(comes(carAt(14 + OPENS_AT + 0.1, 32.4, 2.2, WEST))).toBe(false)
    // From inside, to leave; still turning into it; and in the doorway, whichever way it faces.
    expect(comes(carAt(8, 32.4, 2.2, -WEST))).toBe(true)
    expect(comes(carAt(26, 32.4, 3, WEST - 0.2))).toBe(true)
    expect(comes(carAt(13, 32.4, 2.2, WEST))).toBe(true)
    expect(comes(carAt(15, 32.4, 2.2, -WEST))).toBe(true)
  })

  test('is not one behind it, beside its way, or on another storey', () => {
    expect(comes(carAt(9.4, 32.4, 1.8, WEST))).toBe(false)
    expect(comes(carAt(24, 32.4, 2.2, -WEST))).toBe(false)
    expect(comes(carAt(20, 32.4, 2.2, 0))).toBe(false)
    expect(comes(carAt(24, 32.4, 9, WEST))).toBe(false)
    expect(comes(carAt(20, 36, 2.2, WEST))).toBe(false)
  })
})

describe('the door of a garage', () => {
  const id = 'door_garage' as AnyNodeId
  const car = new Group()
  function build(doorType: string, operationState = 0) {
    const node = DoorNode.parse({ id, doorType, operationState, ...PORTAL })
    const door = new Mesh(new BoxGeometry(4.4, 2.75, 0.2), new MeshBasicMaterial())
    door.applyMatrix4(portal)
    door.updateMatrixWorld(true)
    useScene.setState({ nodes: { [id]: node } as Record<AnyNodeId, AnyNode> })
    sceneRegistry.nodes.set(id, door)
    sceneRegistry.byType.door!.add(id)
    return door
  }
  const at = (x: number) => {
    car.position.set(x, 32.4, 2.2)
    car.rotation.y = WEST + Math.PI
    return openGaragesFor(car)
  }
  const animation = () => useInteractive.getState().doorAnimations[id]
  /** What the viewer's frame loop does at the end of an animation that is not kept. */
  function finish() {
    useInteractive.getState().setDoorOpenState(id, { operationState: animation()!.to })
    useInteractive.getState().cancelDoorAnimation(id)
  }
  afterEach(() => {
    giveGaragesBack()
    sceneRegistry.nodes.clear()
    sceneRegistry.byType.door!.clear()
    useScene.setState({ nodes: {} })
  })

  test.each(['garage-sectional', 'garage-rollup', 'garage-tiltup'])('%s opens once', (type) => {
    build(type)
    expect(at(40)).toBe(false)
    expect(animation()).toBeUndefined()
    expect(at(27)).toBe(true)
    const started = animation()!
    expect(started).toMatchObject({ from: 0, to: 1, durationMs: OPENING_MS, persist: false })
    expect(at(26)).toBe(false)
    expect(animation()).toBe(started)
    finish()
    expect(at(20)).toBe(false)
    expect(animation()).toBeUndefined()
  })

  test('is held open for the car in the doorway, and then is as the scene has it', () => {
    build('garage-sectional')
    at(27)
    finish()
    // Somebody closes it on the car.
    const closing = { field: 'operationState', from: 1, to: 0, startedAt: null } as const
    const { startDoorAnimation, setDoorOpenState } = useInteractive.getState()
    startDoorAnimation(id, { ...closing, durationMs: 520, persist: false })
    setDoorOpenState(id, { operationState: 0.6 })
    expect(at(14)).toBe(true)
    expect(animation()).toMatchObject({ from: 0.6, to: 1 })
    finish()
    giveGaragesBack()
    expect(useInteractive.getState().doors[id]).toBeUndefined()
    expect((useScene.getState().nodes[id] as DoorNode).operationState).toBe(0)
  })

  test('stays as it is when it is open already, or no garage', () => {
    build('garage-sectional', 1)
    expect(at(20)).toBe(false)
    build('hinged')
    expect(at(20)).toBe(false)
    expect(animation()).toBeUndefined()
  })

  test('its opening, that the pointer finds, does not stop the car, and its panels do', () => {
    const { width, height } = PORTAL
    const opening = new Mesh(new BoxGeometry(width, height, 0.4), openingHitMaterial)
    const panels = new Mesh(new BoxGeometry(width, height, 0.1), new MeshBasicMaterial())
    for (const mesh of [opening, panels]) {
      mesh.applyMatrix4(portal)
      mesh.updateMatrixWorld(true)
    }
    const free = (...drawn: Mesh[]) => {
      const pick = (ray: Raycaster) => drawn.flatMap((mesh) => ray.intersectObject(mesh))
      const engine = { compiler: { pick } } as unknown as ViewerEngine
      const probe = createProbe(new Scene(), engine, [], () => undefined)
      return probe.cast(new Vector3(20, 33, 2.2), new Vector3(-1, 0, 0), 12, false)
    }
    expect(free(opening)).toBe(Number.POSITIVE_INFINITY)
    expect(free(opening, panels)).toBeCloseTo(5.95, 5)
  })
})

const pairs = (flat: number[]) =>
  flat.flatMap((x, i): Point[] => (i % 2 ? [] : [[x, flat[i + 1]!]]))
/**
 * From outside the gates, round a court and down a viaduct to the garage: what a car-arrival spawn
 * carries as `metadata.waypoints`.
 */
const WAYPOINTS: Point[] = [
  // The estate drive, west.
  ...pairs([84, -28.8, 71.35, -26.25, 56, -23.5, 45, -22.5, 32.5, -21.9, 20, -21.9]),
  // Round the island.
  ...pairs([9.11, -22.6, -7.03, -22.22, -12.18, -21.76, -16.79, -16.9, -21.13, -16.54]),
  ...pairs([-24.2, -19.31, -24.32, -23.41, -21.52, -26.32, -17.18, -26.31, -12.08, -22]),
  // Back east past the canopy.
  ...pairs([-6.7, -22.1, 10, -22.3, 22, -22, 31, -21.4, 37, -20.1]),
  // The viaduct and the undercroft.
  ...pairs([43.69, -19.09, 48.78, -18.14, 53.91, -16.44, 58.82, -13.41, 63.02, -8.33]),
  ...pairs([64.8, -2.12, 63.49, 4.57, 58.67, 10.71, 52.35, 13.38, 46.37, 12.46]),
  ...pairs([39.13, 7.95, 32.87, 4, 28.08, 2.53, 25.01, 2.24, 19.04, 2.2]),
  // The portal, then a step to the right into the bay.
  ...pairs([14, 2.21, 12.2, 2.03, 10.7, 1.83]),
]
const GARAGE: CarPose = {
  position: [9.4, 32.45, 1.8],
  yaw: WEST,
  arrival: { position: [96.85, 37.5, -31.35], yaw: 1.7667, waypoints: WAYPOINTS },
}

/** The control points that the viaduct's model is lofted along: world x, deck height, z. */
const DECK: [number, number, number][] = [
  [41.5, 35.86, -19.2],
  [47.5, 35.95, -18.2],
  [53.5, 35.8, -16.2],
  [59.2, 35.35, -12.6],
  [63.6, 34.7, -6.2],
  [64.2, 34.15, 1.2],
  [60.2, 33.42, 8.8],
  [51.5, 32.78, 13.8],
  [42.5, 32.55, 10.2],
  [34.5, 32.42, 4.4],
  [28.5, 32.4, 2.2],
  [24, 32.4, 2.2],
  [14, 32.4, 2.2],
]
/** From the middle of the deck to the inside of its guardrails, measured in the model. */
const RAIL = 2.22

/** The middle of the deck as the model's own script has it: centripetal in all three axes. */
const centreline = DECK.slice(1).flatMap((c, i) => {
  const b = DECK[i]!
  const past = (p: number[], q: number[]) => p.map((v, k) => 2 * v - q[k]!)
  const [a, d] = [DECK[i - 1] ?? past(b, c), DECK[i + 2] ?? past(c, b)]
  const knot = (p: number[], q: number[]) => Math.sqrt(Math.hypot(...p.map((v, k) => v - q[k]!)))
  const [u, v, w] = [knot(a, b), knot(b, c), knot(c, d)]
  return Array.from({ length: 200 }, (_, n) =>
    [0, 2].map((k) => {
      const [p, q, r, s, t] = [a[k]!, b[k]!, c[k]!, d[k]!, n / 200]
      const m = ((q - p) / u - (r - p) / (u + v) + (r - q) / v) * v
      const o = ((r - q) / v - (s - q) / (v + w) + (s - r) / w) * v
      return q + m * t + (3 * (r - q) - 2 * m - o) * t ** 2 + (2 * (q - r) + m + o) * t ** 3
    }),
  )
}) as [number, number][]
const offDeck = (x: number, z: number) =>
  Math.min(...centreline.map(([cx, cz]) => Math.hypot(cx - x, cz - z)))

/** What stands by the bay (x0, z0, x1, z1), between the sill and the roof of the car. */
const IN_THE_GARAGE = {
  roadsterOnLift: [8, -4.01, 11.48, -0.59],
  electricGt: [7.24, 5.04, 11.97, 7.77],
  engineOnCradle: [5.88, -2.74, 6.91, -1.66],
  column: [5.78, 2.78, 6.22, 3.22],
  hifi: [4.2, 1.92, 4.8, 2.38],
  portalNorth: [13.85, -5, 14.15, 0.05],
  portalSouth: [13.85, 4.35, 14.15, 5],
} satisfies Record<string, [number, number, number, number]>
const [HALF_WIDTH, HALF_LENGTH] = [1, 2.21]
const poseAt = ({ x, z, yaw }: ArrivalWaypoint): CarPose => ({ position: [x, 0, z], yaw })
/** Points down both flanks of the car, bumper to bumper. */
const flanks = (pose: CarPose) =>
  Array.from({ length: 42 }, (_, i) =>
    carPoint(pose, i % 2 ? HALF_WIDTH : -HALF_WIDTH, ((i >> 1) / 10 - 1) * HALF_LENGTH, 0),
  )

describe('the way into a garage below the house', () => {
  const route = buildArrivalWaypoints(GARAGE)
  // From the south edge of the estate drive, where the viaduct leaves it.
  const viaduct = route.slice(route.findIndex(({ x, z }) => x > 41.5 && z > -19.6))
  const sharpest = (points: ArrivalWaypoint[]) =>
    1 / Math.max(...points.map(({ curvature }) => Math.abs(curvature)))

  test('is read from the spawn as it is written there', () => {
    expect(parseArrivalWaypoints({ waypoints: WAYPOINTS })).toEqual(WAYPOINTS)
    expect(WAYPOINTS).toHaveLength(39)
  })

  test('keeps the whole car between the guardrails, with room to spare', () => {
    // Its parapets begin a tenth of the way down, and end at the wall of the portal, x = 14.
    const railed = viaduct.filter(({ x, z }) => x - HALF_LENGTH > 14.2 && (x > 49.5 || z > -10))
    expect(railed.length).toBeGreaterThan(200)
    const reach = railed.flatMap((p) => flanks(poseAt(p)).map(([x, , z]) => offDeck(x, z)))
    expect(Math.max(...reach)).toBeLessThan(RAIL - 0.7)
  })

  test('bends gently down the viaduct and into the bay, and is never past the lock', () => {
    expect(sharpest(viaduct)).toBeGreaterThan(9)
    // Around the island there is no room for more: its island and the walls of the court.
    expect(sharpest(route)).toBeGreaterThan(4.8)
    expect(Math.atan(WHEELBASE / sharpest(route))).toBeLessThan(0.55)
  })

  test('goes through the middle of the portal, straight', () => {
    const doorway = route.filter(({ x, z }) => Math.abs(x - 14) < 0.6 && z > 0)
    expect(doorway.length).toBeGreaterThan(1)
    for (const { z, yaw } of doorway) {
      expect(Math.abs(z - 2.2)).toBeLessThan(0.15)
      expect(Math.abs(Math.sin(yaw - WEST))).toBeLessThan(0.15)
    }
  })

  test('touches nothing in the garage, and leaves room for the door and for the driver', () => {
    const touched = new Set<string>()
    for (const point of route.filter(({ x, z }) => x < 20 && z > -5)) {
      for (const [x, , z] of flanks(poseAt(point)))
        for (const [name, [x0, z0, x1, z1]] of Object.entries(IN_THE_GARAGE))
          if (x > x0! && x < x1! && z > z0! && z < z1!) touched.add(name)
    }
    expect([...touched]).toEqual([])
    const [x, , z] = GARAGE.position
    // It faces west: its left is +Z.
    expect(IN_THE_GARAGE.electricGt[1]! - (z + HALF_WIDTH)).toBeGreaterThan(2.2)
    expect(z - HALF_WIDTH - IN_THE_GARAGE.roadsterOnLift[3]!).toBeGreaterThan(0.8)
    expect(x - HALF_LENGTH - IN_THE_GARAGE.column[2]!).toBeGreaterThan(0.8)
    expect(IN_THE_GARAGE.portalNorth[0]! - (x + HALF_LENGTH)).toBeGreaterThan(2)
  })

  test('finds the portal open, slows down for it and stops inside', () => {
    const { x, z, yaw } = route[0]!
    let state = createDrivingState({ position: [x, 32.4, z], yaw }, 'auto-arriving')
    let [seconds, opening, noseWhenOpen] = [0, Number.NaN, Number.NaN]
    const kmh = new Map<number, number>()
    while (state.phase === 'auto-arriving' && seconds < 60) {
      const before = state.position[0]
      state = stepAutoArrival(state, route, 1 / 60)
      seconds += 1 / 60
      const [cx, , cz] = state.position
      if (cz < 0) continue
      const comes = isComingTo(carAt(cx, 32.4, cz, state.yaw), portal, PORTAL)
      if (comes && Number.isNaN(opening)) opening = seconds
      if (Number.isNaN(noseWhenOpen) && seconds - opening > OPENING_MS / 1000)
        noseWhenOpen = cx - HALF_LENGTH
      for (const mark of [24.45, 14, 12])
        if (before > mark && cx <= mark) kmh.set(mark, state.speed * 3.6)
    }
    expect(state).toMatchObject({ phase: 'driving', gear: 'P', speed: 0 })
    expect(seconds).toBeLessThan(55)
    expect(state.position[0]).toBeCloseTo(9.4, 2)
    expect(state.position[2]).toBeCloseTo(1.8, 2)
    // All the way up while the nose is still a metre away.
    expect(noseWhenOpen).toBeGreaterThan(15)
    expect(kmh.get(24.45)).toBeGreaterThan(18)
    expect(kmh.get(24.45)).toBeLessThan(22)
    expect(kmh.get(14)).toBeLessThan(13)
    expect(kmh.get(12)).toBeLessThan(10)
  })

  test('is driven to its end by a car that stops for the door until it is all the way up', () => {
    const scene = new Scene()
    const solid = (x0: number, z0: number, x1: number, z1: number) => {
      const box = new Mesh(new BoxGeometry(x1 - x0, 3, z1 - z0), new MeshBasicMaterial())
      box.position.set((x0 + x1) / 2, 32.4 + 1.5, (z0 + z1) / 2)
      scene.add(box)
      return box
    }
    for (const [x0, z0, x1, z1] of Object.values(IN_THE_GARAGE)) solid(x0, z0, x1, z1)
    const door = solid(13.95, 0.05, 14.05, 4.35)
    scene.updateMatrixWorld(true)
    const itself = createSelfDriving(
      route,
      createProbe(scene, null, [], () => undefined),
    )
    const { x, z, yaw } = route[0]!
    let state = createDrivingState({ position: [x, 32.4, z], yaw }, 'auto-arriving')
    let opening = 0
    for (let i = 0; i < 3600 && state.phase === 'auto-arriving'; i++) {
      state = itself.step(state, 1 / 60, {})
      const [cx, , cz] = state.position
      if (cz < 0) continue
      if (opening || isComingTo(carAt(cx, 32.4, cz, state.yaw), portal, PORTAL))
        opening += 1000 / 60
      if (opening < OPENING_MS) expect(cx - HALF_LENGTH).toBeGreaterThan(14.05)
      else door.position.y = 40
      door.updateMatrixWorld(true)
    }
    expect(state).toMatchObject({ phase: 'driving', gear: 'P' })
    expect(state.position[0]).toBeCloseTo(9.4, 2)
    expect(state.position[2]).toBeCloseTo(1.8, 2)
  })
})
