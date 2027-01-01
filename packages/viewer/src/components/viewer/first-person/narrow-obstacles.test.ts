import { afterEach, describe, expect, test } from 'bun:test'
import { BoxGeometry, Mesh, MeshBasicMaterial, type Raycaster, Scene } from 'three'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { createProbe } from './drive-probe'
import {
  buildArrivalWaypoints,
  type CarPose,
  createDrivingState,
  stepDrivingPhysics,
} from './driving-physics'
import { createSelfDriving } from './self-driving'

/** Half a car, from its middle to its bumper. */
const TO_BUMPER = 2.38
const meshes: Mesh[] = []
afterEach(() => {
  for (const mesh of meshes.splice(0)) mesh.geometry.dispose()
})
const box = (size: [number, number, number], at: [number, number, number]) => {
  const mesh = new Mesh(new BoxGeometry(...size).translate(...at), new MeshBasicMaterial())
  mesh.updateMatrixWorld(true)
  meshes.push(mesh)
  return mesh
}
const road = () => box([20, 0.2, 80], [0, -0.1, 0])
const post = (width: number, x: number, z: number) => box([width, 2, width], [x, 1, z])

/** The compiled scene draws the boxes in place of live meshes if `compiled`. */
function probeOf(solids: Mesh[], compiled = false) {
  if (!compiled) return createProbe(new Scene().add(...solids), null, [], () => undefined)
  const pick = (ray: Raycaster) => ray.intersectObjects(solids)
  return createProbe(new Scene(), { compiler: { pick } } as unknown as ViewerEngine, [], () => '')
}

/** Where a car that starts at z = 0 is after some seconds on one pedal. */
function pedal(probe: ReturnType<typeof createProbe>, way: 1 | -1, seconds = 4) {
  let state = createDrivingState({ position: [0, 0, 0], yaw: 0 })
  for (let i = 0; i < seconds * 60; i++) {
    const clear = probe.clearance(state, way)
    const input = way > 0 ? { clearAhead: clear } : { clearBehind: clear }
    const pedals = { throttle: way > 0 ? 1 : 0, brake: way > 0 ? 0 : 1, steer: 0 }
    state = stepDrivingPhysics(state, { ...pedals, ...input, ...probe.ground(state) }, 1 / 60)
  }
  return state
}

describe('a post that stands in the way', () => {
  for (const compiled of [false, true])
    test(`of 25 cm, 0.4 m off the middle, stops a ${compiled ? 'compiled' : 'live'} scene's car`, () => {
      const state = pedal(probeOf([road(), post(0.25, 0.4, -6)], compiled), 1)
      expect(state.speed).toBeCloseTo(0, 2)
      expect(state.position[2] - TO_BUMPER).toBeGreaterThan(-6 + 0.125)
      expect(state.position[2]).toBeLessThan(-2)
    })

  test('stops it wherever it meets the car, also a bollard, and in reverse', () => {
    for (const width of [0.1, 0.25])
      for (let x = -0.9; x <= 0.901; x += 0.06) {
        expect(pedal(probeOf([road(), post(width, x, -6)]), 1).position[2]).toBeGreaterThan(-3.6)
        expect(pedal(probeOf([road(), post(width, x, 6)]), -1).position[2]).toBeLessThan(3.6)
      }
  })

  test('lets it by where the car has room beside it', () => {
    for (const x of [-1.15, 1.15])
      expect(pedal(probeOf([road(), post(0.25, x, -6)]), 1).position[2]).toBeLessThan(-12)
  })

  test('stops a car that drives itself too', () => {
    const car: CarPose = { position: [0, 0, 0], yaw: 0 }
    const route = buildArrivalWaypoints({
      ...car,
      arrival: { position: [0, 0, 30], yaw: 0, waypoints: [] },
    })
    // As far off the middle of the car, where its route comes past.
    const at = route.find(({ z }) => z < 10)!
    const probe = probeOf([road(), post(0.25, at.x + 0.4, 10)])
    const itself = createSelfDriving(route, probe)
    let state = createDrivingState({ position: [0, 0, 30], yaw: 0 }, 'auto-arriving')
    for (let i = 0; i < 1800 && state.phase === 'auto-arriving'; i++)
      state = itself.step(state, 1 / 60, probe.ground(state))
    expect(state).toMatchObject({ phase: 'driving', speed: 0 })
    expect(state.position[2] - TO_BUMPER).toBeGreaterThan(10)
  })
})
