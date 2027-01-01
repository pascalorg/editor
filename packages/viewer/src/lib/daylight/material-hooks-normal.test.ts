import { expect, test } from 'bun:test'
import { DoubleSide, Mesh, PlaneGeometry } from 'three'
import { transformNormalToView, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { shaders } from './__tests__/rain-shaders'
import { installDaylightMaterialHooks } from './material-hooks'

/** What the daylight look shades a material that computes its own normal with. */
function shadedNormal(completeNormal: boolean) {
  installDaylightMaterialHooks()
  const material = new MeshStandardNodeMaterial({ side: DoubleSide })
  material.normalNode = transformNormalToView(vec3(0.6, 0.8, 0))
  material.userData.completeNormal = completeNormal
  const { fragmentShader } = shaders(new Mesh(new PlaneGeometry(), material), 48, true)
  return fragmentShader.match(/^\tnormalView = .*$/m)![0]
}

test('relief too fine for a pixel fades into the normal of the mesh', () => {
  expect(shadedNormal(false)).toMatch(/mix\( \w+, NORMAL_normalView, \w+ \)/)
})

// A blade of grass is a card placed in the vertex stage. The normal of its mesh is a placeholder
// that turns over with the side in view: half the tufts of a lawn lost the sun (BUG-77).
test('a normal that is not relief on the mesh stays as the material gives it', () => {
  expect(shadedNormal(true)).not.toContain('NORMAL_normalView')
})
