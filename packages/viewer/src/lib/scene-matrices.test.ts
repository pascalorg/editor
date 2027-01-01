import { expect, test } from 'bun:test'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  DirectionalLight,
  Group,
  InstancedMesh,
  LOD,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  PerspectiveCamera,
  Scene,
  Vector3,
} from 'three'
import { LayerPassIndex, withSuppressedLayoutRevision } from './layer-pass'
import { BATCHED_LAYER, SCENE_LAYER, SHADOW_ONLY_LAYER } from './layers'
import {
  getShadowSceneRevision,
  isSetAsideForRender,
  registerSunSweep,
  renderWithSceneMatrices,
  setMatrixPosed,
} from './scene-matrices'
import { hideFromScene, showInScene } from './scene-visibility'
import {
  readShadowCacheStats,
  readShadowLedger,
  requestShadowUpdate,
  resetShadowCacheStatsForTests,
} from './shadow-cache'
import { setInteriorHold } from './shadow-only'

function cachedScene() {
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
  const unregister = registerSunSweep(scene, sun, pipeline)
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
  return { scene, sun, draw, dispose, pipeline }
}

function caster(size = 1) {
  const mesh = new Mesh(new BoxGeometry(size, size, size), new MeshBasicMaterial())
  mesh.castShadow = true
  return mesh
}

test('static branches share depth checks and wake on direct local writes between safety walks', () => {
  const { scene, draw, dispose } = cachedScene()
  const branch = new Group()
  const nested = new Group()
  const automatic = caster()
  const manual = caster()
  manual.matrixAutoUpdate = false
  const material = automatic.material
  let visible = true
  let reads = 0
  Object.defineProperty(material, 'visible', {
    get() {
      reads++
      return visible
    },
  })
  for (let i = 0; i < 80; i++) {
    const copy = new Mesh(automatic.geometry, material)
    copy.castShadow = true
    nested.add(copy)
  }
  nested.add(automatic, manual)
  branch.add(nested)
  scene.add(branch)
  try {
    expect(draw()).toBe(true)
    reads = 0
    for (let i = 0; i < 12; i++) expect(draw()).toBe(false)
    expect(reads).toBeLessThanOrEqual(12)
    branch.position.x = 7
    expect(draw()).toBe(true)
    automatic.position.set(1, 0, 0)
    expect(draw()).toBe(true)
    expect(automatic.matrixWorld.elements[12]).toBe(8)
    nested.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2)
    expect(draw()).toBe(true)
    expect(automatic.matrixWorld.elements[13]).toBeCloseTo(1)
    nested.scale.x = 2
    expect(draw()).toBe(true)
    expect(automatic.matrixWorld.elements[13]).toBeCloseTo(2)
    manual.matrix.elements[12] = 4
    expect(draw()).toBe(true)
    expect(manual.matrixWorld.elements[13]).toBeCloseTo(8)
    nested.visible = false
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
    nested.visible = true
    expect(draw()).toBe(true)
    visible = false
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
    automatic.geometry.attributes.position!.needsUpdate = true
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
  } finally {
    dispose()
  }
})

test('idle and moving eyes keep depth across safety walks and linked visual replacements', () => {
  const { scene, draw, dispose } = cachedScene()
  const eye = new PerspectiveCamera()
  const root = new Group()
  const visual = new Group()
  visual.userData.linkedVisual = true
  const tier = () => new Group().add(caster(), caster())
  visual.add(tier())
  const wall = caster()
  root.add(visual, wall)
  scene.add(root, eye)
  try {
    expect(draw()).toBe(true)
    const revision = getShadowSceneRevision(scene)
    resetShadowCacheStatsForTests()
    for (let i = 0; i < 150; i++) {
      if (i >= 75) {
        eye.position.z += 0.1
        if (i % 10 === 0) visual.clear().add(tier())
        setInteriorHold(wall, i % 2 === 0)
      }
      expect(draw()).toBe(false)
    }
    expect(getShadowSceneRevision(scene)).toBe(revision)
    expect(readShadowCacheStats().invalidations).toBe(0)
    visual.children[0]!.position.y++
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
  } finally {
    dispose()
  }
})

test('a linked receiver reserves hidden slots before eye gates open, including across full walks', () => {
  const { scene, draw, dispose } = cachedScene()
  const mesh = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 2)
  mesh.receiveShadow = mesh.castShadow = true
  mesh.setMatrixAt(1, new Matrix4().makeTranslation(40, 0, 0))
  // TemplateSlots.bind publishes the full resident box before culling the dense prefix.
  mesh.computeBoundingBox()
  mesh.userData = { linkedTemplate: true, nodeBatch: true, batchVersion: 1, visibleSlices: 1 }
  mesh.count = 1
  scene.add(mesh)
  try {
    expect(draw()).toBe(true)
    resetShadowCacheStatsForTests()
    for (let i = 0; i < 75; i++) {
      mesh.count = mesh.userData.visibleSlices = i % 3
      mesh.visible = mesh.count > 0
      mesh.instanceMatrix.needsUpdate = true
      draw()
    }
    expect(readShadowLedger()).toEqual([])
    expect(mesh.boundingBox!.max.x).toBeGreaterThan(40)
    mesh.userData.batchVersion++
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
  } finally {
    mesh.dispose()
    dispose()
  }
})

test('a 5 s, 15 m walk with linked gates, real LOD swaps and interior holds expands depth once', () => {
  const { scene, sun, draw, dispose, pipeline } = cachedScene()
  const eye = new PerspectiveCamera()
  const floor = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  floor.receiveShadow = true
  const furniture = new Group()
  furniture.userData.linkedFurnitureProxy = true
  const lod = new LOD()
  const detail = caster(0.3)
  lod.addLevel(detail, 0)
  lod.addLevel(caster(0.2), 8)
  furniture.add(lod)
  const chair = caster(0.75)
  const batch = new BatchedMesh(2, 100, 100, new MeshBasicMaterial())
  batch.castShadow = true
  batch.userData.linkedTemplate = true
  const slot = batch.addInstance(batch.addGeometry(chair.geometry))
  const farBlocker = caster()
  farBlocker.position.set(15, 0, 2)
  scene.add(furniture, floor, chair, batch, farBlocker)
  try {
    expect(draw(() => expect(pipeline.isCulled(farBlocker, sun.shadow.camera)).toBe(true))).toBe(
      true,
    )
    const revision = getShadowSceneRevision(scene)
    resetShadowCacheStatsForTests()
    for (let frame = 1; frame <= 150; frame++) {
      eye.position.x = frame / 10
      eye.updateMatrixWorld()
      lod.update(eye)
      floor.position.copy(eye.position)
      furniture.visible = frame % 2 === 0
      batch.setVisibleAt(slot, furniture.visible)
      setInteriorHold(chair, !furniture.visible)
      draw(() => {
        if (sun.shadow.needsUpdate) {
          // A caster at the far end of the walk is already in the reserved depth.
          expect(pipeline.isCulled(farBlocker, sun.shadow.camera)).toBe(false)
        }
      })
    }
    expect(detail.visible).toBe(false)
    expect(getShadowSceneRevision(scene)).toBe(revision)
    expect(readShadowCacheStats().invalidations).toBeLessThanOrEqual(1)
    expect(readShadowLedger().at(-1)?.reasons).toEqual(['receiverCoverage'])
    floor.position.x = 34
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
    batch.setMatrixAt(slot, new Matrix4().makeTranslation(3, 0, 0))
    expect(draw()).toBe(true)
    furniture.position.y++
    expect(draw()).toBe(true)
    furniture.remove(lod)
    expect(draw()).toBe(true)
    furniture.add(lod)
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
  } finally {
    dispose()
    batch.dispose()
  }
})

test('tiny decor skips only the sun camera, with structural, unknown and scaled geometry protected', () => {
  const { scene, sun, pipeline, draw, dispose } = cachedScene()
  const eye = new PerspectiveCamera()
  const floor = new Mesh(new BoxGeometry(10, 10, 0.1))
  floor.receiveShadow = true
  const tiny = caster(0.3)
  tiny.userData.interiorDecor = true
  const structural = caster(0.2)
  structural.userData.interiorDecor = structural.userData.structural = true
  const unknown = caster(0.1)
  const enlarged = caster(0.15)
  enlarged.scale.y = 4
  const transverse = new Group()
  transverse.userData.transversal = true
  const part = caster(0.1)
  part.userData.interiorDecor = true
  transverse.add(part)
  const furniture = new Group()
  furniture.userData.linkedFurnitureProxy = true
  furniture.add(enlarged, tiny)
  scene.add(furniture, structural, unknown, transverse, floor)
  const before = pipeline.isCulled
  try {
    expect(() =>
      draw(() => {
        expect(pipeline.isCulled(tiny, sun.shadow.camera)).toBe(true)
        expect(pipeline.isCulled(tiny, eye)).toBe(false)
        expect(tiny.castShadow).toBe(true)
        for (const mesh of [structural, unknown, enlarged, part])
          expect(pipeline.isCulled(mesh, sun.shadow.camera)).toBe(false)
        throw new Error('incomplete depth')
      }),
    ).toThrow('incomplete depth')
    expect(pipeline.isCulled).toBe(before)
    expect(tiny.castShadow).toBe(true)
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
  } finally {
    dispose()
  }
})

test('posed matrices run once even on shadow frames, with direct writes and edits visible immediately', () => {
  const { scene, draw, dispose } = cachedScene()
  const parent = new Group()
  const group = new Group()
  const shadow = caster()
  shadow.layers.set(SHADOW_ONLY_LAYER)
  const mesh = caster()
  group.add(shadow)
  parent.add(group, mesh)
  scene.add(parent)
  let calls = 0
  const compose = mesh.updateMatrix.bind(mesh)
  mesh.updateMatrix = () => {
    calls++
    compose()
  }
  try {
    draw()
    for (let i = 0; i < 75; i++) expect(draw()).toBe(false)
    expect(calls).toBe(1)
    setMatrixPosed(mesh, true)
    expect(draw()).toBe(true)
    expect(calls).toBe(2)
    setMatrixPosed(mesh, false)
    expect(draw()).toBe(true)
    expect(draw(() => expect(isSetAsideForRender(group)).toBe(true))).toBe(false)
    parent.position.set(2, 1, 0)
    shadow.position.set(1, 0, 0)
    shadow.pivot = new Vector3(1, 0, 0)
    shadow.scale.x = 2
    expect(draw(() => expect(isSetAsideForRender(group)).toBe(false))).toBe(true)
    expect(new Vector3().setFromMatrixPosition(shadow.matrixWorld).toArray()).toEqual([2, 1, 0])
    shadow.matrixAutoUpdate = false
    shadow.matrix.makeTranslation(4, 3, 2)
    expect(draw()).toBe(true)
    expect(new Vector3().setFromMatrixPosition(shadow.matrixWorld).toArray()).toEqual([6, 4, 2])
    shadow.geometry.attributes.position!.needsUpdate = true
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
    group.remove(shadow)
    expect(draw()).toBe(true)
    group.add(shadow)
    expect(draw()).toBe(true)
    parent.visible = false
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
  } finally {
    setMatrixPosed(mesh, false)
    dispose()
  }
})

test('independent scene caches resume batched branches on a layer change and restore after a throw', () => {
  const a = cachedScene()
  const b = cachedScene()
  const group = new Group()
  const child = caster()
  child.layers.set(BATCHED_LAYER)
  group.add(child)
  a.scene.add(group)
  try {
    a.draw()
    b.draw()
    expect(() =>
      a.draw(() => {
        expect(group.visible).toBe(false)
        expect(b.draw()).toBe(false)
        throw new Error('render')
      }),
    ).toThrow('render')
    expect(group.visible).toBe(true)
    expect(isSetAsideForRender(group)).toBe(false)
    child.position.y = 8
    child.layers.set(SCENE_LAYER)
    b.draw()
    expect(a.draw()).toBe(true)
    expect(child.matrixWorld.elements[13]).toBe(8)
    child.position.y = 9
    expect(a.draw()).toBe(true)
    expect(a.draw()).toBe(false)
    requestShadowUpdate('geometry')
    expect(b.draw()).toBe(true)
    expect(a.draw()).toBe(true)
  } finally {
    a.dispose()
    b.dispose()
  }
})

test('a direct move inside a dormant batch updates picking before the next safety walk', () => {
  const { scene, draw, dispose } = cachedScene()
  const source = caster()
  hideFromScene(source, 'batched')
  const group = new Group().add(new Group().add(source))
  scene.add(group)
  try {
    draw()
    expect(draw()).toBe(false)
    source.position.x = 5
    draw(() => {
      expect(group.visible).toBe(false)
      expect(source.matrixWorld.elements[12]).toBe(5)
    })
    for (let frame = 0; frame < 60; frame++) expect(draw()).toBe(false)
  } finally {
    dispose()
  }
})

test('manual world matrices propagate to descendants and invalidate depth in the same frame', () => {
  const { scene, draw, dispose } = cachedScene()
  const manual = new Group()
  manual.matrixWorldAutoUpdate = false
  const mesh = caster()
  manual.add(mesh)
  scene.add(manual)
  try {
    draw()
    expect(draw()).toBe(false)
    manual.matrixWorld.makeTranslation(7, 4, 1)
    expect(draw()).toBe(true)
    expect(mesh.matrixWorld.elements[12]).toBe(7)
    expect(draw()).toBe(false)
    manual.matrixWorldAutoUpdate = true
    expect(draw()).toBe(true)
    expect(mesh.matrixWorld.elements[12]).toBe(0)
  } finally {
    dispose()
  }
})

test('a neutral compiler page can populate an empty observed branch without a layout bump', () => {
  const { scene, draw, dispose } = cachedScene()
  const cell = new Group()
  const page = caster()
  page.userData.shadowNeutral = true
  page.position.x = 7
  scene.add(cell)
  try {
    draw()
    expect(draw(() => expect(cell.visible).toBe(false))).toBe(false)
    withSuppressedLayoutRevision(() => cell.add(page))
    expect(draw(() => expect(cell.visible).toBe(true))).toBe(false)
    expect(page.matrixWorld.elements[12]).toBe(7)
  } finally {
    dispose()
  }
})

test('a visual publication in a new compiler cell leaves depth cached until a real pose edit', () => {
  const { scene, draw, dispose } = cachedScene()
  const page = caster()
  page.userData = { compilerPage: true, shadowNeutral: true }
  const cell = new Group().add(page)
  cell.position.set(12, 0, 0)
  try {
    draw()
    scene.add(cell)
    expect(draw()).toBe(false)
    expect(page.matrixWorld.elements[12]).toBe(12)
    cell.position.x++
    expect(draw()).toBe(true)
    expect(page.matrixWorld.elements[12]).toBe(13)
    expect(draw()).toBe(false)
  } finally {
    dispose()
  }
})

test('Orbit across 10k meshes keeps unrelated batched branches idle through eye mask changes', () => {
  const { scene, draw, dispose } = cachedScene()
  const eye = new PerspectiveCamera()
  const geometry = new BoxGeometry()
  const material = new MeshBasicMaterial()
  const floors = Array.from({ length: 100 }, (_, floor) => {
    const group = new Group()
    for (let i = 0; i < 100; i++) {
      const mesh = new Mesh(geometry, material)
      mesh.castShadow = true
      if (floor < 80) hideFromScene(mesh, 'batched')
      group.add(mesh)
    }
    return group
  })
  const packed = floors[0]!.children[0]!
  const active = floors[99]!.children[0]!
  scene.add(eye, ...floors)
  let classifications = 0
  Object.defineProperty(material, 'visible', {
    get() {
      classifications++
      return true
    },
  })
  try {
    expect(draw()).toBe(true)
    const first = classifications
    expect(first).toBe(10_000)
    for (let frame = 1; frame <= 12; frame++) {
      eye.position.x = Math.cos(frame / 30) * 50
      eye.position.z = Math.sin(frame / 30) * 50
      eye.lookAt(0, 0, 0)
      setInteriorHold(active, frame % 2 === 1)
      expect(
        draw(() => {
          expect(floors[0]!.visible).toBe(false)
          expect(active.visible).toBe(frame % 2 === 0)
        }),
      ).toBe(false)
    }
    // Count depth checks instead of asserting a machine-dependent time in CI.
    expect(classifications - first).toBe(12 * 2000)
    packed.position.x = 7
    showInScene(packed, 'batched')
    expect(draw(() => expect(floors[0]!.visible).toBe(true))).toBe(true)
    expect(packed.matrixWorld.elements[12]).toBe(7)
    expect(draw()).toBe(false)
    active.position.y++
    expect(draw()).toBe(true)
    expect(draw()).toBe(false)
  } finally {
    dispose()
    geometry.dispose()
    material.dispose()
  }
})

test('linked furniture cluster gates reopen for a dirty shadow pass and restore after failure', () => {
  const { scene, sun, pipeline, draw, dispose } = cachedScene()
  const level = new Group()
  const proxy = new Group()
  const furniture = new Group()
  const cluster = new Group()
  const chair = caster()
  proxy.userData.linkedLevelProxy = furniture.userData.linkedFurnitureProxy = true
  scene.add(level)
  level.add(proxy)
  proxy.add(furniture)
  furniture.add(cluster)
  cluster.add(chair)
  const gates = new WeakMap<Object3D, (visible: boolean) => void>()
  const unregister = registerSunSweep(scene, sun, pipeline, gates)
  const before = scene.onBeforeRender
  const after = scene.onAfterRender
  const shadowPass = [null, scene, sun.shadow.camera] as unknown as Parameters<typeof before>
  try {
    expect(draw()).toBe(true)
    gates.set(level, (show) => {
      cluster.visible = show
    })
    cluster.visible = false
    expect(draw()).toBe(false)
    chair.position.x++
    expect(
      draw(() => {
        expect(cluster.visible).toBe(false)
        scene.onBeforeRender(...shadowPass)
        expect(cluster.visible).toBe(true)
        scene.onAfterRender(...shadowPass)
        expect(cluster.visible).toBe(false)
      }),
    ).toBe(true)
    expect(draw()).toBe(false)
    chair.visible = false
    expect(draw()).toBe(true)
    chair.position.z++
    expect(() =>
      draw(() => {
        scene.onBeforeRender(...shadowPass)
        expect(cluster.visible).toBe(true)
        expect(chair.visible).toBe(false)
        throw new Error('device lost')
      }),
    ).toThrow('device lost')
    expect(cluster.visible).toBe(false)
    expect(scene.onBeforeRender).toBe(before)
    expect(scene.onAfterRender).toBe(after)
    expect(draw()).toBe(true) // Retry the failed depth submission.
    gates.delete(level)
    cluster.visible = true
    expect(draw()).toBe(false)
    cluster.visible = false
    expect(draw()).toBe(true)
    level.visible = false
    expect(draw()).toBe(true)
  } finally {
    unregister()
    dispose()
  }
})

test('a late building fit reserves the site and airspace through Walk and Drone', () => {
  const { scene, sun, pipeline, draw, dispose } = cachedScene()
  const building = new Box3()
  const unregister = registerSunSweep(scene, sun, pipeline, undefined, building)
  const receiver = new Mesh(new BoxGeometry())
  receiver.receiveShadow = true
  const wall = caster()
  wall.position.x = 40
  scene.add(receiver, wall)
  try {
    expect(draw(() => expect(pipeline.isCulled(wall, sun.shadow.camera)).toBe(false))).toBe(true)
    building.min.set(-55, 0, -55)
    building.max.set(55, 320, 55)
    expect(draw(() => expect(pipeline.isCulled(wall, sun.shadow.camera)).toBe(false))).toBe(true)
    resetShadowCacheStatsForTests()
    for (let frame = 0; frame < 300; frame++) {
      const t = frame / 299
      receiver.position.set(t * 340 - 170, t < 0.5 ? 2 : (t - 0.5) * 840, t * 240 - 120)
      expect(draw()).toBe(false)
    }
    expect(readShadowCacheStats().invalidations).toBe(0)
    receiver.position.x = 900
    expect(draw()).toBe(true)
    expect(readShadowLedger().at(-1)?.reasons).toEqual(['receiverCoverage'])
    expect(draw()).toBe(false)
  } finally {
    unregister()
    dispose()
  }
})

test.each(['merged', 'instanced'])(
  '%s node batch eye masks and outline handoffs preserve depth until the authored batch changes',
  (kind) => {
    const { scene, draw, dispose } = cachedScene()
    const source = caster()
    source.userData.pascalItemMaterialCapture = true
    const batch =
      kind === 'merged'
        ? caster()
        : new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 2)
    batch.castShadow = batch.receiveShadow = true
    batch.userData = { nodeBatch: true, batchVersion: 1, visibleSlices: 2 }
    const show = (count: number) => {
      batch.userData.visibleSlices = count
      batch.visible = count > 0
      if (batch instanceof InstancedMesh) {
        batch.count = count
        batch.instanceMatrix.needsUpdate = true
      } else batch.geometry.index!.needsUpdate = true
      if (count === 2) hideFromScene(source, 'batched')
      else showInScene(source, 'batched')
      source.visible = count !== 2
    }
    scene.add(source, batch)
    show(2)
    try {
      expect(draw()).toBe(true)
      resetShadowCacheStatsForTests()
      for (let i = 0; i < 80; i++) {
        show(i % 3)
        expect(draw()).toBe(false)
      }
      expect(readShadowCacheStats().invalidations).toBe(0)
      batch.userData.batchVersion++
      expect(draw()).toBe(true)
      expect(draw()).toBe(false)
      source.position.x++
      expect(draw()).toBe(true)
      expect(draw()).toBe(false)
      batch.geometry.attributes.position!.needsUpdate = true
      expect(draw()).toBe(true)
    } finally {
      dispose()
    }
  },
)

test('shadowPending hides SHADOW_ONLY_LAYER and empty linkedTemplate casters during beauty pass, restores for nested shadow pass, and cleans up on throw', () => {
  const { scene, sun, draw, dispose } = cachedScene()
  const beautyCamera = new PerspectiveCamera()
  const shadowOnlyGroup = new Group()
  const shadowOnlyMesh = caster()
  shadowOnlyMesh.layers.set(SHADOW_ONLY_LAYER)
  shadowOnlyGroup.add(shadowOnlyMesh)

  const linkedTemplate = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 2)
  linkedTemplate.castShadow = true
  linkedTemplate.layers.set(SCENE_LAYER)
  linkedTemplate.userData = {
    linkedTemplate: true,
    nodeBatch: true,
    batchVersion: 0,
    visibleSlices: 0,
  }
  linkedTemplate.count = 0

  scene.add(shadowOnlyGroup, linkedTemplate)
  const beautyPass = [null, scene, beautyCamera] as unknown as Parameters<
    typeof scene.onBeforeRender
  >
  const shadowPass = [null, scene, sun.shadow.camera] as unknown as Parameters<
    typeof scene.onBeforeRender
  >
  try {
    // Frame 1 (shadowPending === true): beauty pass hides shadowOnlyGroup & empty linkedTemplate, nested shadow pass restores them.
    expect(
      draw(() => {
        expect(shadowOnlyGroup.visible).toBe(true)
        expect(linkedTemplate.visible).toBe(true)
        scene.onBeforeRender(...beautyPass)
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(true)
        expect(linkedTemplate.visible).toBe(false)
        expect(isSetAsideForRender(linkedTemplate)).toBe(true)

        scene.onBeforeRender(...shadowPass)
        expect(shadowOnlyGroup.visible).toBe(true)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(false)
        expect(linkedTemplate.visible).toBe(true)
        expect(isSetAsideForRender(linkedTemplate)).toBe(false)

        scene.onAfterRender(...shadowPass)
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(true)
        expect(linkedTemplate.visible).toBe(false)
        expect(isSetAsideForRender(linkedTemplate)).toBe(true)

        scene.onAfterRender(...beautyPass)
        expect(shadowOnlyGroup.visible).toBe(true)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(false)
        expect(linkedTemplate.visible).toBe(true)
        expect(isSetAsideForRender(linkedTemplate)).toBe(false)
      }),
    ).toBe(true)

    // Probe / post-render restores both completely.
    expect(shadowOnlyGroup.visible).toBe(true)
    expect(linkedTemplate.visible).toBe(true)

    // Throwing inside nested beauty+shadow restores visibility cleanly.
    shadowOnlyMesh.position.x += 1
    expect(() =>
      draw(() => {
        scene.onBeforeRender(...beautyPass)
        scene.onBeforeRender(...shadowPass)
        throw new Error('shadow aborted')
      }),
    ).toThrow('shadow aborted')
    expect(shadowOnlyGroup.visible).toBe(true)
    expect(isSetAsideForRender(shadowOnlyGroup)).toBe(false)
    expect(linkedTemplate.visible).toBe(true)
    expect(isSetAsideForRender(linkedTemplate)).toBe(false)

    // Flipping linkedTemplate visibleSlices > 0 without layoutRevision bump makes it immediately visible in beauty pass.
    expect(draw()).toBe(true)
    linkedTemplate.userData.visibleSlices = 1
    linkedTemplate.count = 1
    expect(
      draw(() => {
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(linkedTemplate.visible).toBe(true)
      }),
    ).toBe(false)

    // Stale visibleSlices=0 with count > 0 must NOT be pruned as an empty linked template.
    linkedTemplate.userData.visibleSlices = 0
    expect(
      draw(() => {
        scene.onBeforeRender(...beautyPass)
        expect(linkedTemplate.visible).toBe(true)
        scene.onAfterRender(...beautyPass)
      }),
    ).toBe(false)

    // Restore empty count=0 for depth-3 nesting and cached-frame pass tests.
    linkedTemplate.count = 0
    expect(draw()).toBe(false)

    // Depth-3 nesting (Beauty -> second color camera -> Shadow) restores casters for shadow pass and re-hides on unwind.
    const secondColorCamera = new PerspectiveCamera()
    const secondColorPass = [null, scene, secondColorCamera] as unknown as Parameters<
      typeof scene.onBeforeRender
    >
    shadowOnlyMesh.position.x += 1
    expect(
      draw(() => {
        scene.onBeforeRender(...beautyPass)
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(linkedTemplate.visible).toBe(false)

        scene.onBeforeRender(...secondColorPass)
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(linkedTemplate.visible).toBe(false)

        scene.onBeforeRender(...shadowPass)
        expect(shadowOnlyGroup.visible).toBe(true)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(false)
        expect(linkedTemplate.visible).toBe(true)
        expect(isSetAsideForRender(linkedTemplate)).toBe(false)

        scene.onAfterRender(...shadowPass)
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(true)
        expect(linkedTemplate.visible).toBe(false)
        expect(isSetAsideForRender(linkedTemplate)).toBe(true)

        scene.onAfterRender(...secondColorPass)
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(linkedTemplate.visible).toBe(false)

        scene.onAfterRender(...beautyPass)
        expect(shadowOnlyGroup.visible).toBe(true)
        expect(linkedTemplate.visible).toBe(true)
      }),
    ).toBe(true)

    // Cached frame (!shadowPending): shadowOnlyGroup starts hidden in color pass, yet restores for explicit SHADOW_ONLY_LAYER pass.
    const explicitShadowCamera = new PerspectiveCamera()
    explicitShadowCamera.layers.set(SHADOW_ONLY_LAYER)
    const explicitShadowPass = [null, scene, explicitShadowCamera] as unknown as Parameters<
      typeof scene.onBeforeRender
    >
    expect(
      draw(() => {
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(true)
        scene.onBeforeRender(...beautyPass)
        expect(shadowOnlyGroup.visible).toBe(false)
        scene.onBeforeRender(...explicitShadowPass)
        expect(shadowOnlyGroup.visible).toBe(true)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(false)
        scene.onAfterRender(...explicitShadowPass)
        expect(shadowOnlyGroup.visible).toBe(false)
        expect(isSetAsideForRender(shadowOnlyGroup)).toBe(true)
        scene.onAfterRender(...beautyPass)
        expect(shadowOnlyGroup.visible).toBe(false)
      }),
    ).toBe(false)
    expect(shadowOnlyGroup.visible).toBe(true)
    expect(isSetAsideForRender(shadowOnlyGroup)).toBe(false)
  } finally {
    linkedTemplate.geometry.dispose()
    ;(linkedTemplate.material as MeshBasicMaterial).dispose()
    dispose()
  }
})

test('throwing linked gate close restores matrixWorldAutoUpdate, visibility, and setAside state', () => {
  const { scene, sun, pipeline, draw, dispose } = cachedScene()
  const beautyCamera = new PerspectiveCamera()
  const shadowOnlyGroup = new Group()
  const shadowOnlyMesh = caster()
  shadowOnlyMesh.layers.set(SHADOW_ONLY_LAYER)
  shadowOnlyGroup.add(shadowOnlyMesh)

  const level = new Group()
  const proxy = new Group()
  const furniture = new Group()
  const cluster = new Group()
  const chair = caster()
  proxy.userData.linkedLevelProxy = furniture.userData.linkedFurnitureProxy = true
  level.add(proxy)
  proxy.add(furniture)
  furniture.add(cluster)
  cluster.add(chair)
  scene.add(shadowOnlyGroup, level)

  const gates = new WeakMap<Object3D, (visible: boolean) => void>()
  const unregister = registerSunSweep(scene, sun, pipeline, gates)
  const beautyPass = [null, scene, beautyCamera] as unknown as Parameters<
    typeof scene.onBeforeRender
  >
  const shadowPass = [null, scene, sun.shadow.camera] as unknown as Parameters<
    typeof scene.onBeforeRender
  >
  let throwOnClose = false
  try {
    expect(draw()).toBe(true)
    gates.set(level, (show) => {
      if (!show && throwOnClose) throw new Error('gate close failed')
      cluster.visible = show
    })
    cluster.visible = false
    expect(draw()).toBe(false)

    chair.position.x += 1
    throwOnClose = true
    expect(() =>
      draw(() => {
        scene.onBeforeRender(...beautyPass)
        scene.onBeforeRender(...shadowPass)
        expect(shadowOnlyGroup.visible).toBe(true)
        scene.onAfterRender(...shadowPass)
      }),
    ).toThrow('gate close failed')
    expect(scene.matrixWorldAutoUpdate).toBe(true)
    expect(shadowOnlyGroup.visible).toBe(true)
    expect(isSetAsideForRender(shadowOnlyGroup)).toBe(false)
  } finally {
    unregister()
    dispose()
  }
})
