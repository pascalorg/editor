import { expect, test } from 'bun:test'
import { Euler, Matrix4, Vector3 } from 'three'
import { type SpaceMouseMotion, spaceMouseMotion } from './spacemouse-motion'

/** Camera to world, orbiting `target`. */
function orbit(azimuth: number, polar: number, distance: number, target = new Vector3(), roll = 0) {
  const rotation = new Matrix4().makeRotationFromEuler(
    new Euler(polar - Math.PI / 2, azimuth, roll, 'YXZ'),
  )
  const eye = new Vector3(0, 0, distance).applyMatrix4(rotation).add(target)
  return rotation.setPosition(eye)
}

function expectMotion(motion: SpaceMouseMotion, expected: Partial<SpaceMouseMotion>) {
  const full = { right: 0, up: 0, azimuth: 0, polar: 0, forward: 0, widthFactor: 1, ...expected }
  for (const key of Object.keys(full) as (keyof SpaceMouseMotion)[]) {
    expect(motion[key]).toBeCloseTo(full[key], 6)
  }
}

const start = () => orbit(0.7, 1.1, 12, new Vector3(3, 1, -2))
const local = (x: number, y: number, z: number) =>
  start().multiply(new Matrix4().makeTranslation(x, y, z))

test('sliding across the view pans', () => {
  expectMotion(spaceMouseMotion(start(), 12, start(), local(0.4, -0.2, 0)), {
    right: 0.4,
    up: -0.2,
  })
})

test('moving along the view zooms, also past the target', () => {
  expectMotion(spaceMouseMotion(start(), 12, start(), local(0, 0, -2)), { forward: 2 })
  expectMotion(spaceMouseMotion(start(), 12, start(), local(0, 0, -13)), { forward: 13 })
})

test('turning about the target orbits without panning or zooming', () => {
  const next = orbit(0.75, 1.05, 12, new Vector3(3, 1, -2))
  expectMotion(spaceMouseMotion(start(), 12, start(), next), { azimuth: 0.05, polar: -0.05 })
})

test('a turn across the back of the orbit takes the short way', () => {
  const motion = spaceMouseMotion(orbit(3.1, 1, 5), 5, orbit(3.1, 1, 5), orbit(-3.1, 1, 5))
  expect(motion.azimuth).toBeCloseTo(2 * Math.PI - 6.2, 6)
})

test('a twist in a top view turns it', () => {
  expectMotion(spaceMouseMotion(orbit(0.2, 0, 9), 9, orbit(0.2, 0, 9), orbit(0.3, 0, 9)), {
    azimuth: 0.1,
  })
})

test('roll is dropped', () => {
  const next = orbit(0.7, 1.1, 12, new Vector3(3, 1, -2), 0.1)
  expectMotion(spaceMouseMotion(start(), 12, start(), next), {})
})

test('a step applies from where the view is, not from where the driver thinks it is', () => {
  const driver = orbit(2, 0.8, 30, new Vector3(50, 0, 50))
  const next = driver.clone().multiply(new Matrix4().makeTranslation(0.4, 0, -1))
  expectMotion(spaceMouseMotion(start(), 12, driver, next), { right: 0.4, forward: 1 })
})
