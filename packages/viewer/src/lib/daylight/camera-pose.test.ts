import { expect, test } from 'bun:test'
import { PerspectiveCamera } from 'three'
import { CameraPose } from './camera-pose'

function heldCamera() {
  const camera = new PerspectiveCamera(50, 1, 0.1, 1000)
  camera.position.set(40, 12, -30)
  camera.rotation.set(-0.3, 0.8, 0)
  camera.updateMatrixWorld()
  const pose = new CameraPose()
  expect(pose.moved(camera)).toBe(false)
  return { camera, pose }
}

test('a held camera whose controller rounds differently every frame has not moved', () => {
  const { camera, pose } = heldCamera()
  for (let frame = 0; frame < 10; frame++) {
    camera.rotation.y = 0.8 + (frame % 2 ? 1e-8 : -1e-8)
    camera.updateMatrixWorld()
    expect(pose.moved(camera)).toBe(false)
  }
})

test.each<[string, (camera: PerspectiveCamera) => void]>([
  ['a step', (camera) => camera.position.setX(40.001)],
  ['a turn', (camera) => camera.rotation.set(-0.3, 0.801, 0)],
  [
    'a zoom',
    (camera) => {
      camera.fov = 49
      camera.updateProjectionMatrix()
    },
  ],
])('%s moves the view once, before the world matrix is composed', (_, change) => {
  const { camera, pose } = heldCamera()
  change(camera)
  expect(pose.moved(camera)).toBe(true)
  expect(pose.moved(camera)).toBe(false)
})

test('another camera is another view', () => {
  const { camera, pose } = heldCamera()
  expect(pose.moved(camera.clone())).toBe(true)
})
