import { afterEach, beforeEach, expect, test } from 'bun:test'
import { emitter, ItemNode, LevelNode, SiteNode, sceneRegistry, useScene } from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import {
  BoxGeometry,
  Euler,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Vector3,
} from 'three'
import useViewer, { type WalkthroughSpawnPose } from '../../../store/use-viewer'
import { LiveWalkthroughController, listenToWalkthroughPage } from '../live-walkthrough-controller'
import { createDriversHead } from './drivers-head'
import { STANDING_EYE_HEIGHT, useDrivingHudStore } from './driving-physics'
import {
  CROUCH_REST,
  carryEyes,
  createFooting,
  createGait,
  isNearCar,
  releaseEyes,
  STAND_REST,
  walkNear,
} from './walk-embodiment'
import { carryKeys } from './walk-keys'

const dt = 1 / 60
const sample = (x: number, y: number, extra = {}) => ({
  position: { x, y: y + STAND_REST, z: 0 },
  rest: STAND_REST,
  grounded: true,
  carried: false,
  dt,
  ...extra,
})

test('the gait counts metres walked and climbs a stair like a ramp', () => {
  const gait = createGait()
  gait.step(sample(0, 0))
  const heights: number[] = []
  for (let i = 1; i <= 60; i++) {
    const { groundY } = gait.step(sample(i * 0.03, Math.floor(i / 10) * 0.17))
    heights.push(groundY)
  }
  const last = gait.step(sample(1.83, 1.02))
  expect(last.stridePhase).toBeCloseTo(1.83, 5)
  expect(last.speed).toBeCloseTo(1.8, 3)
  const steps = heights.map((y, i) => y - (heights[i - 1] ?? 0))
  expect(Math.max(...steps)).toBeLessThan(0.17 / 3)
  expect(Math.min(...steps)).toBeGreaterThanOrEqual(0)
})

test('the floor stays put in a jump, follows a fall and a lift, and a teleport is no stride', () => {
  const gait = createGait()
  gait.step(sample(0, 1))
  expect(gait.step(sample(0, 1.4, { grounded: false })).groundY).toBeCloseTo(1)
  expect(gait.step(sample(0, 0.7, { grounded: false })).groundY).toBeCloseTo(0.7)
  expect(gait.step(sample(0, 1.1, { carried: true })).groundY).toBeCloseTo(1.1)
  const { stridePhase, speed, groundY } = gait.step(sample(12, 4))
  expect([stridePhase, speed]).toEqual([0, 0])
  expect(groundY).toBeCloseTo(4)
})

test('the floor holds still while a crouch changes the capsule, at the height its spring gives', () => {
  // The capsule floats 0.5 m over the floor, less what its weight takes: 9.81 / 1200.
  expect(STAND_REST).toBeCloseTo(0.4 + 0.25 + 0.5 - 0.008175, 6)
  const gait = createGait()
  gait.step(sample(0, 1))
  for (const [from, to] of [
    [STAND_REST, CROUCH_REST],
    [CROUCH_REST, STAND_REST],
  ] as const)
    for (let i = 0; i < 60; i++) {
      const y = 1 + to + (from - to) * Math.exp(-i / 6)
      const { groundY } = gait.step({ ...sample(0, 0), position: { x: 0, y, z: 0 }, rest: to })
      expect(Math.abs(groundY - 1)).toBeLessThan(0.01)
    }
})

test('a jump onto something higher lands on it', () => {
  const gait = createGait()
  gait.step(sample(0, 0))
  for (let i = 0; i < 30; i++) gait.step(sample(0, 0.02 * i, { grounded: false }))
  expect(gait.step(sample(0, 0.5)).groundY).toBeCloseTo(0.5)
})

test('the eyes ride a stair smoothly, bob with the steps, and rest when they stop', () => {
  const gait = createGait()
  const run = (count: number, metres: number, stair = false, rest = STAND_REST) => {
    let x = 0
    return Array.from({ length: count }, () => {
      x += metres
      const y = stair ? Math.floor(x / 0.28) * 0.17 : 0
      const { eye, bob, sway } = gait.step({
        ...sample(x, y),
        position: { x, y: y + rest, z: 0 },
        rest,
      })
      return { height: y + eye, bob, sway }
    })
  }
  const span = (bobs: { bob: number }[]) =>
    Math.max(...bobs.map((s) => s.bob)) - Math.min(...bobs.map((s) => s.bob))
  run(1, 0)
  const walked = run(120, 2 / 60).slice(60)
  expect(span(walked)).toBeGreaterThan(0.008)
  expect(span(walked)).toBeLessThan(0.03)
  // Two dips in a cycle of two steps.
  const dips = walked.filter(
    (s, i) => i && walked[i + 1] && s.bob < walked[i - 1]!.bob && s.bob <= walked[i + 1]!.bob,
  )
  expect(dips.length).toBeGreaterThanOrEqual(2)
  expect(dips.length).toBeLessThanOrEqual(4)
  const stopped = run(120, 0)
  expect([stopped.at(-1)!.bob, stopped.at(-1)!.sway].map(Math.abs)).toEqual([0, 0])
  gait.step(sample(0, 0))
  const heights = run(100, 0.03, true).map((s) => s.height)
  const jumps = heights.slice(1).map((y, i) => y - heights[i]!)
  expect(Math.max(...jumps)).toBeLessThan(0.17 / 4)
  expect(Math.min(...jumps)).toBeGreaterThan(-1e-6)
})

test('the knees give a little to a landing, and the head leans with the steps', () => {
  const gait = createGait()
  gait.step(sample(0, 1))
  let y = 1
  for (let speed = 0; y > 0; speed += 9.81 * dt) {
    y = Math.max(0, y - speed * dt)
    expect(gait.step(sample(0, y, { grounded: false })).bob).toBe(0)
  }
  const dips = Array.from({ length: 90 }, () => gait.step(sample(0, 0)).bob)
  expect(Math.min(...dips)).toBeLessThan(-0.004)
  expect(Math.min(...dips)).toBeGreaterThan(-0.04)
  expect(Math.max(...dips)).toBeLessThan(0.001)
  expect(dips.at(-1)).toBe(0)
  // Over the foot that carries: to its side, and never more than half a degree.
  const leans = Array.from({ length: 120 }, (_, i) => ({ ...gait.step(sample(i / 30, 0)) })).slice(
    30,
  )
  for (const { sway, roll, nod } of leans) {
    expect(sway * roll).toBeLessThanOrEqual(0)
    expect(Math.abs(roll) + Math.abs(nod)).toBeLessThan(0.0087)
  }
  expect(Math.max(...leans.map((s) => s.roll))).toBeGreaterThan(0.002)
})

test("the driver's head gives to the car, gently, and comes back to rest", () => {
  const driver = createDriversHead()
  let yaw = 0
  const ride = (speed: number, load: number, turn = 0) => {
    for (let i = 0; i < 120; i++) {
      yaw += turn * dt
      driver.step({ speed, yaw }, load, dt)
    }
    const { offset, pitch, roll } = driver.head
    return { x: offset.x, y: offset.y, z: offset.z, pitch, roll }
  }
  const rest = { x: 0, y: 0, z: 0, pitch: 0, roll: 0 }
  const still = () => Object.values(ride(0, 0)).map(Math.abs)
  expect(still()).toEqual(Object.values(rest))
  expect(ride(10, 1).z).toBeCloseTo(0.026, 3)
  expect(ride(10, -1).z).toBeCloseTo(-0.026, 3)
  // Outward in a bend to the left, by a couple of centimetres and less than a degree.
  const bend = ride(15, 0, 0.6)
  expect(bend.x).toBeGreaterThan(0.015)
  expect(bend.x).toBeLessThan(0.025)
  expect(bend.roll).toBeLessThan(-0.005)
  expect(bend.roll).toBeGreaterThan(-0.0175)
  expect(Math.abs(ride(30, 0).y)).toBeLessThan(0.002)
  expect(still()).toEqual(Object.values(rest))
  // A car put elsewhere has not turned.
  driver.step({ speed: 20, yaw: yaw + 2 }, 0, dt)
  expect(driver.head.roll).toBeCloseTo(0, 9)
})

test('looking down brings the near plane in front of the knees', () => {
  const camera = new PerspectiveCamera()
  const still = { groundY: 0, stridePhase: 0, speed: 0, eye: 0, bob: 0, sway: 0, nod: 0, roll: 0 }
  carryEyes(camera, still, { yaw: 0, pitch: -0.2 })
  expect(camera.near).toBeCloseTo(0.1)
  carryEyes(camera, still, { yaw: 0, pitch: -1.2 })
  expect(camera.near).toBeLessThanOrEqual(0.06)
  expect(camera.position.length()).toBe(0)
  expect(walkNear(-0.5)).toBeGreaterThan(walkNear(-0.8))
  // The steps turn the head on the level only.
  const step = { ...still, nod: 0.002, roll: 0.004 }
  const turned = (pitch: number) => {
    camera.quaternion.setFromEuler(new Euler(pitch, 0, 0, 'YXZ'))
    const aimed = camera.quaternion.clone()
    carryEyes(camera, step, { yaw: 0, pitch })
    return camera.quaternion.angleTo(aimed)
  }
  expect(turned(0)).toBeCloseTo(Math.hypot(0.002, 0.004), 4)
  expect(turned(-1.4)).toBe(0)
  // The orbit gets its own near plane back.
  const orbit = new PerspectiveCamera(50, 1, 0.3)
  carryEyes(orbit, still, { yaw: 0, pitch: -1.2 })
  releaseEyes(orbit)
  expect(orbit.near).toBe(0.3)
})

test('beside a stair each foot has its tread and the slab around it, and never its rail', () => {
  const box = (y: number, z: number, w = 1, h = 0.17, d = 0.3) => {
    const mesh = new Mesh(new BoxGeometry(w, h, d), new MeshBasicMaterial())
    mesh.position.set(0, y - h / 2, z)
    return mesh
  }
  const rail = new Group().add(box(0.5, -0.3, 0.05))
  rail.name = 'stair-railing'
  const hidden = new Group().add(box(0.44, 0))
  hidden.visible = false
  const stair = new Group().add(box(0.17, -0.3), box(0.34, -0.6), rail, hidden)
  const slab = new Group().add(box(0, 0, 8, 0.1, 8))
  const floorAt = createFooting()
  const here = new Vector3(0, 1.6, 0)
  expect(floorAt(here, 0, 1)).toBeUndefined()
  for (const [type, id, object] of [
    ['stair', 'stair_a', stair],
    ['slab', 'slab_a', slab],
  ] as const) {
    object.updateMatrixWorld(true)
    sceneRegistry.nodes.set(id, object)
    sceneRegistry.byType[type]!.add(id)
  }
  const at = floorAt(here, 0, 1)!
  expect(at(0, 0)).toBeCloseTo(0)
  expect(at(0, -0.3)).toBeCloseTo(0.17)
  expect(at(0.3, -0.6)).toBeCloseTo(0.34)
  expect(at(20, 0)).toBeNull()
  expect(floorAt(here.setX(40), 0, 1)).toBeUndefined()
})

test('the car is near within its reach, on its own floor only', () => {
  const car = { position: [10, 0, 0] as const }
  expect(isNearCar(car, { x: 7, z: 0 }, 0.1)).toBe(true)
  expect(isNearCar(car, { x: 6.5, z: 0 }, 0.1)).toBe(false)
  expect(isNearCar(car, { x: 9, z: 0 }, 3)).toBe(false)
})

// The real controller, with deterministic frames and without a browser.
const KEYS = ['document', 'window', 'HTMLElement', 'requestAnimationFrame', 'cancelAnimationFrame']
const originals = KEYS.map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
)
let documentEvents: EventTarget
let stopPage = () => {}
let renderer: Awaited<ReturnType<typeof create>> | undefined

beforeEach(() => {
  documentEvents = Object.assign(new EventTarget(), {
    activeElement: null,
    body: { style: {} },
    querySelector: () => null,
    pointerLockElement: null,
    exitPointerLock: () => {},
  })
  const frames = { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} }
  Object.assign(globalThis, {
    document: documentEvents,
    window: Object.assign(new EventTarget(), {
      ...frames,
      location: { search: '?merge=0&occlusion=0' },
    }),
    HTMLElement: class extends EventTarget {},
    ...frames,
  })
  useViewer.getState().setWalkthroughMode(false)
  useViewer.getState().setWalkthroughInputMode('desktop')
})

afterEach(async () => {
  await renderer?.unmount()
  renderer = undefined
  stopPage()
  stopPage = () => {}
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() })
  useViewer.getState().setWalkthroughMode(false)
  useDrivingHudStore.setState(useDrivingHudStore.getInitialState(), true)
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

const lot = SiteNode.parse({ id: 'site_lot' })
const level = LevelNode.parse({ id: 'level_ground', level: 0, parentId: lot.id })
const asset = {
  id: 'roadster',
  name: 'Tesla Roadster',
  category: 'vehicles',
  src: 'asset://roadster',
  thumbnail: '',
  dimensions: [2, 1.18, 4.42],
}
const car = ItemNode.parse({
  id: 'item_roadster',
  parentId: level.id,
  position: [2, 0, 0],
  asset,
} as never)

function park() {
  useScene.setState({
    nodes: { [lot.id]: lot, [level.id]: level, [car.id]: car },
    rootNodeIds: [lot.id],
  })
  const body = new Mesh(new BoxGeometry(2, 1.18, 4.42), new MeshBasicMaterial())
  body.position.y = 0.59
  const item = new Group().add(body)
  item.position.set(...car.position)
  for (const [node, object] of [
    [lot, new Group()],
    [level, new Group()],
    [car, item],
  ] as const) {
    sceneRegistry.nodes.set(node.id, object)
    sceneRegistry.byType[node.type]!.add(node.id)
  }
}

async function walk({ position, yaw, pitch }: WalkthroughSpawnPose = AT_THE_GATE) {
  const camera = new PerspectiveCamera(47)
  camera.position.set(...position)
  camera.rotation.set(pitch, yaw, 0, 'YXZ')
  renderer = await create(<LiveWalkthroughController />, {
    camera,
    beforeReturn: (element) => {
      const events = new EventTarget()
      Object.assign(element as object, {
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        contains: () => false,
        hasAttribute: () => true,
        focus: () => {},
        requestPointerLock: () => {},
      })
    },
  })
  return camera
}

const AT_THE_GATE: WalkthroughSpawnPose = { position: [0, 1.65, 0], yaw: 0, pitch: 0 }
const frames = (count: number) =>
  act(async () => {
    for (let i = 0; i < count; i++) {
      renderer!.scene.instance.updateMatrixWorld(true)
      await renderer!.advanceFrames(1, dt)
    }
  })

test('the driver who gets out walks on from the very same eyes', async () => {
  park()
  const pose: WalkthroughSpawnPose = {
    position: [5, STANDING_EYE_HEIGHT, 3],
    yaw: 0.9,
    pitch: -0.2,
  }
  useViewer.getState().setWalkthroughSpawnPose(pose)
  useViewer.getState().enterWalkthrough('walk')
  // The drive leaves the camera where its driver stands.
  const camera = await walk(pose)
  const look = new Euler()
  let previous = camera.position.clone()
  for (let i = 0; i < 40; i++) {
    await frames(1)
    expect(camera.position.distanceTo(previous)).toBeLessThan(0.002)
    look.setFromQuaternion(camera.quaternion, 'YXZ')
    expect(look.y).toBeCloseTo(pose.yaw, 3)
    expect(look.x).toBeCloseTo(pose.pitch, 3)
    previous = camera.position.clone()
  }
  expect(camera.near).toBeLessThanOrEqual(0.1)
  expect(useViewer.getState().walkthroughSpawnPose).toBeNull()
  const body = renderer!.scene.instance.getObjectByName('first-person-body')!
  expect(body.visible).toBe(true)
  // The thumbnail that is saved meanwhile is of the house.
  emitter.emit('thumbnail:before-capture', undefined)
  expect(body.visible).toBe(false)
  emitter.emit('thumbnail:after-capture', undefined)
  expect(body.visible).toBe(true)
})

test('beside the car, E gets in; a host that takes pictures has neither body nor car', async () => {
  park()
  useViewer.getState().enterWalkthrough('walk')
  await walk()
  await frames(12)
  expect(useDrivingHudStore.getState().parkedCar?.nodeId).toBe(car.id)
  expect(useDrivingHudStore.getState().nearCar).toBe(true)
  await renderer!.update(<LiveWalkthroughController embodied={false} />)
  expect(useDrivingHudStore.getState().nearCar).toBe(false)
  expect(renderer!.scene.instance.getObjectByName('first-person-body')).toBeUndefined()
  await renderer!.update(<LiveWalkthroughController />)
  await frames(12)
  const press = Object.assign(new Event('keydown', { cancelable: true }), { code: 'KeyE' })
  // Only the key: the drive itself needs a browser.
  const before = useViewer.getState().enterWalkthrough
  let entered = ''
  useViewer.setState({
    enterWalkthrough: (movement) => {
      entered = movement
    },
  })
  documentEvents.dispatchEvent(press)
  useViewer.setState({ enterWalkthrough: before })
  expect(entered).toBe('drive')
})

test('a key that is held while getting out walks on, until it comes up', async () => {
  park()
  useViewer.getState().setWalkthroughSpawnPose({ ...AT_THE_GATE, position: [-5, 1.592, 20] })
  useViewer.getState().enterWalkthrough('walk')
  // The controller holds the drive too, and listens from one to the other.
  stopPage = listenToWalkthroughPage()
  carryKeys(['KeyW', 'KeyD', 'Space'])
  const up = (code: string) =>
    documentEvents.dispatchEvent(Object.assign(new Event('keyup'), { code }))
  // Up again before there is a walk to hear it.
  up('KeyD')
  await walk()
  const body = () => renderer!.scene.instance.getObjectByName('BVHEcctrl-Model')!.parent!.position
  await frames(4)
  const start = body().clone()
  await frames(60)
  expect(start.z - body().z).toBeGreaterThan(1.2)
  expect(Math.abs(body().x - start.x)).toBeLessThan(0.05)
  expect(Math.abs(body().y - start.y)).toBeLessThan(0.05)
  up('KeyW')
  await frames(30)
  const stopped = body().z
  await frames(30)
  expect(Math.abs(body().z - stopped)).toBeLessThan(0.02)
})
