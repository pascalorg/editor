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

/** A scene with a sun whose map is cached, and a frame that reports whether it drew the map. */
function fixture() {
  const scene = new Scene()
  const sun = new DirectionalLight(0xffffff, 1)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  sun.position.set(10, 20, 10)
  scene.add(sun, sun.target)
  const building = new Group()
  const casters = Array.from({ length: 20 }, (_, index) => {
    const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    mesh.castShadow = true
    mesh.position.set(index * 2, 0, 0)
    building.add(mesh)
    return mesh
  })
  scene.add(building)
  const eye = new PerspectiveCamera()
  // Stands in for the renderer: a shadow pass draws when asked and clears the request.
  const frame = () =>
    renderWithSceneMatrices(scene, () => {
      const drew = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return drew
    })
  // Settles the first draw and any request left by another suite's stores.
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

  test('a caster that moves, swaps geometry, hides or goes draws one', () => {
    const { building, casters, frame } = fixture()
    casters[3]!.position.x += 0.5
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    casters[4]!.geometry = new BoxGeometry(2, 1, 1)
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    building.visible = false
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    building.visible = true
    expect(frame()).toBe(true)
    building.remove(casters[5]!)
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
  })

  test('the sun moving or its frustum changing draws one', () => {
    const { sun, frame } = fixture()
    sun.position.set(-10, 20, 5)
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    sun.target.position.set(1, 0, 0)
    sun.target.updateMatrixWorld()
    expect(frame()).toBe(true)
    sun.shadow.camera.left = -40
    sun.shadow.camera.updateProjectionMatrix()
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
  })

  test('an edit request redraws for the settle frames, then stops', () => {
    const { frame } = fixture()
    requestShadowUpdate()
    for (let index = 0; index < SHADOW_SETTLE_FRAMES; index++) expect(frame()).toBe(true)
    expect(frame()).toBe(false)
  })

  test('a light at zero intensity is redrawn once it shines again', () => {
    const { sun, casters, frame } = fixture()
    sun.intensity = 0
    casters[0]!.position.y = 3
    expect(frame()).toBe(false)
    sun.intensity = 1
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
  })
})
