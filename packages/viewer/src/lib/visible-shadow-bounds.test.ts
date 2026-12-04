import { expect, test } from 'bun:test'
import { Box3, DirectionalLight, Frustum, Matrix4, OrthographicCamera, Vector3 } from 'three'
import { clampShadowToView, visibleShadowPoints } from './visible-shadow-bounds'

function camera() {
  const camera = new OrthographicCamera(-5, 5, 5, -5, 0.1, 30)
  camera.position.set(0, 8, 10)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)
  return camera
}

test('a partial view of a kilometre building has the same shadow texel density as a house', () => {
  const light = new DirectionalLight()
  light.shadow.mapSize.set(2048, 2048)
  const eye = camera()
  const direction = new Vector3(0, 1, 0)
  const density = (length: number) => {
    expect(
      clampShadowToView(
        light,
        eye,
        new Box3(new Vector3(-length / 2, 0, -10), new Vector3(length / 2, 10, 10)),
        direction,
      ),
    ).toBe(true)
    return [
      (light.shadow.camera.right - light.shadow.camera.left) / 2048,
      (light.shadow.camera.top - light.shadow.camera.bottom) / 2048,
    ]
  }
  expect(density(1000)).toEqual(density(20))
})

test('visible receivers and upstream off-camera casters stay inside the fitted light frustum', () => {
  const light = new DirectionalLight()
  const eye = camera()
  const bounds = new Box3(new Vector3(-500, 0, -10), new Vector3(500, 50, 10))
  const direction = new Vector3(1, 1, 0).normalize()
  expect(clampShadowToView(light, eye, bounds, direction)).toBe(true)
  light.shadow.updateMatrices(light)
  const frustum = light.shadow.getFrustum()
  for (const receiver of visibleShadowPoints(eye, bounds))
    expect(frustum.containsPoint(receiver)).toBe(true)
  // This caster is outside the eye's frustum but lies directly upstream of a visible receiver.
  expect(frustum.containsPoint(new Vector3(20, 20, 0))).toBe(true)
})

test('a low sun reaches visible ground beyond the building without losing its off-camera caster', () => {
  const light = new DirectionalLight()
  const eye = camera()
  eye.position.set(-100, 8, 10)
  eye.lookAt(-100, 0, 0)
  eye.updateMatrixWorld(true)
  const bounds = new Box3(new Vector3(-1, 49, -500), new Vector3(1, 51, 500))
  expect(clampShadowToView(light, eye, bounds, new Vector3(2, 1, 0).normalize())).toBe(true)
  light.shadow.updateMatrices(light)
  expect(light.shadow.getFrustum().containsPoint(new Vector3(-100, -0.07, 0))).toBe(true)
  expect(light.shadow.getFrustum().containsPoint(new Vector3(0, 49.93, 0))).toBe(true)
})

test('distant wings outside the receiver column do not dilute shadow depth precision', () => {
  const eye = camera()
  const light = new DirectionalLight()
  const direction = new Vector3(1, 2, 0).normalize()
  const fit = (length: number) => {
    clampShadowToView(
      light,
      eye,
      new Box3(new Vector3(-length / 2, 0, -10), new Vector3(length / 2, 10, 10)),
      direction,
    )
    return light.shadow.camera.far - light.shadow.camera.near
  }
  expect(fit(1000)).toBeCloseTo(fit(50), 8)
})

test('full-view fits are unchanged and sub-texel lateral movement keeps the shadow transform stable', () => {
  const light = new DirectionalLight()
  const eye = camera()
  const full = new Box3(new Vector3(-1, 0, -1), new Vector3(1, 1, 1))
  const direction = new Vector3(0, 1, 0)
  const before = light.shadow.camera.projectionMatrix.toArray()
  expect(clampShadowToView(light, eye, full, direction)).toBe(false)
  expect(light.shadow.camera.projectionMatrix.toArray()).toEqual(before)
  const long = new Box3(new Vector3(-500, 0, -10), new Vector3(500, 10, 10))
  clampShadowToView(light, eye, long, direction)
  light.shadow.updateMatrices(light)
  const transform = light.shadow.matrix.toArray()
  eye.position.x += 0.000001
  eye.updateMatrixWorld(true)
  clampShadowToView(light, eye, long, direction)
  light.shadow.updateMatrices(light)
  expect(light.shadow.matrix.toArray()).toEqual(transform)
  const frustum = new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(eye.projectionMatrix, eye.matrixWorldInverse),
  )
  expect(frustum.intersectsBox(long)).toBe(true)
})
