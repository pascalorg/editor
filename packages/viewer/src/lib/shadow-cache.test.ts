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
import { LayerPassIndex } from './layer-pass'
import { renderWithSceneMatrices } from './scene-matrices'
import { requestShadowUpdate } from './shadow-cache'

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
  frame()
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

  test('coalesced requests draw once and late geometry draws on its arrival, without a tail', () => {
    const { casters, sun, frame } = fixture()
    requestShadowUpdate()
    requestShadowUpdate()
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    for (let index = 0; index < 5; index++) expect(frame()).toBe(false)
    casters[0]!.geometry = new BoxGeometry(3, 2, 1)
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    sun.shadow.camera.right += 1
    sun.shadow.camera.updateProjectionMatrix()
    requestShadowUpdate()
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
  })

  test('a request during rendering survives until the next frame; an unlit sun stays stale', () => {
    const { scene, sun, frame } = fixture()
    renderWithSceneMatrices(scene, () => requestShadowUpdate())
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    sun.intensity = 0
    requestShadowUpdate()
    expect(frame()).toBe(false)
    sun.intensity = 1
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
  })
})

test('overlay layout changes cost no shadow passes and caster changes draw exactly once', () => {
  const { scene, building, casters, frame } = fixture()
  const layers = new LayerPassIndex(scene, [1])
  try {
    frame()
    let passes = 0
    for (let i = 0; i < 20; i++) {
      const overlay = new Mesh()
      building.add(overlay)
      passes += Number(frame())
      overlay.layers.set(1)
      overlay.visible = false
      passes += Number(frame())
      building.remove(overlay)
      passes += Number(frame())
    }
    expect(passes).toBe(0)
    const a = casters[0]!
    const b = casters[1]!
    for (const change of [
      () => a.layers.set(1),
      () => building.remove(b),
      () => building.remove(a).add(b),
      () => {
        building.visible = false
      },
      () => {
        b.castShadow = false
      },
    ]) {
      change()
      expect(frame()).toBe(true)
      expect(frame()).toBe(false)
    }
  } finally {
    layers.dispose()
  }
})

test('a custom subtree keeps animated shadows live and clears its last caster on removal', () => {
  const { scene, frame } = fixture()
  const group = new Group()
  group.updateMatrixWorld = group.updateMatrixWorld.bind(group)
  const caster = new Mesh()
  caster.castShadow = true
  scene.add(group)
  expect(frame()).toBe(false)
  group.add(caster)
  expect(frame()).toBe(true)
  expect(frame()).toBe(true)
  scene.remove(group)
  expect(frame()).toBe(true)
  expect(frame()).toBe(false)
})
