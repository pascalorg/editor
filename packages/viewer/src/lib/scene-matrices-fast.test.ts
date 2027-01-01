import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  DirectionalLight,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Scene,
} from 'three'
import {
  bumpManagedLinkedProxy,
  clearManagedLinkedProxy,
} from '../systems/level/linked-proxy-versions'
import { shadowOnlyLevels } from '../systems/level/shadow-only-levels'
import { getLayoutRevision, LayerPassIndex, withSuppressedLayoutRevision } from './layer-pass'
import { BATCHED_LAYER, SCENE_LAYER, SHADOW_ONLY_LAYER } from './layers'
import {
  registerSunSweep,
  renderWithSceneMatrices,
  withFrozenSceneMatrices,
} from './scene-matrices'
import { hideFromScene } from './scene-visibility'
import { resetShadowCacheStatsForTests } from './shadow-cache'
import { applyShadowOnly } from './shadow-only'

function setupScene() {
  const scene = new Scene()
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  sun.position.set(0, 0, 40)
  Object.assign(sun.shadow.camera, { left: -50, right: 50, top: 50, bottom: -50 })
  sun.shadow.camera.updateProjectionMatrix()
  scene.add(sun, sun.target)
  const index = new LayerPassIndex(scene, [SCENE_LAYER])
  const pipeline = { isCulled: (_object: Object3D, _camera: unknown) => false }
  const gates = new WeakMap<Object3D, (visible: boolean) => void>()
  const unregister = registerSunSweep(scene, sun, pipeline, gates)
  const draw = (inspect?: () => void) =>
    renderWithSceneMatrices(scene, () => {
      inspect?.()
      const dirty = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return dirty
    })
  const dispose = () => {
    unregister()
    index.dispose()
    resetShadowCacheStatsForTests()
  }
  return { scene, sun, gates, draw, dispose }
}

test('shadowOnlyLevels catches descendant intermediate parent TRS writes on the immediate frame', () => {
  const { scene, sun, draw, dispose } = setupScene()
  const building = new Group()
  const cutawayLevel = new Group()
  const intermediate = new Group()
  const child = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  child.castShadow = true
  intermediate.add(child)
  cutawayLevel.add(intermediate)
  building.add(cutawayLevel)
  scene.add(building)

  applyShadowOnly(cutawayLevel)
  shadowOnlyLevels.add(cutawayLevel)

  try {
    expect(draw()).toBe(true)
    expect(child.matrixWorld.elements[12]).toBe(0)

    // Steady frame keeps building hidden on color pass
    expect(draw(() => expect(building.visible).toBe(false))).toBe(false)

    // Moving an intermediate parent inside a shadowOnly level must invalidate shadows on frame 1 (not frame 32)
    intermediate.position.x = 7
    const invalidated = draw()
    expect(invalidated).toBe(true)
    expect(child.matrixWorld.elements[12]).toBe(7)
    expect(sun.shadow.needsUpdate).toBe(false)
  } finally {
    shadowOnlyLevels.delete(cutawayLevel)
    dispose()
  }
})

test('folded linkedLevelProxy preserves dynamic linkedGates resolution without layout bump', () => {
  const { scene, sun, gates, draw, dispose } = setupScene()
  const level = new Group()
  const proxy = new Group()
  const furniture = new Group()
  const cluster = new Group()
  const chair = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  chair.castShadow = true
  proxy.userData.linkedLevelProxy = true
  furniture.userData.linkedFurnitureProxy = true
  scene.add(level)
  level.add(proxy)
  proxy.add(furniture)
  furniture.add(cluster)
  cluster.add(chair)

  const before = scene.onBeforeRender
  const after = scene.onAfterRender
  const shadowPass = [null, scene, sun.shadow.camera] as unknown as Parameters<typeof before>

  try {
    // First draw has NO gate registered in WeakMap yet; proxy folds anyway.
    expect(draw()).toBe(true)
    const revBefore = getLayoutRevision()

    // Register gate dynamically later without bumping layoutRevision.
    gates.set(level, (show) => {
      withSuppressedLayoutRevision(() => {
        cluster.visible = show
      })
    })
    cluster.visible = false
    expect(draw()).toBe(false)
    expect(getLayoutRevision()).toBe(revBefore)

    // Move chair and verify folded proxy still exposes the dynamic gate during shadow pass.
    chair.position.x = 3
    expect(
      draw(() => {
        expect(cluster.visible).toBe(false)
        scene.onBeforeRender(...shadowPass)
        expect(cluster.visible).toBe(true)
        scene.onAfterRender(...shadowPass)
        expect(cluster.visible).toBe(false)
      }),
    ).toBe(true)
  } finally {
    clearManagedLinkedProxy(proxy)
    dispose()
  }
})

test('managed linkedLevelProxy skips child scans until bumpManagedLinkedProxy is called', () => {
  const { scene, draw, dispose } = setupScene()
  const level = new Group()
  const proxy = new Group()
  proxy.userData.linkedLevelProxy = true
  const child = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  child.castShadow = true
  let matrixReads = 0
  const spyMatrix = new Matrix4()
  child.matrixAutoUpdate = false
  Object.defineProperty(child, 'matrix', {
    get() {
      matrixReads++
      return spyMatrix
    },
    configurable: true,
  })
  proxy.add(child)
  level.add(proxy)
  scene.add(level)
  bumpManagedLinkedProxy(proxy)

  try {
    expect(draw()).toBe(true)
    const afterFull = matrixReads
    expect(afterFull).toBeGreaterThan(0)

    // Unbumped managed proxy skips child row scan
    expect(draw()).toBe(false)
    expect(matrixReads).toBe(afterFull)

    // Bumping managed proxy wakes the branch on the very next frame
    spyMatrix.makeTranslation(0, 6, 0)
    bumpManagedLinkedProxy(proxy)
    expect(draw()).toBe(true)
    expect(matrixReads).toBeGreaterThan(afterFull)
    expect(child.matrixWorld.elements[13]).toBe(6)

    // Next steady frame returns to O(1) skipping
    const afterWake = matrixReads
    expect(draw()).toBe(false)
    expect(matrixReads).toBe(afterWake)
  } finally {
    clearManagedLinkedProxy(proxy)
    dispose()
  }
})

test('withFrozenSceneMatrices syncs moved transforms before freezing, hides only holds===0 leaves, and restores', () => {
  const { scene, draw, dispose } = setupScene()
  const batched = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  batched.castShadow = false
  hideFromScene(batched, 'batched')

  const shadowCaster = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  shadowCaster.castShadow = true
  applyShadowOnly(shadowCaster)

  const sceneParent = new Group()
  const sceneMesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  sceneMesh.castShadow = true
  sceneMesh.layers.set(SCENE_LAYER)
  sceneParent.add(sceneMesh)

  scene.add(batched, shadowCaster, sceneParent)
  try {
    // Before first walk, syncs matrices once and freezes during callback
    withFrozenSceneMatrices(scene, () => {
      expect(scene.matrixWorldAutoUpdate).toBe(false)
      expect(batched.visible).toBe(true)
    })
    expect(scene.matrixWorldAutoUpdate).toBe(true)

    draw()
    expect(batched.layers.mask & (1 << BATCHED_LAYER)).not.toBe(0)
    expect(shadowCaster.layers.mask & (1 << SHADOW_ONLY_LAYER)).not.toBe(0)

    // Move parent after walk, enter frozen capture before next walk: probe sees X=9 AND next beauty walk still invalidates!
    sceneParent.position.x = 9
    withFrozenSceneMatrices(scene, () => {
      expect(scene.matrixWorldAutoUpdate).toBe(false)
      expect(batched.visible).toBe(false)
      expect(shadowCaster.visible).toBe(true)
      expect(sceneMesh.visible).toBe(true)
      expect(sceneMesh.matrixWorld.elements[12]).toBe(9)
    })
    expect(scene.matrixWorldAutoUpdate).toBe(true)
    expect(batched.visible).toBe(true)
    // Subsequent beauty walk still detects the TRS change and invalidates shadows
    expect(draw()).toBe(true)

    // Restores even if render throws
    expect(() =>
      withFrozenSceneMatrices(scene, () => {
        expect(scene.matrixWorldAutoUpdate).toBe(false)
        expect(batched.visible).toBe(false)
        throw new Error('probe failed')
      }),
    ).toThrow('probe failed')
    expect(scene.matrixWorldAutoUpdate).toBe(true)
    expect(batched.visible).toBe(true)

    // When layoutRevision changed since last walk, still freezes and updates once without stale colorIdle hiding
    const orphanParent = new Group()
    const orphanChild = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    orphanParent.position.z = 5
    orphanParent.add(orphanChild)
    scene.add(orphanParent)
    withFrozenSceneMatrices(scene, () => {
      expect(scene.matrixWorldAutoUpdate).toBe(false)
      expect(batched.visible).toBe(true)
      expect(orphanChild.matrixWorld.elements[14]).toBe(5)
    })
    expect(scene.matrixWorldAutoUpdate).toBe(true)
  } finally {
    dispose()
  }
})
