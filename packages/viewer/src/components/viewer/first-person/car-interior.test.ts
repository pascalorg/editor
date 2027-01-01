import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  Quaternion,
  Vector3,
} from 'three'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { isWithin, mirrorOutline, openInterior, ROADSTER } from './car-interior'
import { createDrivingState } from './driving-physics'

const written: string[] = []
const pen = new Proxy({} as Record<string, unknown>, {
  get: (_, key) => (key === 'fillText' ? (text: string) => written.push(text) : () => {}),
  set: () => true,
})
const canvas = () => ({ getContext: () => pen, width: 0, height: 0 })
const { document: before } = globalThis
beforeAll(() => {
  Object.assign(globalThis, { document: { createElement: canvas } })
})
afterAll(() => {
  Object.assign(globalThis, { document: before })
})

/** The model has its nose at +Z, and its yoke is a part that leans away from the driver. */
function roadster(yokeAt = [0.4, 0.7, 0.345]) {
  const [frame, car, yoke] = [new Group(), new Group(), new Object3D()]
  frame.position.set(12, 3, -7)
  frame.rotation.y = 1.1
  car.position.copy(frame.position)
  car.rotation.y = frame.rotation.y + Math.PI
  yoke.position.fromArray(yokeAt)
  yoke.rotation.x = 0.314
  yoke.userData.pascal = { part: 'yoke' }
  car.add(new Mesh(undefined, new MeshBasicMaterial()), yoke)
  frame.updateMatrixWorld(true)
  return { frame, car, yoke }
}

describe('openInterior', () => {
  test('only a car with the yoke of the Roadster has a cabin to sit in', () => {
    const { frame, car, yoke } = roadster()
    expect(openInterior(car, frame)?.yoke).toBe(yoke)
    yoke.removeFromParent()
    expect(openInterior(car, frame)).toBeNull()
    const other = roadster([0.36, 0.86, 0.5])
    expect(openInterior(other.car, other.frame)).toBeNull()
  })

  test('steering left lowers the left grip of the driver, and leaving straightens the yoke', () => {
    const { frame, car, yoke } = roadster()
    const interior = openInterior(car, frame)!
    const rest = yoke.quaternion.clone()
    // The driver faces -Z in the car's frame: their left hand is at -X, half a turn away in the model.
    const left = () => frame.worldToLocal(yoke.localToWorld(new Vector3(0.17, 0, 0)))
    const before = left()
    expect(before.x).toBeLessThan(-0.5)
    interior.steer(0.5)
    expect(left().y).toBeLessThan(before.y - 0.05)
    interior.dispose()
    expect(yoke.quaternion.angleTo(rest)).toBeCloseTo(0, 6)
    expect(new Quaternion().angleTo(rest)).toBeGreaterThan(0.3)
  })

  test('its screens tell the speed of the drive', () => {
    const { frame, car } = roadster()
    const interior = openInterior(car, frame)!
    const state = createDrivingState({ position: [0, 0, 0], yaw: 0 })
    written.length = 0
    interior.draw({ ...state, speed: 12, gear: 'D' }, 0.4)
    expect(written).toContain('43')
    written.length = 0
    interior.draw({ ...state, speed: 12, gear: 'D' }, 0.4)
    expect(written).toEqual([])
    interior.dispose()
  })
})

test('the driver’s door opens with its mirror, and is shut when the driver has left', () => {
  const { frame, car } = roadster()
  const door = new Group()
  door.position.set(0.948, 0.6, 0.808)
  door.userData.pascal = { part: 'door_left' }
  car.add(door)
  car.updateMatrixWorld(true)
  const interior = openInterior(car, frame)!
  const at = (name: string) =>
    interior.screens.getObjectByName(`driving-mirror-${name}`)!.position.clone()
  const [left, right] = [at('wing-left'), at('wing-right')]
  interior.setDoorOpen(1)
  expect(door.quaternion.angleTo(new Quaternion())).toBeCloseTo(1.0123, 4)
  expect(at('wing-left').distanceTo(left)).toBeGreaterThan(0.1)
  expect(at('wing-right')).toEqual(right)
  interior.dispose()
  expect(door.quaternion.angleTo(new Quaternion())).toBeCloseTo(0, 6)

  // Its glass turns on the same hinge, wherever the model has that.
  const hinge = interior.windshield.canopy?.hinge
  expect(hinge?.at.distanceTo(new Vector3(-0.948, 0.6, -0.808))).toBeLessThan(1e-6)
  expect(hinge?.axis.angleTo(new Vector3(0.17365, 0.98481, 0))).toBeLessThan(1e-6)

  const welded = openInterior(roadster().car, roadster().frame)!
  expect(() => welded.setDoorOpen(1)).not.toThrow()
  expect(welded.windshield.canopy?.hinge).toBeUndefined()
})

describe('the mirrors', () => {
  test('are laid on the glass of the model, each facing back at the driver', () => {
    const { frame, car } = roadster()
    const interior = openInterior(car, frame)!
    for (const { name, at, look } of ROADSTER.mirrors) {
      const pane = interior.screens.getObjectByName(`driving-mirror-${name}`) as Mesh
      const face = new Vector3(0, 0, 1).applyQuaternion(pane.quaternion)
      expect(face.angleTo(new Vector3(...look))).toBeLessThan(1e-3)
      expect(face.z).toBeGreaterThan(0.9)
      // In front of the mirror of the model, by less than an eye can see.
      const off = pane.position.clone().sub(new Vector3(...at))
      expect(off.dot(face)).toBeGreaterThan(0.001)
      expect(off.length()).toBeLessThan(0.003)
    }
    interior.dispose()
    expect(interior.screens.parent).toBeNull()
  })

  test('the two wings are each the other in a looking glass', () => {
    const [left, right] = (['wing-left', 'wing-right'] as const).map((name) => mirrorOutline(name))
    for (const [i, point] of left!.entries()) {
      expect(point.x).toBeCloseTo(-right![i]!.x, 9)
      expect(point.y).toBeCloseTo(right![i]!.y, 9)
    }
  })
})

test('the cabin is lit in copies of the materials of the car, which get theirs back', () => {
  const { frame, car } = roadster()
  const part = (slotId: string) => {
    const mesh = new Mesh(undefined, new MeshStandardMaterial())
    mesh.userData.slotId = slotId
    car.add(mesh)
    return mesh
  }
  const [seat, screen, paint] = [part('nappa'), part('screen_ui'), part('paint')]
  const own = [seat, screen, paint].map((mesh) => mesh.material)
  const interior = openInterior(car, frame)!
  expect(seat.material).not.toBe(own[0]!)
  expect(paint.material).toBe(own[2]!)
  // A screen is as bright to the eye at any exposure.
  const { emitterExpInv } = daylightUniforms
  const before = emitterExpInv.value
  const state = createDrivingState({ position: [0, 0, 0], yaw: 0 })
  const seen = [0.25, 1].map((value) => {
    emitterExpInv.value = value
    interior.draw(state, 0)
    return screen.material.emissiveIntensity / value
  })
  emitterExpInv.value = before
  expect(seen[0]).toBeCloseTo(seen[1]!, 6)
  // Somebody painted the seat meanwhile: that stays.
  const repainted = new MeshStandardMaterial()
  seat.material = repainted
  interior.dispose()
  expect([seat.material, screen.material]).toEqual([repainted, own[1]!])
  expect(screen.material).toBe(own[1]!)
})

test('a yoke is in the car until another model of the car replaces it', () => {
  const { frame, car, yoke } = roadster()
  const holder = new Group().add(car)
  expect(isWithin(holder, openInterior(car, frame)!.yoke)).toBe(true)
  holder.remove(car)
  expect(isWithin(holder, yoke)).toBe(false)
})
