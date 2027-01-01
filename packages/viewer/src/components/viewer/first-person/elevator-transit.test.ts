import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  BuildingNode,
  ElevatorNode,
  LevelNode,
  stepElevatorRuntimes,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { Group, Vector3 } from 'three'
import {
  CAB_FLOOR,
  type CabRider,
  cabRideTimes,
  carryCabRider,
  createCabRide,
} from './elevator-transit'

const lift = ElevatorNode.parse({ id: 'elevator_ride', parentId: 'building_ride' })
const building = BuildingNode.parse({
  id: 'building_ride',
  children: ['level_departure', 'level_destination'],
})
const levels = [
  LevelNode.parse({ id: 'level_departure', parentId: building.id, level: 0, height: 200 }),
  LevelNode.parse({ id: 'level_destination', parentId: building.id, level: 1 }),
]
const departure = { id: 'level_departure', baseY: 0, label: 'Floor 00' } as const
const destination = { id: 'level_destination', baseY: 200, label: 'Floor 50' } as const
const runtime = () => useInteractive.getState().elevators[lift.id]!
const FRAME = 1 / 60

beforeEach(() => {
  const nodes = [building, ...levels, lift]
  useScene.setState({ nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) })
  useInteractive.getState().initElevator(lift.id, departure.id, 0)
  useInteractive.getState().setElevatorState(lift.id, { phase: 'open', doorOpen: 1 })
})
afterEach(() => {
  useInteractive.getState().removeElevator(lift.id)
  useScene.setState({ nodes: {} })
})

test('a ride lasts two to four seconds, from one storey to the top of a tower', () => {
  const total = (distance: number, doorMs: number) => {
    const { door, travel } = cabRideTimes(distance, doorMs)
    return 2 * door + travel
  }
  for (const doorMs of [200, 700, 3000])
    for (const distance of [-3, 3, 30, 200, 600]) {
      expect(total(distance, doorMs)).toBeGreaterThan(1.85)
      expect(total(distance, doorMs)).toBeLessThan(4)
    }
  expect(total(200, 700)).toBeGreaterThan(total(3, 700))
  const set = cabRideTimes(200, 700, 1000)
  expect(2 * set.door + set.travel).toBeCloseTo(1)
})

test('doors shut before the cab moves, stay shut until the floor is ready, and then stay open', () => {
  const ride = createCabRide(lift, departure, destination)
  let [now, carY, speed, waits] = [0, 0, 0, 0]
  const frame = (ready: boolean) => {
    // The elevator's own runtime steps first in every frame, as it does in the app.
    now += FRAME * 1000
    stepElevatorRuntimes(now, FRAME)
    return ride.step(FRAME, ready)
  }
  let state = frame(false)
  while (state === 'riding') {
    if (runtime().carY > 0) expect(runtime().doorOpen).toBe(0)
    expect(runtime().carY).toBeGreaterThanOrEqual(carY)
    // It eases in and out: no frame changes its speed by more than a hundredth of the way.
    expect(Math.abs(runtime().carY - carY - speed)).toBeLessThan(2)
    ;[speed, carY] = [runtime().carY - carY, runtime().carY]
    state = frame(false)
  }
  expect(now).toBeLessThan(3500)
  for (; waits < 120; waits++) {
    expect(frame(false)).toBe('waiting')
    expect(runtime()).toMatchObject({ carY: 200, doorOpen: 0, transitPrivacy: 1 })
    expect(ride.arrived).toBe(false)
  }
  expect(frame(true)).toBe('arrived')
  expect(runtime()).toMatchObject({ doorOpen: 0, currentLevelId: destination.id })
  let doorOpen = 0
  while (frame(true) !== 'open') {
    expect(runtime().doorOpen).toBeGreaterThan(doorOpen)
    doorOpen = runtime().doorOpen
  }
  expect(runtime()).toMatchObject({
    phase: 'open',
    doorOpen: 1,
    transitPrivacy: 0,
    transitTargetLabel: null,
    queue: [],
  })
  for (let i = 1; i <= 600; i++) stepElevatorRuntimes(now + i * 1000 * FRAME, FRAME)
  expect(runtime()).toMatchObject({ phase: 'open', doorOpen: 1, carY: 200 })
})

test('a ride that stops early opens where it left, and one that has arrived stays', () => {
  const left = createCabRide(lift, departure, destination)
  left.step(0.7, false)
  left.step(0.5, false)
  expect(runtime().carY).toBeGreaterThan(1)
  left.stop()
  expect(runtime()).toMatchObject({ currentLevelId: departure.id, carY: 0, phase: 'opening' })
  const there = createCabRide(lift, departure, destination)
  for (let i = 0; i < 400 && there.step(FRAME, true) !== 'arrived'; i++);
  there.stop()
  expect(runtime()).toMatchObject({ currentLevelId: destination.id, carY: 200, phase: 'opening' })
})

test('a walker goes up with the cab at their own pace, and its walls hold them at any speed', () => {
  const place = new Group()
  place.rotation.y = 0.7
  place.position.set(40, 5, -12)
  const root = new Group()
  place.add(root)
  place.updateMatrixWorld(true)
  const body = new Group()
  // Half through the doorway when the doors close.
  body.position.copy(root.localToWorld(new Vector3(0.2, 1.2, -0.8)))
  body.rotation.y = 1
  const rider: CabRider = { elevatorId: lift.id, at: null, pace: new Vector3() }
  const local = () => root.worldToLocal(body.position.clone())
  const ride = (carY: number, input = {}, yaw = 0.7) =>
    carryCabRider(rider, lift, root, carY, body, { input, yaw, rest: 1.1, delta: FRAME })
  let last = local()
  for (let i = 0; i < 90; i++) {
    ride(i * 3)
    const at = local()
    expect(at.y - i * 3).toBeCloseTo(CAB_FLOOR + 1.1, 1)
    expect(Math.hypot(at.x - last.x, at.z - last.z)).toBeLessThan(0.08)
    last = at
  }
  expect(last.x).toBeCloseTo(0.2)
  expect(last.z).toBeGreaterThan(-0.6)
  // Forward is where they look: with the cab's own heading, that is towards its doors.
  for (const [key, axis, sign] of [
    ['forward', 'z', -1],
    ['backward', 'z', 1],
    ['leftward', 'x', -1],
    ['rightward', 'x', 1],
  ] as const) {
    const from = local()[axis]
    ride(0, { [key]: true })
    expect(Math.abs(local()[axis] - from)).toBeLessThan(0.02)
    for (let i = 0; i < 200; i++) ride(0, { [key]: true })
    expect(local()[axis] * sign).toBeGreaterThan(0.3)
    expect(local()[axis] * sign).toBeLessThan(0.92 - 0.25)
  }
  expect(body.rotation.y).toBe(1)
})
