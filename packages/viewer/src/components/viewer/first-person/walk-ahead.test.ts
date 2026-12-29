import { afterEach, expect, test } from 'bun:test'
import { BoxGeometry, Group, Mesh, Raycaster, Vector3 } from 'three'
import { leaveCarCollider, parkedCarColliders } from './walk-ahead'

afterEach(() => leaveCarCollider(null))

test('the car that was driven is a solid box where it was left, and gone with the drive', () => {
  const car = new Group()
  const body = new Mesh(new BoxGeometry(2, 1.2, 4.4, 40, 20, 40))
  body.position.y = 0.6
  car.add(body)
  car.position.set(30, 1, -8)
  car.rotation.y = Math.PI / 2
  leaveCarCollider(car)
  const [box] = parkedCarColliders()
  expect(box!.geometry.index!.count).toBe(36)

  const walk = new Raycaster(new Vector3(30, 1.8, 0), new Vector3(0, 0, -1), 0, 20)
  // Turned a quarter, its flank faces along Z.
  expect(walk.intersectObject(box!)[0]!.point.z).toBeCloseTo(-7, 5)
  car.position.x = 80
  leaveCarCollider(car)
  expect(parkedCarColliders()).toHaveLength(1)
  expect(walk.intersectObjects(parkedCarColliders())).toEqual([])
  leaveCarCollider(null)
  expect(parkedCarColliders()).toEqual([])
})

test('the box is as wide as the car, whichever way the road turned it', () => {
  const [level, car] = [new Group(), new Group()]
  const body = new Mesh(new BoxGeometry(2, 1.2, 4.4))
  body.rotation.y = Math.PI / 2
  car.add(new Group().add(body))
  body.parent!.rotation.y = -Math.PI / 2
  level.rotation.y = 0.4
  level.add(car)
  car.rotation.y = 0.3
  leaveCarCollider(car)
  const flank = new Vector3(1, 0, 0).applyAxisAngle(new Vector3(0, 1, 0), 0.7)
  const walk = new Raycaster(flank.clone().multiplyScalar(5), flank.clone().negate())
  expect(walk.intersectObjects(parkedCarColliders())[0]!.distance).toBeCloseTo(4, 5)
})
