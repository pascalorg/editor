import { describe, expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  DirectionalLight,
  Group,
  InstancedMesh,
  LOD,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PointLight,
  Scene,
  SpotLight,
} from 'three'
import { setExpAbFlagsForTests } from './daylight/exp-ab-flags'
import { LayerPassIndex } from './layer-pass'
import { OVERLAY_LAYER, SHADOW_ONLY_LAYER, ZONE_LAYER } from './layers'
import { isSetAsideForRender, renderWithSceneMatrices } from './scene-matrices'
import {
  readShadowCacheStats,
  requestShadowUpdate,
  resetShadowCacheStatsForTests,
} from './shadow-cache'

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

  test.each([false, true])(
    'packed caster edits refresh cached shadows once (localized=%s)',
    (localized) => {
      setExpAbFlagsForTests({ perf: true, localShadowCache: localized })
      const { scene, casters, frame } = fixture()
      const index = new LayerPassIndex(scene, [ZONE_LAYER, OVERLAY_LAYER])
      try {
        for (const [i, layer] of [0, SHADOW_ONLY_LAYER].entries()) {
          const mesh = casters[i]!
          mesh.userData.batchVersion = 0
          mesh.layers.set(layer)
          frame()
          expect(frame()).toBe(false)

          mesh.geometry.translate(1, 0, 0)
          mesh.userData.batchVersion++
          expect(frame()).toBe(true)
          expect(frame()).toBe(false)

          // Hiding one packed slice changes only its indices, while the mesh stays visible.
          mesh.geometry.index!.array.fill(0, 0, 3)
          mesh.geometry.index!.needsUpdate = true
          mesh.userData.batchVersion++
          expect(frame()).toBe(true)
          expect(frame()).toBe(false)
        }
      } finally {
        index.dispose()
        setExpAbFlagsForTests(null)
      }
    },
  )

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

  test('toggling visibility on non-shadow-casting display meshes or LOD levels does not invalidate shadows', () => {
    const { scene, frame } = fixture()
    const nonCaster = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    nonCaster.castShadow = false
    const lod = new LOD()
    const near = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    const far = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    near.castShadow = false
    far.castShadow = false
    far.visible = false
    lod.addLevel(near, 0)
    lod.addLevel(far, 20)
    const lodShadow = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    lodShadow.castShadow = true
    const treeGroup = new Group().add(lod, lodShadow)
    const casterGroup = new Group().add(
      Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), { castShadow: true }),
    )
    scene.add(nonCaster, treeGroup, casterGroup)

    // Initial insertion of `lodShadow` and `casterGroup` dirties shadows once.
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)

    // Flipping visibility on non-casting display meshes and LOD levels must not redraw shadows.
    for (let step = 0; step < 6; step++) {
      nonCaster.visible = !nonCaster.visible
      near.visible = !near.visible
      far.visible = !near.visible
      expect(frame()).toBe(false)
    }

    // Flipping visibility on an ancestor of a real caster still invalidates once.
    casterGroup.visible = false
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
  })

  test('localized shadow invalidation skips disjoint SpotLights while redrawing old+new bounds and sun', () => {
    setExpAbFlagsForTests({ perf: true, localShadowCache: true })
    resetShadowCacheStatsForTests()
    try {
      const scene = new Scene()
      const sun = new DirectionalLight(0xffffff, 1)
      sun.castShadow = true
      sun.shadow.autoUpdate = false
      sun.position.set(10, 20, 10)

      const spotNear = new SpotLight(0xffffff, 5, 6)
      spotNear.castShadow = true
      spotNear.shadow.autoUpdate = false
      spotNear.position.set(0, 4, 0)
      spotNear.target.position.set(0, 0, 0)

      const spotFar = new SpotLight(0xffffff, 5, 6)
      spotFar.castShadow = true
      spotFar.shadow.autoUpdate = false
      spotFar.position.set(40, 4, 0)
      spotFar.target.position.set(40, 0, 0)

      scene.add(sun, sun.target, spotNear, spotNear.target, spotFar, spotFar.target)

      const nearCaster = Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), {
        castShadow: true,
      })
      nearCaster.position.set(1, 0, 0)
      const bridgeCaster = Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), {
        castShadow: true,
      })
      bridgeCaster.position.set(1.5, 0, 0)
      const building = new Group().add(nearCaster, bridgeCaster)
      scene.add(building)

      const drawFlags = () =>
        renderWithSceneMatrices(scene, () => {
          const out = {
            sun: sun.shadow.needsUpdate,
            spotNear: spotNear.shadow.needsUpdate,
            spotFar: spotFar.shadow.needsUpdate,
          }
          sun.shadow.needsUpdate = false
          spotNear.shadow.needsUpdate = false
          spotFar.shadow.needsUpdate = false
          return out
        })

      // Settle initial scene shadow draws
      drawFlags()
      resetShadowCacheStatsForTests()

      // Moving caster inside spotNear invalidates Sun + spotNear ONLY; spotFar stays cached
      nearCaster.position.x = 2
      const nearMove = drawFlags()
      expect(nearMove.sun).toBe(true)
      expect(nearMove.spotNear).toBe(true)
      expect(nearMove.spotFar).toBe(false)
      expect(readShadowCacheStats().localizedSkips).toBe(1)

      // Next frame stays cached everywhere
      expect(drawFlags()).toEqual({ sun: false, spotNear: false, spotFar: false })

      // Moving caster OUT of spotNear INTO spotFar invalidates BOTH spotNear (old bounds) and spotFar (new bounds)
      bridgeCaster.position.x = 39
      const crossMove = drawFlags()
      expect(crossMove.sun).toBe(true)
      expect(crossMove.spotNear).toBe(true)
      expect(crossMove.spotFar).toBe(true)

      // Group visibility toggle invalidates all lights safely
      building.visible = false
      const groupHide = drawFlags()
      expect(groupHide).toEqual({ sun: true, spotNear: true, spotFar: true })
    } finally {
      setExpAbFlagsForTests(null)
      resetShadowCacheStatsForTests()
    }
  })

  test('localized shadow cache invalidates all lights on parent caster hierarchy hide', () => {
    setExpAbFlagsForTests({ perf: true, localShadowCache: true })
    resetShadowCacheStatsForTests()
    try {
      const scene = new Scene()
      const spotA = new SpotLight(0xffffff, 5, 6)
      spotA.castShadow = true
      spotA.shadow.autoUpdate = false
      spotA.position.set(0, 4, 0)
      spotA.target.position.set(0, 0, 0)

      const spotB = new SpotLight(0xffffff, 5, 6)
      spotB.castShadow = true
      spotB.shadow.autoUpdate = false
      spotB.position.set(30, 4, 0)
      spotB.target.position.set(30, 0, 0)

      const pointFar = new PointLight(0xffffff, 5, 6)
      pointFar.castShadow = true
      pointFar.shadow.autoUpdate = false
      pointFar.position.set(60, 4, 0)

      const parentCaster = Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), {
        castShadow: true,
      })
      parentCaster.position.set(0, 0, 0)
      const childCaster = Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), {
        castShadow: true,
      })
      childCaster.position.set(30, 0, 0)
      parentCaster.add(childCaster)

      scene.add(spotA, spotA.target, spotB, spotB.target, pointFar, parentCaster)

      const step = () =>
        renderWithSceneMatrices(scene, () => {
          const out = {
            spotA: spotA.shadow.needsUpdate,
            spotB: spotB.shadow.needsUpdate,
            pointFar: pointFar.shadow.needsUpdate,
          }
          spotA.shadow.needsUpdate = false
          spotB.shadow.needsUpdate = false
          pointFar.shadow.needsUpdate = false
          return out
        })

      step()
      expect(step()).toEqual({ spotA: false, spotB: false, pointFar: false })

      parentCaster.visible = false
      expect(step()).toEqual({ spotA: true, spotB: true, pointFar: true })
      expect(step()).toEqual({ spotA: false, spotB: false, pointFar: false })

      parentCaster.visible = true
      expect(step()).toEqual({ spotA: true, spotB: true, pointFar: true })
      expect(step()).toEqual({ spotA: false, spotB: false, pointFar: false })
    } finally {
      setExpAbFlagsForTests(null)
      resetShadowCacheStatsForTests()
    }
  })

  test('custom updateMatrixWorld subtrees stay idle in default mode and invalidate safely in local mode', () => {
    class CustomGroup extends Group {
      override updateMatrixWorld(force?: boolean) {
        super.updateMatrixWorld(force)
      }
    }

    const setupScene = () => {
      const scene = new Scene()
      const spotA = new SpotLight(0xffffff, 5, 6)
      spotA.castShadow = true
      spotA.shadow.autoUpdate = false
      spotA.position.set(0, 4, 0)
      spotA.target.position.set(0, 0, 0)

      const spotB = new SpotLight(0xffffff, 5, 6)
      spotB.castShadow = true
      spotB.shadow.autoUpdate = false
      spotB.position.set(30, 4, 0)
      spotB.target.position.set(30, 0, 0)

      const customGroup = new CustomGroup()
      const customChild = Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), {
        castShadow: true,
      })
      customChild.position.set(0, 0, 0)
      customGroup.add(customChild)

      scene.add(spotA, spotA.target, spotB, spotB.target, customGroup)

      const step = () =>
        renderWithSceneMatrices(scene, () => {
          const out = {
            spotA: spotA.shadow.needsUpdate,
            spotB: spotB.shadow.needsUpdate,
          }
          spotA.shadow.needsUpdate = false
          spotB.shadow.needsUpdate = false
          return out
        })

      return { customChild, step }
    }

    try {
      // Default mode preserves HEAD behavior: stationary CustomGroup containing a caster settles idle.
      setExpAbFlagsForTests(null)
      const def = setupScene()
      def.step()
      expect(def.step()).toEqual({ spotA: false, spotB: false })

      // Local shadow cache mode conservatively invalidates while a custom updateMatrixWorld caster subtree is mounted.
      setExpAbFlagsForTests({ perf: true, localShadowCache: true })
      const local = setupScene()
      local.step()
      local.customChild.position.x = 1.5
      expect(local.step()).toEqual({ spotA: true, spotB: true })
    } finally {
      setExpAbFlagsForTests(null)
      resetShadowCacheStatsForTests()
    }
  })

  test('localized shadow cache invalidates real BatchedMesh and InstancedMesh per-instance updates', () => {
    setExpAbFlagsForTests({ perf: true, localShadowCache: true })
    resetShadowCacheStatsForTests()
    try {
      const scene = new Scene()
      const spotA = new SpotLight(0xffffff, 5, 6)
      spotA.castShadow = true
      spotA.shadow.autoUpdate = false
      spotA.position.set(0, 4, 0)
      spotA.target.position.set(0, 0, 0)

      const spotB = new SpotLight(0xffffff, 5, 6)
      spotB.castShadow = true
      spotB.shadow.autoUpdate = false
      spotB.position.set(30, 4, 0)
      spotB.target.position.set(30, 0, 0)

      const casterA = Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), {
        castShadow: true,
      })
      casterA.position.set(0, 0, 0)

      const batch = new BatchedMesh(4, 100, 100, new MeshBasicMaterial())
      batch.castShadow = true
      const geoId = batch.addGeometry(new BoxGeometry())
      const instanceId = batch.addInstance(geoId)
      batch.setMatrixAt(instanceId, new Matrix4().makeTranslation(30, 0, 0))

      const instanced = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 2)
      instanced.castShadow = true
      instanced.setMatrixAt(0, new Matrix4().makeTranslation(30, 0, 0))
      instanced.setMatrixAt(1, new Matrix4().makeTranslation(30, 2, 0))
      instanced.instanceMatrix.needsUpdate = true

      scene.add(spotA, spotA.target, spotB, spotB.target, casterA, batch, instanced)

      const step = () =>
        renderWithSceneMatrices(scene, () => {
          const out = {
            spotA: spotA.shadow.needsUpdate,
            spotB: spotB.shadow.needsUpdate,
          }
          spotA.shadow.needsUpdate = false
          spotB.shadow.needsUpdate = false
          return out
        })

      step()
      expect(step()).toEqual({ spotA: false, spotB: false })

      // Same-frame BatchedMesh.setMatrixAt near spotB + ordinary caster near spotA must invalidate BOTH.
      batch.setMatrixAt(instanceId, new Matrix4().makeTranslation(31, 0, 0))
      casterA.position.x = 1.0
      expect(step()).toEqual({ spotA: true, spotB: true })
      expect(step()).toEqual({ spotA: false, spotB: false })

      // Standalone BatchedMesh.setMatrixAt and setVisibleAt invalidate cached shadows cleanly.
      batch.setMatrixAt(instanceId, new Matrix4().makeTranslation(30.5, 0, 0))
      expect(step()).toEqual({ spotA: true, spotB: true })
      expect(step()).toEqual({ spotA: false, spotB: false })

      batch.setVisibleAt(instanceId, false)
      expect(step()).toEqual({ spotA: true, spotB: true })
      expect(step()).toEqual({ spotA: false, spotB: false })

      // Same-frame InstancedMesh.setMatrixAt near spotB + ordinary caster near spotA must invalidate BOTH.
      instanced.setMatrixAt(0, new Matrix4().makeTranslation(31, 0, 0))
      instanced.instanceMatrix.needsUpdate = true
      casterA.position.x = 1.5
      expect(step()).toEqual({ spotA: true, spotB: true })
      expect(step()).toEqual({ spotA: false, spotB: false })

      // InstancedMesh active instance count decrease invalidates cached shadows.
      instanced.count = 1
      expect(step()).toEqual({ spotA: true, spotB: true })
      expect(step()).toEqual({ spotA: false, spotB: false })
    } finally {
      setExpAbFlagsForTests(null)
      resetShadowCacheStatsForTests()
    }
  })

  test('localized shadow cache hits distance=0 unbounded spots and skips finite-range distant lights', () => {
    setExpAbFlagsForTests({ perf: true, localShadowCache: true })
    resetShadowCacheStatsForTests()
    try {
      const scene = new Scene()
      const spotA = new SpotLight(0xffffff, 5, 6)
      spotA.castShadow = true
      spotA.shadow.autoUpdate = false
      spotA.position.set(0, 4, 0)
      spotA.target.position.set(0, 0, 0)

      const spotB = new SpotLight(0xffffff, 5, 6)
      spotB.castShadow = true
      spotB.shadow.autoUpdate = false
      spotB.position.set(30, 4, 0)
      spotB.target.position.set(30, 0, 0)

      const spotUnbounded = new SpotLight(0xffffff, 5, 0)
      spotUnbounded.castShadow = true
      spotUnbounded.shadow.autoUpdate = false
      spotUnbounded.shadow.camera.far = 6
      spotUnbounded.position.set(30, 4, 0)
      spotUnbounded.target.position.set(30, 0, 0)

      const pointFar = new PointLight(0xffffff, 5, 6)
      pointFar.castShadow = true
      pointFar.shadow.autoUpdate = false
      pointFar.position.set(60, 4, 0)

      const leafCaster = Object.assign(new Mesh(new BoxGeometry(), new MeshBasicMaterial()), {
        castShadow: true,
      })
      leafCaster.position.set(0.5, 0, 0)

      scene.add(
        spotA,
        spotA.target,
        spotB,
        spotB.target,
        spotUnbounded,
        spotUnbounded.target,
        pointFar,
        leafCaster,
      )

      const step = () =>
        renderWithSceneMatrices(scene, () => {
          const out = {
            spotA: spotA.shadow.needsUpdate,
            spotB: spotB.shadow.needsUpdate,
            spotUnbounded: spotUnbounded.shadow.needsUpdate,
            pointFar: pointFar.shadow.needsUpdate,
          }
          spotA.shadow.needsUpdate = false
          spotB.shadow.needsUpdate = false
          spotUnbounded.shadow.needsUpdate = false
          pointFar.shadow.needsUpdate = false
          return out
        })

      step()
      expect(step()).toEqual({ spotA: false, spotB: false, spotUnbounded: false, pointFar: false })

      leafCaster.position.x = 1.0
      expect(step()).toEqual({ spotA: true, spotB: false, spotUnbounded: true, pointFar: false })
    } finally {
      setExpAbFlagsForTests(null)
      resetShadowCacheStatsForTests()
    }
  })

  test('localized shadow cache detects SHADOW_ONLY_LAYER BatchedMesh and InstancedMesh updates under live LayerPassIndex', () => {
    setExpAbFlagsForTests({ perf: true, localShadowCache: true })
    resetShadowCacheStatsForTests()
    const scene = new Scene()
    const layerIndex = new LayerPassIndex(scene, [ZONE_LAYER, OVERLAY_LAYER])
    try {
      const spotA = new SpotLight(0xffffff, 5, 6)
      spotA.castShadow = true
      spotA.shadow.autoUpdate = false
      spotA.position.set(0, 4, 0)
      spotA.target.position.set(0, 0, 0)

      const spotB = new SpotLight(0xffffff, 5, 6)
      spotB.castShadow = true
      spotB.shadow.autoUpdate = false
      spotB.position.set(30, 4, 0)
      spotB.target.position.set(30, 0, 0)

      const directBatch = new BatchedMesh(2, 100, 100, new MeshBasicMaterial())
      directBatch.castShadow = true
      directBatch.layers.set(SHADOW_ONLY_LAYER)
      const directGeo = directBatch.addGeometry(new BoxGeometry())
      const directInstance = directBatch.addInstance(directGeo)
      directBatch.setMatrixAt(directInstance, new Matrix4().makeTranslation(30, 0, 0))

      const idleGroup = new Group()
      const nestedGroup = new Group()
      const nestedBatch = new BatchedMesh(2, 100, 100, new MeshBasicMaterial())
      nestedBatch.castShadow = true
      nestedBatch.layers.set(SHADOW_ONLY_LAYER)
      const nestedGeo = nestedBatch.addGeometry(new BoxGeometry())
      const nestedInstance = nestedBatch.addInstance(nestedGeo)
      nestedBatch.setMatrixAt(nestedInstance, new Matrix4().makeTranslation(30, 0, 0))

      const nestedInstanced = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 1)
      nestedInstanced.castShadow = true
      nestedInstanced.layers.set(SHADOW_ONLY_LAYER)
      nestedInstanced.setMatrixAt(0, new Matrix4().makeTranslation(30, 0, 0))
      nestedInstanced.instanceMatrix.needsUpdate = true

      nestedGroup.add(nestedBatch)
      idleGroup.add(nestedGroup, nestedInstanced)

      scene.add(spotA, spotA.target, spotB, spotB.target, directBatch, idleGroup)

      let asideDirect = false
      let asideGroup = false
      const step = () =>
        renderWithSceneMatrices(scene, () => {
          asideDirect = isSetAsideForRender(directBatch)
          asideGroup = isSetAsideForRender(idleGroup)
          const out = {
            spotA: spotA.shadow.needsUpdate,
            spotB: spotB.shadow.needsUpdate,
          }
          spotA.shadow.needsUpdate = false
          spotB.shadow.needsUpdate = false
          return out
        })

      for (let i = 0; i < 6; i++) step()
      expect(step()).toEqual({ spotA: false, spotB: false })
      expect(asideDirect).toBe(true)
      expect(asideGroup).toBe(true)

      // Standalone SHADOW_ONLY_LAYER BatchedMesh instance move must invalidate immediately on the same frame.
      directBatch.setMatrixAt(directInstance, new Matrix4().makeTranslation(31, 0, 0))
      expect(step()).toEqual({ spotA: true, spotB: true })
      expect(step()).toEqual({ spotA: false, spotB: false })

      // Nested SHADOW_ONLY_LAYER BatchedMesh instance move under an idle group must invalidate immediately.
      nestedBatch.setMatrixAt(nestedInstance, new Matrix4().makeTranslation(31, 0, 0))
      expect(step()).toEqual({ spotA: true, spotB: true })
      expect(step()).toEqual({ spotA: false, spotB: false })

      // Nested SHADOW_ONLY_LAYER InstancedMesh instance move under an idle group must invalidate immediately.
      nestedInstanced.setMatrixAt(0, new Matrix4().makeTranslation(31, 0, 0))
      nestedInstanced.instanceMatrix.needsUpdate = true
      expect(step()).toEqual({ spotA: true, spotB: true })
      expect(step()).toEqual({ spotA: false, spotB: false })
    } finally {
      layerIndex.dispose()
      setExpAbFlagsForTests(null)
      resetShadowCacheStatsForTests()
    }
  })
})
