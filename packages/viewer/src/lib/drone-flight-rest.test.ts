import { expect, test } from 'bun:test'
import { Object3D, Vector3 } from 'three'
import {
  createDroneInput,
  readDroneInput,
  stepDroneFlight,
  turnFirstPersonLook,
} from './drone-flight'

function simulateFlightToRest(fps: number, held: string[]) {
  const dt = 1 / fps
  const camera = new Object3D()
  const look = { yaw: 0, pitch: 0 }
  const velocity = new Vector3()
  const activeInput = readDroneInput(new Set(held), createDroneInput())
  for (let i = 0; i < fps; i++) {
    stepDroneFlight(camera, look, activeInput, velocity, dt)
  }

  const idleInput = createDroneInput()
  let restSeconds: number | null = null
  for (let frame = 1; frame <= fps * 2; frame++) {
    stepDroneFlight(camera, look, idleInput, velocity, dt)
    if (velocity.lengthSq() === 0) {
      restSeconds = frame * dt
      break
    }
  }
  return { restSeconds, camera, look, velocity }
}

test('a released drone stops for good within 1s at 30/60/120 fps, and still looks around at once', () => {
  for (const fps of [30, 60, 120]) {
    for (const held of [['KeyW'], ['KeyW', 'ShiftLeft'], ['KeyW', 'AltLeft']]) {
      const { restSeconds, camera, look, velocity } = simulateFlightToRest(fps, held)
      expect(restSeconds).not.toBeNull()
      expect(restSeconds!).toBeLessThanOrEqual(1.0)
      expect(velocity.x).toBe(0)
      expect(velocity.y).toBe(0)
      expect(velocity.z).toBe(0)

      const settledMatrix = camera.matrixWorld.clone()
      const idleInput = createDroneInput()
      for (let f = 0; f < 30; f++) {
        stepDroneFlight(camera, look, idleInput, velocity, 1 / fps)
        expect(camera.matrixWorld.equals(settledMatrix)).toBe(true)
      }
      turnFirstPersonLook(look, 120, -40, 1)
      stepDroneFlight(camera, look, idleInput, velocity, 1 / fps)
      expect(camera.matrixWorld.equals(settledMatrix)).toBe(false)
    }
  }
})
