import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  DirectionalLight,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Scene,
} from 'three'
import { LayerPassIndex } from './layer-pass'
import { SCENE_LAYER } from './layers'
import { registerSunSweep, renderWithSceneMatrices } from './scene-matrices'
import { resetShadowCacheStatsForTests } from './shadow-cache'

/** A scene whose sun keeps its shadow map. `draw` tells whether a frame would redraw it. */
function cachedScene() {
  const scene = new Scene()
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  sun.position.set(0, 0, 40)
  scene.add(sun, sun.target)
  const index = new LayerPassIndex(scene, [SCENE_LAYER])
  const unregister = registerSunSweep(scene, sun, { isCulled: () => false })
  const draw = () =>
    renderWithSceneMatrices(scene, () => {
      const dirty = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return dirty
    })
  const dispose = () => {
    unregister()
    index.dispose()
    resetShadowCacheStatsForTests()
  }
  return { scene, draw, dispose }
}

function caster() {
  const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  mesh.castShadow = true
  return mesh
}

test('a looping clip on a caster never redraws the cached maps, but every other change does', () => {
  const { scene, draw, dispose } = cachedScene()
  const reef = new Group()
  const fish = caster()
  fish.userData.ambientMotion = true
  reef.add(fish)
  const ball = caster()
  scene.add(reef, ball)
  try {
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
    // Past the 240 frames between two full walks, which check every caster again.
    for (let frame = 1; frame <= 600; frame++) {
      fish.position.x = Math.sin(frame / 20)
      fish.rotation.y = frame / 40
      expect(draw()).toBe(false)
      expect(fish.matrixWorld.elements[12]).toBe(fish.position.x)
    }
    // The same motion on a caster without the mark redraws, and stops when it does.
    ball.position.x = 1
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)

    fish.geometry.attributes.position!.needsUpdate = true
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
    fish.visible = false
    expect(draw()).toBe(true)
    fish.visible = true
    expect(draw()).toBe(true)
    fish.castShadow = false
    expect(draw()).toBe(true)
    fish.castShadow = true
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)

    // The clip comes off the item, as when its model is replaced.
    fish.userData.ambientMotion = false
    fish.position.x = 3
    expect(draw()).toBe(true)
  } finally {
    dispose()
  }
})

test('an animated instanced caster moves its instances without redrawing the cached maps', () => {
  const { scene, draw, dispose } = cachedScene()
  const shoal = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 4)
  shoal.castShadow = true
  shoal.userData.ambientMotion = true
  const matrix = new Matrix4()
  const swim = (x: number) => {
    for (let i = 0; i < 4; i++) shoal.setMatrixAt(i, matrix.makeTranslation(x + i, 0, 0))
    shoal.instanceMatrix.needsUpdate = true
  }
  swim(0)
  scene.add(shoal)
  try {
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
    for (let frame = 1; frame <= 20; frame++) {
      swim(frame / 10)
      expect(draw()).toBe(false)
    }
    shoal.userData.ambientMotion = false
    swim(3)
    expect(draw()).toBe(true)
  } finally {
    dispose()
  }
})
