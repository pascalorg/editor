import { describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  DirectionalLight,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
} from 'three'
import { renderWithSceneMatrices } from './scene-matrices'
import { requestShadowUpdate, SHADOW_SETTLE_FRAMES } from './shadow-cache'

/** A cached sun map; `frame()` reports whether it drew the map. */
function fixture() {
  const scene = new Scene()
  const sun = new DirectionalLight(0xffffff, 1)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  sun.position.set(10, 20, 10)
  scene.add(sun, sun.target)
  const casters = Array.from({ length: 6 }, (_, index) =>
    Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), { castShadow: true }),
  )
  for (const [index, mesh] of casters.entries()) mesh.position.set(index * 2, 0, 0)
  const building = new Group().add(...casters)
  scene.add(building)
  const eye = new PerspectiveCamera()
  // Stands in for the renderer: a shadow pass draws when asked and clears the request.
  const frame = () =>
    renderWithSceneMatrices(scene, () => {
      const drew = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return drew
    })
  for (let index = 0; index <= SHADOW_SETTLE_FRAMES; index++) frame()
  return { scene, sun, building, casters, eye, frame }
}

describe('cached shadow maps', () => {
  test('orbiting the eye draws no shadow pass', () => {
    const { eye, frame } = fixture()
    for (let step = 0; step < 40; step++) {
      eye.position.set(Math.cos(step) * 30, 10, Math.sin(step) * 30)
      eye.lookAt(0, 0, 0)
      eye.updateMatrixWorld()
      expect(frame()).toBe(false)
    }
  })

  test('a caster or sun change draws one pass, then the map stays cached', () => {
    const { sun, building, casters, frame } = fixture()
    const changes = [
      () => (casters[3]!.position.x += 0.5),
      () => (casters[4]!.geometry = new BoxGeometry(2, 1, 1)),
      () => (building.visible = false),
      () => building.remove(casters[5]!),
      () => sun.position.set(-10, 20, 5),
      () => sun.target.position.set(1, 0, 0),
      () => {
        sun.shadow.camera.left = -40
        sun.shadow.camera.updateProjectionMatrix()
      },
    ]
    for (const change of changes) {
      change()
      expect(frame()).toBe(true)
      expect(frame()).toBe(false)
    }
  })

  test('an edit request redraws for the settle frames, then stops', () => {
    const { frame } = fixture()
    requestShadowUpdate()
    for (let index = 0; index < SHADOW_SETTLE_FRAMES; index++) expect(frame()).toBe(true)
    expect(frame()).toBe(false)
  })
})
