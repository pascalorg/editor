import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Matrix4, PerspectiveCamera, Quaternion, Vector3 } from 'three'
import { createLease, Residency } from '../../../engine/residency'
import { resetViewMotion, updateViewMotion } from '../../../engine/view-motion'
import { flushAfterViewerFrame } from '../../../lib/frame-demand'
import * as Drive from './driving-physics'
import { createExitPrewarm, viewAhead } from './exit-prewarm'

const request = {
  viewMatrix: new Matrix4().toArray(),
  projectionMatrix: new PerspectiveCamera(70, 1.6, 0.1, 500).projectionMatrix.toArray(),
  viewport: [1280, 800],
  coordinateSystem: 2000,
  reversedDepth: false,
}

/** The engine's own residency, with one producer that notes the views it is asked for. */
function fixture() {
  const residency = new Residency({ epoch: 'scene', sequence: 1, generation: 1 })
  const views: number[][] = []
  residency.register({
    prepareMode: (_mode: string, pose: { viewMatrix: ArrayLike<number> }) => {
      views.push(Array.from(pose.viewMatrix))
      const lease = createLease(1)
      setTimeout(lease.resolve)
      return lease
    },
  } as never)
  const engine = { residency, viewRequest: request }
  const held = () => residency.stats.active
  return { prewarm: createExitPrewarm(engine as never), views, held, engine }
}

const settle = () => new Promise((done) => setTimeout(done))
const camera = new PerspectiveCamera()
/** A frame of the viewer, whose camera moved or not. */
function frame(moves = false) {
  if (moves) camera.position.x += 1
  updateViewMotion(camera)
  flushAfterViewerFrame()
}

const parked = () => Drive.createDrivingState({ position: [12, 3, -7], yaw: 0.8 })
const cruising = (speed: number) => Object.assign(parked(), { speed })

beforeEach(resetViewMotion)
afterEach(() => {
  for (let i = 0; i < 80; i++) flushAfterViewerFrame()
  resetViewMotion()
})

test('getting out prepares the exact view the driver ends up with', async () => {
  const { prewarm, views, held } = fixture()
  const car = parked()
  const exit: Drive.ExitCarOptions = { lookAt: [30, 4, 10], standGroundY: 3.2 }
  prewarm.prepareExitDestination(car, exit)
  await settle()

  const { eyePos, yaw, pitch } = Drive.sampleExitCarPose(1, car, exit)
  const last = new PerspectiveCamera()
  last.position.set(...eyePos)
  last.rotation.set(pitch, yaw, 0, 'YXZ')
  last.updateMatrixWorld()
  expect(views).toHaveLength(1)
  for (const [i, value] of last.matrixWorldInverse.elements.entries())
    expect(views[0]![i]).toBeCloseTo(value, 6)
  expect(held()).toBe(1)
  prewarm.release()
  expect(held()).toBe(0)
})

test('the walk has the view until it has drawn it at rest', async () => {
  const { prewarm, held } = fixture()
  prewarm.prepareExitDestination(parked(), {})
  await settle()
  prewarm.handOver()
  // The drive unmounts in the same tick, and must not take the view with it.
  prewarm.release()
  frame(true)
  for (let i = 0; i < 5; i++) frame(true)
  expect(held()).toBe(1)
  for (let i = 0; i < 5; i++) frame()
  expect(held()).toBe(0)
})

test('a walker who never stands still does not keep it', async () => {
  const { prewarm, held } = fixture()
  prewarm.prepareExitDestination(parked(), {})
  await settle()
  prewarm.handOver()
  for (let i = 0; i < 59; i++) frame(true)
  expect(held()).toBe(1)
  frame(true)
  expect(held()).toBe(0)
})

test('an exit that is cut short lets go at once, whether its view was ready or not', async () => {
  for (const wait of [settle, () => {}]) {
    const { prewarm, held } = fixture()
    prewarm.prepareExitDestination(parked(), {})
    await wait()
    prewarm.release()
    await settle()
    expect(held()).toBe(0)
    prewarm.release()
    prewarm.handOver()
    expect(held()).toBe(0)
  }
})

test('a fast car has the road ahead prepared about three times a second, one view at a time', async () => {
  const { prewarm, views, held } = fixture()
  for (let i = 0; i < 70; i++) {
    prewarm.lookAhead(cruising(12), 1 / 60)
    await Promise.resolve()
  }
  await settle()
  expect(views).toHaveLength(4)
  expect(held()).toBe(1)

  prewarm.lookAhead(cruising(2), 1 / 60)
  expect(held()).toBe(0)
  prewarm.lookAhead(cruising(2), 1)
  await settle()
  expect(views).toHaveLength(4)
})

test('getting out replaces the road ahead, and nothing is looked up during it', async () => {
  const { prewarm, views, held } = fixture()
  prewarm.lookAhead(cruising(12), 1 / 60)
  await settle()
  prewarm.prepareExitDestination(parked(), {})
  for (let i = 0; i < 60; i++) prewarm.lookAhead(cruising(12), 1 / 60)
  await settle()
  expect(views).toHaveLength(2)
  expect(held()).toBe(1)
  prewarm.release()
  expect(held()).toBe(0)
})

test('the view ahead lies on the road the car is on, and follows its turn', () => {
  const straight = viewAhead(cruising(10), 0)
  const eye = new Vector3(...straight.position)
  const nose = new Vector3(0, 0, -1).applyQuaternion(
    new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.8),
  )
  const start = new Vector3(...Drive.carPoint(parked(), 0, 0, Drive.SEATED_EYE_HEIGHT))
  expect(eye.clone().sub(start).dot(nose)).toBeCloseTo(12, 5)
  expect(eye.distanceTo(start)).toBeCloseTo(12, 5)
  const turning = viewAhead(cruising(10), 0.5)
  expect(turning.yaw).toBeCloseTo(0.8 + 0.6, 5)
  // Left of the straight road, as a growing yaw turns the car.
  const left = new Vector3(-nose.z, 0, nose.x).negate()
  expect(new Vector3(...turning.position).sub(eye).dot(left)).toBeGreaterThan(1)
})

test('without an engine or a first view there is nothing to prepare', () => {
  const { engine, held } = fixture()
  for (const each of [null, { ...engine, viewRequest: undefined }]) {
    const prewarm = createExitPrewarm(each as never)
    prewarm.lookAhead(cruising(12), 1)
    prewarm.prepareExitDestination(parked(), {})
    prewarm.handOver()
    prewarm.release()
  }
  expect(held()).toBe(0)
})
