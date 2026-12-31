import { expect, test } from 'bun:test'
import {
  OrthographicCamera,
  PerspectiveCamera,
  Vector3,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from 'three'
import { drawnBy } from '../test-utils/drawn-by'
import { isWithinDrawnDepth } from './projected-depth'

const NEAR = 0.5
const FAR = 100
const perspective = () => new PerspectiveCamera(50, 1, NEAR, FAR)
const orthographic = (near: number) => new OrthographicCamera(-5, 5, 5, -5, near, FAR)

/** How far before the camera a point stands, and whether it is drawn there. */
const BETWEEN = [
  [NEAR * 1.001, true],
  [5, true],
  [FAR * 0.999, true],
  [FAR * 1.001, false],
  [FAR * 5, false],
] as const
const BEHIND = [
  [NEAR * 0.999, false],
  [1e-6, false],
  [0, false],
  [-1e-6, false],
  [-5, false],
  [-FAR * 5, false],
] as const

const CAMERAS = [
  ['a perspective camera', perspective, [...BETWEEN, ...BEHIND]],
  ['an orthographic camera', () => orthographic(NEAR), [...BETWEEN, ...BEHIND]],
  // The orbit view draws what stands behind its orthographic camera.
  [
    'an orthographic camera with its near plane behind it',
    () => orthographic(-FAR),
    [...BETWEEN, [0, true], [-5, true], [-FAR * 0.999, true], [-FAR * 1.001, false]],
  ],
] as const

for (const [name, make, places] of CAMERAS)
  for (const reversed of [true, false])
    for (const system of [WebGPUCoordinateSystem, WebGLCoordinateSystem])
      test(`${name}: ${reversed ? 'reversed' : 'plain'} depth, ${system === WebGPUCoordinateSystem ? 'WebGPU' : 'WebGL'}`, () => {
        const camera = drawnBy(make(), reversed, system)
        camera.position.set(3, 2, 1)
        camera.lookAt(-4, 1, 7)
        camera.updateMatrixWorld(true)
        const forward = camera.getWorldDirection(new Vector3())
        for (const [ahead, drawn] of places) {
          const point = camera.position.clone().addScaledVector(forward, ahead).project(camera)
          expect([ahead, isWithinDrawnDepth(point, camera)]).toEqual([ahead, drawn])
        }
      })
