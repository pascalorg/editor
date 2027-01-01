import { describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  Scene,
  type Vector3,
} from 'three'
import { createProbe } from './drive-probe'
import * as Drive from './driving-physics'
import { exitSide } from './exit-side'

const car: Drive.CarPose = { position: [0, 0, 0], yaw: 0 }
const solid = new MeshBasicMaterial({ side: DoubleSide })
const box = (size: [number, number, number], at: [number, number, number]) => {
  const mesh = new Mesh(new BoxGeometry(...size).translate(...at), solid)
  mesh.updateMatrixWorld()
  return mesh
}
/** The nose is at -Z and the driver's side at -X. */
const deck = box([12, 0.2, 60], [0, -0.1, 0])
const parapet = (x: number) => box([0.4, 1.1, 60], [x, 0.55, 0])
const post = (x: number, z: number) => box([0.25, 4, 0.25], [x, 2, z])

function raysOf(...meshes: Mesh[]) {
  const cast = (from: Vector3, direction: Vector3, far: number, floor: boolean) =>
    new Raycaster(from, direction, 0, far)
      .intersectObjects(meshes)
      .find(({ face }) => Math.abs(face!.normal.y) > 0.55 === floor)?.distance ??
    Number.POSITIVE_INFINITY
  return { cast }
}
const sceneOf = (...meshes: Mesh[]) =>
  createProbe(new Scene().add(...meshes), null, [], () => undefined)

describe.each([
  ['a probe with rays only', raysOf],
  ['the probe of a drive', sceneOf],
] as const)('%s', (_, probeOf) => {
  test('the driver gets out on their own side wherever there is room', () => {
    expect(exitSide(car, {}, probeOf(deck))?.side).toBe(1)
    expect(exitSide(car, {}, probeOf(deck, parapet(-2.9)))?.side).toBe(1)
    expect(exitSide(car, {}, probeOf(deck, parapet(-2.9), parapet(1.4)))?.side).toBe(1)
  })

  test('and on the other one from between the car and a wall, a lamp post or a drop', () => {
    expect(exitSide(car, {}, probeOf(deck, parapet(-1.9)))?.side).toBe(-1)
    // They would stand in the wall itself, or on it.
    expect(exitSide(car, {}, probeOf(deck, parapet(-1.6)))?.side).toBe(-1)
    expect(exitSide(car, {}, probeOf(deck, post(-2, -0.7)))?.side).toBe(-1)
    expect(exitSide(car, {}, probeOf(box([7, 0.2, 60], [2.2, -0.1, 0])))?.side).toBe(-1)
  })

  test('a railing is a wall too, though one can see through between its bars', () => {
    // Bars on both sides of the ray that leaves the car where the driver would stand.
    const between = Drive.besideCar(car)[2] + 0.15
    const railing = (x: number) => [
      box([0.16, 0.12, 60], [x, 1.04, 0]),
      ...Array.from({ length: 200 }, (_, i) =>
        box([0.04, 1, 0.04], [x, 0.5, between + (i - 100) * 0.3]),
      ),
    ]
    expect(exitSide(car, {}, probeOf(deck, ...railing(-1.2)))?.side).toBe(-1)
    expect(exitSide(car, {}, probeOf(deck, ...railing(-1.9)))?.side).toBe(-1)
    expect(exitSide(car, {}, probeOf(deck, ...railing(-2.9)))?.side).toBe(1)
    // A pavement is not.
    expect(exitSide(car, {}, probeOf(deck, box([4, 0.15, 60], [-3.2, 0.075, 0])))?.side).toBe(1)
  })

  test('with a wall on both sides it is the one with more room', () => {
    expect(exitSide(car, {}, probeOf(deck, parapet(-1.95), parapet(2.2)))?.side).toBe(-1)
    expect(exitSide(car, {}, probeOf(deck, parapet(-2.2), parapet(1.95)))?.side).toBe(1)
  })

  test('the way out on the passenger side mirrors the other, from the same seat', () => {
    const at = (t: number, side: 1 | -1) => Drive.sampleExitCarPose(t, car, { side })
    expect(at(0, -1)).toEqual(at(0, 1))
    const [own, other] = [at(1, 1), at(1, -1)]
    expect(other.eyePos[0]).toBeCloseTo(-own.eyePos[0], 6)
    expect(other.eyePos.slice(1)).toEqual(own.eyePos.slice(1))
    expect(other.yaw).toBeCloseTo(-own.yaw, 6)
    expect(other.eyePos).toEqual(Drive.besideCar(car, Drive.STANDING_EYE_HEIGHT, -1))
    const door: Drive.Vec3 = [8, 0, 1]
    const { eyePos, yaw } = Drive.sampleExitCarPose(1, car, { side: -1, lookAt: door })
    expect(yaw).toBeCloseTo(Math.atan2(eyePos[0] - door[0], eyePos[2] - door[2]), 6)
  })

  describe('on pavements, which are higher than the road', () => {
    const pavements = (top: number) => [-1, 1].map((x) => box([3, top, 60], [x * 2.6, top / 2, 0]))
    const ceiling = (under: number) => box([12, 0.1, 60], [0, under + 0.05, 0])

    test('the driver gets out at their height', () => {
      for (const top of [0.15, 0.3])
        expect(exitSide(car, {}, probeOf(deck, ...pavements(top), ceiling(top + 2)))).toEqual({
          side: 1,
          landingY: expect.closeTo(top, 6),
        })
      const [left] = pavements(0.3)
      expect(exitSide(car, {}, probeOf(deck, left!, post(-2, -0.7)))).toEqual({
        side: -1,
        landingY: expect.closeTo(0, 6),
      })
    })

    test('and not where their head would be in the ceiling over them', () => {
      // High enough over the road, and 1.55 m over the pavements.
      expect(exitSide(car, {}, probeOf(deck, ceiling(1.85)))?.side).toBe(1)
      expect(exitSide(car, {}, probeOf(deck, ...pavements(0.3), ceiling(1.85)))).toBeNull()
      const [, right] = pavements(0.3)
      expect(exitSide(car, {}, probeOf(deck, right!, ceiling(1.85)))?.side).toBe(1)
      const [left] = pavements(0.3)
      expect(exitSide(car, {}, probeOf(deck, left!, ceiling(1.85)))).toEqual({
        side: -1,
        landingY: expect.closeTo(0, 6),
      })
    })

    test('nor under a beam that only their shoulder is under', () => {
      const beam = (x: number) => box([0.2, 0.2, 60], [x, 1.8, 0])
      const beams = [beam(-1.83), beam(1.83)]
      expect(exitSide(car, {}, probeOf(deck, ...beams))).toBeNull()
    })

    test('B5: nor under an offset overhead beam 18 cm outward and 1.65 m above 30 cm pavements', () => {
      // Landing centres are at x = ±1.68, landingY = 0.30; beams begin 18 cm outward (x = ±1.86)
      // with bottom at 0.30 + 1.65 = 1.95 m (0.210 m from the upper capsule centre < 0.25 m radius).
      const offsetBeams = [
        box([0.4, 0.2, 60], [-1.68 - 0.18 - 0.2, 0.3 + 1.65 + 0.1, 0]),
        box([0.4, 0.2, 60], [1.68 + 0.18 + 0.2, 0.3 + 1.65 + 0.1, 0]),
      ]
      expect(exitSide(car, {}, probeOf(deck, ...pavements(0.3), ...offsetBeams))).toBeNull()
    })
  })

  describe('there is no way out', () => {
    const none = (...meshes: Mesh[]) => expect(exitSide(car, {}, probeOf(...meshes))).toBeNull()

    test('between two walls where the driver would stand', () => {
      const wall = (x: number) => box([0.2, 3, 60], [x, 1.5, 0])
      none(deck, wall(-1.68), wall(1.68))
      // Past the middle of the body, and still inside of its shoulder.
      none(deck, wall(-1.95), wall(1.95))
      expect(exitSide(car, {}, probeOf(deck, wall(-1.68), wall(2.2)))?.side).toBe(-1)
      expect(exitSide(car, {}, probeOf(deck, wall(-2.2), wall(1.68)))?.side).toBe(1)
    })

    test('over two drops, with the car on a beam', () => {
      none(box([3, 0.2, 60], [0, -0.1, 0]))
    })

    test('where a shoulder or the head would be in something', () => {
      const behind = Drive.besideCar(car)[2]
      const posts = (z: number) => [post(-1.68, z), post(1.68, z)]
      none(deck, ...posts(behind + 0.3))
      const [low, high] = [1.5, 2].map((y) => box([9, 0.1, 60], [0, y + 0.05, 0]))
      none(deck, low!)
      expect(exitSide(car, {}, probeOf(deck, high!))?.side).toBe(1)
    })
  })
})

test('a body is felt for as a whole where the probe can, and not with rays for its head', () => {
  const probe = sceneOf(deck)
  const up: number[] = []
  const cast: typeof probe.cast = (from, direction, far, floor) => {
    if (direction.y > 0) up.push(far)
    return probe.cast(from, direction, far, floor)
  }
  expect(exitSide(car, {}, { ...probe, cast })?.side).toBe(1)
  expect(up).toEqual([])
  expect(exitSide(car, {}, { cast })?.side).toBe(1)
  expect(up.length).toBeGreaterThan(0)
  // What the floating body has under it, and the edge that it is on, are for the rays as before.
  const low = [-1.68, 1.68].map((x) =>
    box([0.1, 0.46, 0.1], [x + 0.15, 0.23, Drive.besideCar(car)[2]]),
  )
  expect(exitSide(car, {}, sceneOf(deck, ...low))).toBeNull()
})
