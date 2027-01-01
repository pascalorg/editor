import { describe, expect, test } from 'bun:test'
import { BoxGeometry, type BufferGeometry, Group, Mesh, Quaternion, Vector3 } from 'three'
import { doorOpenAt, findCarDoor } from './car-door'

const { PI } = Math

/** The Roadster as its file has it, nose at +Z, under the frame of a car that looks along -Z. */
function car(part = 'door_left') {
  const [frame, model, door, edge, pane] = [
    new Group(),
    new Group(),
    new Group(),
    new Group(),
    new Mesh(),
  ]
  frame.position.set(12, 3, -7)
  frame.rotation.y = 1.1
  model.position.copy(frame.position)
  model.rotation.y = frame.rotation.y + PI
  door.position.set(0.948, 0.6, 0.808)
  door.userData.pascal = { part }
  // The rear edge of the door, and the glass of the mirror on it.
  edge.position.set(0, 0.2, -1.32)
  pane.position.set(-0.96, 0.85, -0.6)
  door.add(edge)
  model.add(door)
  frame.add(pane)
  frame.updateMatrixWorld(true)
  model.updateMatrixWorld(true)
  const inCar = (object: Group | Mesh) => frame.worldToLocal(object.getWorldPosition(new Vector3()))
  return { frame, model, door, edge, pane, inCar }
}

describe('the driver’s door', () => {
  test('swings out to the driver’s left and lifts, with the mirror that is screwed to it', () => {
    const { frame, model, door, edge, pane, inCar } = car()
    const mirrorInDoor = () => door.worldToLocal(pane.getWorldPosition(new Vector3()))
    const [shut, mirror] = [inCar(edge), mirrorInDoor()]
    const turned = pane.quaternion.clone()
    const swing = findCarDoor(model, frame, [pane])!

    swing.set(1)
    frame.updateMatrixWorld(true)
    const open = inCar(edge)
    expect(open.x).toBeCloseTo(-2.0, 0)
    expect(open.x).toBeLessThan(shut.x - 0.9)
    expect(open.y).toBeGreaterThan(shut.y + 0.1)
    expect(door.quaternion.angleTo(new Quaternion())).toBeCloseTo((58 * PI) / 180, 3)
    expect(mirrorInDoor().distanceTo(mirror)).toBeLessThan(1e-6)
    expect(pane.quaternion.angleTo(turned)).toBeCloseTo((58 * PI) / 180, 3)

    swing.set(0)
    frame.updateMatrixWorld(true)
    expect(inCar(edge).distanceTo(shut)).toBeLessThan(1e-9)
    expect(mirrorInDoor().distanceTo(mirror)).toBeLessThan(1e-6)
  })

  test('turns about the hinge that its model names', () => {
    const { frame, model, door, edge, inCar } = car()
    door.userData.pascal.hingeAxis = [0, 1, 0]
    const { y } = inCar(edge)
    findCarDoor(model, frame)!.set(1)
    expect(inCar(edge).y).toBeCloseTo(y, 9)
  })

  test('has only the outer face of its window left while there is water on that', () => {
    const { frame, model, door } = car()
    const [glass, trim] = [new Mesh(new BoxGeometry(0.004, 0.3, 1.2)), new Mesh()]
    glass.userData.slotId = 'glass'
    glass.rotation.z = 0.4
    door.add(glass, trim)
    model.updateMatrixWorld(true)
    const [whole, other] = [glass.geometry, trim.geometry]
    const { hinge, set } = findCarDoor(model, frame)!
    // Every way that it faces, in the frame of the car: the driver sits on its right.
    const faces = ({ index, attributes }: BufferGeometry) =>
      Array.from({ length: index!.count }, (_, i) =>
        frame
          .worldToLocal(
            glass.localToWorld(
              new Vector3().fromBufferAttribute(attributes.normal!, index!.getX(i)),
            ),
          )
          .sub(frame.worldToLocal(glass.getWorldPosition(new Vector3()))),
      )
    expect(faces(whole).some(({ x }) => x > 0.9)).toBe(true)
    hinge.clearGlass!(true)
    const outer = glass.geometry
    expect(faces(outer).some(({ x }) => x > 0.01)).toBe(false)
    expect(faces(outer).some(({ x }) => x < -0.9)).toBe(true)
    expect(trim.geometry).toBe(other)
    // Every frame that it rains, however far the door is open by then.
    set(1)
    hinge.clearGlass!(true)
    expect(glass.geometry).toBe(outer)
    let freed = 0
    outer.addEventListener('dispose', () => freed++)
    hinge.clearGlass!(false)
    expect(glass.geometry).toBe(whole)
    expect(freed).toBe(1)
  })

  test('is not there on a model that has it in one piece with the body', () => {
    const { frame, model } = car('yoke')
    expect(findCarDoor(model, frame)).toBeNull()
  })
})

test('it opens before the driver moves, stays open while they pass, and shuts behind them', () => {
  const at = (phase: 'exiting' | 'entering' | 'driving', sequence: number) =>
    doorOpenAt({ phase, sequence })
  for (const phase of ['exiting', 'entering'] as const) {
    expect(at(phase, 0)).toBe(0)
    for (const passing of [0.28, 0.5, 0.72]) expect(at(phase, passing)).toBe(1)
    expect(at(phase, 0.86)).toBeCloseTo(0.5, 9)
    expect(at(phase, 1)).toBe(0)
  }
  expect(at('driving', 0.5)).toBe(0)
})
