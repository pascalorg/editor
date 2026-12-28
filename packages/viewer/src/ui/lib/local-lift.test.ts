import { expect, test } from 'bun:test'
import { Object3D, Vector3 } from 'three'
import { localLift } from './local-lift'

test('exploded members move by world metres once under rotated and scaled hosts', () => {
  const host = new Object3D(),
    branch = new Object3D(),
    child = new Object3D()
  host.rotation.x = Math.PI / 3
  host.scale.set(2, 3, 4)
  host.add(branch)
  branch.add(child)
  child.position.set(4, 2, 6)
  const lifts = new Map([
    [host, 5],
    [child, 10],
  ])
  const pos = () => child.getWorldPosition(new Vector3())
  const before = pos()
  host.position.add(localLift(host, 5, lifts))
  expect(localLift(child, 5, lifts).length()).toBe(0)
  child.position.add(localLift(child, 10, lifts))
  expect(
    pos()
      .sub(before)
      .distanceTo(new Vector3(0, 10, 0)),
  ).toBeLessThan(1e-8)
})
