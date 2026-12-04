import { expect, test } from 'bun:test'
import { Box3, DirectionalLight, Vector3 } from 'three'
import { fitShadowToBounds } from './lights'

function fitted(light: DirectionalLight) {
  const cam = light.shadow.camera
  return [cam.left, cam.right, cam.top, cam.bottom, cam.near, cam.far, ...light.position.toArray()]
}

// The shadow cache redraws a map when the light's projection changes at all, so the same bounds
// and sun direction must give bit-identical projections whatever was fitted before.
test('the same bounds and direction fit the same shadow frustum after any history', () => {
  const light = new DirectionalLight()
  const bounds = new Box3(new Vector3(-12.3, 0, -7.7), new Vector3(9.1, 8.4, 11.6))
  const direction = new Vector3(-0.42, 0.81, 0.39).normalize()

  fitShadowToBounds(light, bounds, direction)
  const first = fitted(light)

  let seed = 7
  const rand = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  for (let i = 0; i < 500; i++) {
    const other = new Box3(
      new Vector3(-50 * rand(), 0, -50 * rand()),
      new Vector3(50 * rand(), 30 * rand() + 1, 50 * rand()),
    )
    const dir = new Vector3(rand() - 0.5, rand() + 0.1, rand() - 0.5).normalize()
    fitShadowToBounds(light, other, dir)
    fitShadowToBounds(light, bounds, direction)
    expect(fitted(light)).toEqual(first)
  }
})
