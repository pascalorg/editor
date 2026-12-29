import { afterEach, describe, expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  DirectionalLight,
  FrontSide,
  Group,
  InstancedMesh,
  LOD,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  PerspectiveCamera,
  PointLight,
  Scene,
  SpotLight,
} from 'three'
import { setExpAbFlagsForTests } from './daylight/exp-ab-flags'
import { LayerPassIndex } from './layer-pass'
import { BATCHED_LAYER, OVERLAY_LAYER, SHADOW_ONLY_LAYER, ZONE_LAYER } from './layers'
import {
  isSetAsideForRender,
  registerSunSweep,
  renderWithSceneMatrices,
  setShadowImpactBound,
} from './scene-matrices'
import {
  clearShadowPendingWork,
  materialDepthPolicy,
  readShadowCacheStats,
  readShadowLedger,
  requestShadowUpdate,
  resetShadowCacheStatsForTests,
  SHADOW_SETTLE_FRAMES,
  setShadowOwner,
  stageShadowInputs,
  withCompilerShadowSource,
} from './shadow-cache'

afterEach(() => {
  setExpAbFlagsForTests(null)
  resetShadowCacheStatsForTests()
  clearShadowPendingWork()
})

function box(castShadow: boolean, x = 0) {
  const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  mesh.castShadow = castShadow
  mesh.position.x = x
  return mesh
}
const casterAt = (x: number) => box(true, x)

/** A light whose shadow is drawn on request only, above the casters around `x`. */
function cached<L extends DirectionalLight | PointLight | SpotLight>(
  light: L,
  x = 0,
  y = 4,
  z = 0,
) {
  light.castShadow = true
  light.shadow.autoUpdate = false
  light.position.set(x, y, z)
  if (light instanceof SpotLight) light.target.position.set(x, 0, 0)
  return light
}
const cachedSun = () => cached(new DirectionalLight(0xffffff, 1), 10, 20, 10)
const cachedSpot = (x: number, distance = 6) => cached(new SpotLight(0xffffff, 5, distance), x)
const cachedPoint = (x: number) => cached(new PointLight(0xffffff, 5, 6), x)

/** Lights these lights. A frame names the ones whose shadow it drew; the shadows start settled. */
function litFrames(
  scene: Scene,
  lights: Record<string, DirectionalLight | PointLight | SpotLight>,
  duringRender?: () => void,
) {
  for (const light of Object.values(lights)) {
    scene.add(light)
    if ('target' in light) scene.add(light.target)
  }
  const frame = () =>
    renderWithSceneMatrices(scene, () => {
      duringRender?.()
      const drawn = Object.keys(lights).filter((name) => lights[name]!.shadow.needsUpdate)
      for (const light of Object.values(lights)) light.shadow.needsUpdate = false
      return drawn
    })
  // An idle group is set aside only after a few still frames.
  for (let i = 0; i <= SHADOW_SETTLE_FRAMES + 2; i++) frame()
  return frame
}

function castingBatch(x: number) {
  const mesh = new BatchedMesh(4, 100, 100, new MeshBasicMaterial())
  mesh.castShadow = true
  const instance = mesh.addInstance(mesh.addGeometry(new BoxGeometry()))
  const moveTo = (next: number) =>
    void mesh.setMatrixAt(instance, new Matrix4().makeTranslation(next, 0, 0))
  moveTo(x)
  return { mesh, instance, moveTo }
}

function castingInstances(count: number) {
  const mesh = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), count)
  mesh.castShadow = true
  for (let i = 0; i < count; i++) mesh.setMatrixAt(i, new Matrix4().makeTranslation(30, i * 2, 0))
  const moveTo = (x: number) => {
    mesh.setMatrixAt(0, new Matrix4().makeTranslation(x, 0, 0))
    mesh.instanceMatrix.needsUpdate = true
  }
  return { mesh, moveTo }
}

const useLocalShadowCache = () => setExpAbFlagsForTests({ perf: true, localShadowCache: true })

/** A cached sun map; `frame()` reports whether it drew the map. */
function fixture() {
  const scene = new Scene()
  const sun = cachedSun()
  scene.add(sun, sun.target)
  const casters = Array.from({ length: 6 }, (_, index) => casterAt(index * 2))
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

  test('toggling visibility on non-shadow-casting display meshes or LOD levels does not invalidate shadows', () => {
    const { scene, frame } = fixture()
    const nonCaster = box(false)
    const near = box(false)
    const far = box(false)
    far.visible = false
    const lod = new LOD()
    lod.addLevel(near, 0)
    lod.addLevel(far, 20)
    const casterGroup = new Group().add(casterAt(0))
    scene.add(nonCaster, new Group().add(lod, casterAt(0)), casterGroup)

    // The first insertion of the two casters dirties shadows once.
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
    useLocalShadowCache()
    const scene = new Scene()
    const nearCaster = casterAt(1)
    const bridgeCaster = casterAt(1.5)
    const building = new Group().add(nearCaster, bridgeCaster)
    scene.add(building)
    const frame = litFrames(scene, {
      sun: cachedSun(),
      spotNear: cachedSpot(0),
      spotFar: cachedSpot(40),
    })
    resetShadowCacheStatsForTests()

    nearCaster.position.x = 2
    expect(frame()).toEqual(['sun', 'spotNear'])
    expect(readShadowCacheStats().localizedSkips).toBe(1)
    expect(frame()).toEqual([])

    // Leaving spotNear for spotFar redraws both: the old bounds and the new.
    bridgeCaster.position.x = 39
    expect(frame()).toEqual(['sun', 'spotNear', 'spotFar'])

    building.visible = false
    expect(frame()).toEqual(['sun', 'spotNear', 'spotFar'])
  })

  test('localized shadow cache invalidates all lights on parent caster hierarchy hide', () => {
    useLocalShadowCache()
    const scene = new Scene()
    const parentCaster = casterAt(0)
    parentCaster.add(casterAt(30))
    scene.add(parentCaster)
    const frame = litFrames(scene, {
      spotA: cachedSpot(0),
      spotB: cachedSpot(30),
      pointFar: cachedPoint(60),
    })
    expect(frame()).toEqual([])

    for (const visible of [false, true]) {
      parentCaster.visible = visible
      expect(frame()).toEqual(['spotA', 'spotB', 'pointFar'])
      expect(frame()).toEqual([])
    }
  })

  test('custom updateMatrixWorld subtrees that hold casters redraw every frame, in default and local mode', () => {
    class CustomGroup extends Group {
      override updateMatrixWorld(force?: boolean) {
        super.updateMatrixWorld(force)
      }
    }
    const animated = () => {
      const scene = new Scene()
      const caster = casterAt(0)
      scene.add(new CustomGroup().add(caster))
      return {
        caster,
        frame: litFrames(scene, { spotA: cachedSpot(0), spotB: cachedSpot(30) }),
      }
    }

    // The subtree animates out of sight of the walk, so a stationary caster cannot be trusted.
    const byDefault = animated()
    expect(byDefault.frame()).toEqual(['spotA', 'spotB'])
    byDefault.caster.castShadow = false
    expect(byDefault.frame()).toEqual(['spotA', 'spotB'])
    expect(byDefault.frame()).toEqual([])

    // Local shadow cache mode conservatively invalidates while a custom updateMatrixWorld caster subtree is mounted.
    useLocalShadowCache()
    const local = animated()
    local.caster.position.x = 1.5
    expect(local.frame()).toEqual(['spotA', 'spotB'])
  })

  test('localized shadow cache invalidates real BatchedMesh and InstancedMesh per-instance updates', () => {
    useLocalShadowCache()
    const scene = new Scene()
    const caster = casterAt(0)
    const batch = castingBatch(30)
    const instanced = castingInstances(2)
    scene.add(caster, batch.mesh, instanced.mesh)
    const frame = litFrames(scene, { spotA: cachedSpot(0), spotB: cachedSpot(30) })
    expect(frame()).toEqual([])

    for (const change of [
      // An instance near spotB in the frame of an ordinary caster near spotA redraws both.
      () => {
        batch.moveTo(31)
        caster.position.x = 1
      },
      () => batch.moveTo(30.5),
      () => batch.mesh.setVisibleAt(batch.instance, false),
      () => {
        instanced.moveTo(31)
        caster.position.x = 1.5
      },
      () => {
        instanced.mesh.count = 1
      },
    ]) {
      change()
      expect(frame()).toEqual(['spotA', 'spotB'])
      expect(frame()).toEqual([])
    }
  })

  test('localized shadow cache hits distance=0 unbounded spots and skips finite-range distant lights', () => {
    useLocalShadowCache()
    const scene = new Scene()
    const caster = casterAt(0.5)
    scene.add(caster)
    const spotUnbounded = cachedSpot(30, 0)
    spotUnbounded.shadow.camera.far = 6
    const frame = litFrames(scene, {
      spotA: cachedSpot(0),
      spotB: cachedSpot(30),
      spotUnbounded,
      pointFar: cachedPoint(60),
    })
    expect(frame()).toEqual([])

    caster.position.x = 1
    expect(frame()).toEqual(['spotA', 'spotUnbounded'])
  })

  test('localized shadow cache detects SHADOW_ONLY_LAYER BatchedMesh and InstancedMesh updates under live LayerPassIndex', () => {
    useLocalShadowCache()
    const scene = new Scene()
    const layerIndex = new LayerPassIndex(scene, [ZONE_LAYER, OVERLAY_LAYER])
    try {
      const direct = castingBatch(30)
      const nestedBatch = castingBatch(30)
      const nestedInstanced = castingInstances(1)
      const moved = [direct, nestedBatch, nestedInstanced]
      for (const { mesh } of moved) mesh.layers.set(SHADOW_ONLY_LAYER)
      const idleGroup = new Group().add(new Group().add(nestedBatch.mesh), nestedInstanced.mesh)
      scene.add(direct.mesh, idleGroup)

      let aside: boolean[] = []
      const frame = litFrames(scene, { spotA: cachedSpot(0), spotB: cachedSpot(30) }, () => {
        aside = [direct.mesh, idleGroup].map((object) => isSetAsideForRender(object))
      })
      expect(frame()).toEqual([])
      expect(aside).toEqual([true, true])

      // An instance moved while its mesh is set aside is seen in the same frame, nested or not.
      for (const { moveTo } of moved) {
        moveTo(31)
        expect(frame()).toEqual(['spotA', 'spotB'])
        expect(frame()).toEqual([])
      }
    } finally {
      layerIndex.dispose()
    }
  })

  test('non-caster and shadowNeutral layer flips ignore layout revisions while real caster layer or castShadow flips invalidate', () => {
    const f = fixture()
    const layerIndex = new LayerPassIndex(f.scene, [ZONE_LAYER, OVERLAY_LAYER])
    const nonCaster = box(false)
    const neutralCaster = casterAt(0)
    neutralCaster.userData.shadowNeutral = true
    const realCaster = casterAt(0)
    f.scene.add(nonCaster, neutralCaster, realCaster)
    try {
      for (let i = 0; i <= SHADOW_SETTLE_FRAMES + 1; i++) f.frame()
      expect(f.frame()).toBe(false)

      // Toggling layer masks on non-casters or shadowNeutral meshes bumps layoutRevision without dirtying shadows.
      for (const mesh of [nonCaster, neutralCaster]) {
        for (const layer of [BATCHED_LAYER, 0]) {
          mesh.layers.set(layer)
          expect(f.frame()).toBe(false)
        }
      }

      for (const change of [
        () => realCaster.layers.set(BATCHED_LAYER),
        () => realCaster.layers.set(0),
        () => (realCaster.castShadow = false),
        () => (realCaster.castShadow = true),
      ]) {
        change()
        expect(f.frame()).toBe(true)
        expect(f.frame()).toBe(false)
      }
    } finally {
      layerIndex.dispose()
    }
  })

  test('replacing a caster with a distant previously-seen caster on the same parent invalidates both lights and skips unrelated lights', () => {
    useLocalShadowCache()
    const scene = new Scene()
    const casterA = casterAt(0)
    const casterB = casterAt(30)
    const parent = new Group().add(casterA, casterB)
    scene.add(parent)
    // Both casters settle on `parent`, so both carry memoized parent & bounds.
    const frame = litFrames(scene, {
      sun: cachedSun(),
      spotA: cachedSpot(0),
      spotB: cachedSpot(30),
      spotFar: cachedSpot(90),
    })
    parent.remove(casterB)
    expect(frame()).toEqual(['sun', 'spotB'])
    expect(frame()).toEqual([])

    // Swap in one frame: remove casterA and re-add previously-seen casterB onto the exact same parent
    // (total caster count stays 1, casterB's parent/TRS/geometry match its memo).
    parent.remove(casterA)
    parent.add(casterB)
    expect(frame()).toEqual(['sun', 'spotA', 'spotB'])
    expect(frame()).toEqual([])
  })
})

test('coalesces requests, retries failures, and preserves edits arriving during submission', () => {
  const { scene, sun, frame } = fixture()
  resetShadowCacheStatsForTests()
  requestShadowUpdate('geometry')
  requestShadowUpdate('material')
  expect(frame()).toBe(true)
  expect(frame()).toBe(false)
  expect(readShadowCacheStats()).toMatchObject({ requests: 2, invalidations: 1, renders: 1 })
  expect(readShadowLedger().at(-1)?.reasons).toContain('geometry')
  expect(readShadowLedger().at(-1)?.reasons).toContain('material')
  requestShadowUpdate('pose')
  expect(() =>
    renderWithSceneMatrices(scene, () => {
      sun.shadow.needsUpdate = false
      throw new Error('incomplete')
    }),
  ).toThrow('incomplete')
  expect(readShadowCacheStats()).toMatchObject({ renders: 1, failures: 1 })
  expect(frame()).toBe(true)
  expect(frame()).toBe(false)
  requestShadowUpdate()
  renderWithSceneMatrices(scene, () => {
    requestShadowUpdate('material')
    sun.shadow.needsUpdate = false
  })
  expect(frame()).toBe(true)
  expect(frame()).toBe(false)
  expect(readShadowLedger().at(-1)?.reasons).toContain('material')
})

test('paused and reassigned slots cannot borrow an unrelated map at an identical pose', () => {
  const { sun, frame, casters } = fixture()
  sun.intensity = 0
  casters[0]!.position.x += 1
  expect(frame()).toBe(false)
  sun.intensity = 1
  expect(frame()).toBe(true)
  expect(frame()).toBe(false)
  setShadowOwner(sun, 'a')
  expect(frame()).toBe(true)
  setShadowOwner(sun, 'a')
  expect(frame()).toBe(false)
  setShadowOwner(sun, 'b')
  expect(frame()).toBe(true)
  expect(readShadowLedger().at(-1)?.reasons).toContain('assignmentGeneration')
})

test('sweep only culls the sun pass and restores the pipeline on a throwing draw; new receivers expand coverage', () => {
  const { scene, sun, casters, eye, frame } = fixture()
  const receiver = casters[0]!
  receiver.receiveShadow = true
  sun.position.set(0, 0, 10)
  const blocker = casters[1]!
  blocker.position.set(0, 0, 5)
  const side = casters[2]!
  const original = (_object: Object3D, _camera: unknown) => false
  const pipeline = { isCulled: original }
  const remove = registerSunSweep(scene, sun, pipeline)
  try {
    expect(() =>
      renderWithSceneMatrices(scene, () => {
        expect(pipeline.isCulled(blocker, sun.shadow.camera)).toBe(false)
        expect(pipeline.isCulled(side, sun.shadow.camera)).toBe(true)
        expect(pipeline.isCulled(side, eye)).toBe(false)
        throw new Error('probe')
      }),
    ).toThrow('probe')
    expect(pipeline.isCulled).toBe(original)
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    const floor = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    floor.receiveShadow = true
    floor.position.set(4, 0, -1)
    scene.add(floor)
    renderWithSceneMatrices(scene, () => {
      expect(sun.shadow.needsUpdate).toBe(true)
      expect(pipeline.isCulled(side, sun.shadow.camera)).toBe(false)
      sun.shadow.needsUpdate = false
    })
    expect(frame()).toBe(false)
  } finally {
    remove()
  }
})

test('instanced receiver coverage survives registration and subpixel pruning requires a certified screen bound', () => {
  const { scene, sun, casters } = fixture()
  sun.position.set(0, 0, 10)
  const receiver = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 1)
  receiver.receiveShadow = true
  scene.add(receiver)
  const caster = casters[0]!
  caster.position.z = 3
  caster.scale.setScalar(0.005)
  const side = casters[2]!
  const pipeline = { isCulled: (_object: Object3D, _camera: unknown) => false }
  const remove = registerSunSweep(scene, sun, pipeline)
  const draw = (subpixel: boolean, outside = true) =>
    renderWithSceneMatrices(scene, () => {
      expect(sun.shadow.needsUpdate).toBe(true)
      expect(pipeline.isCulled(caster, sun.shadow.camera)).toBe(subpixel)
      expect(pipeline.isCulled(side, sun.shadow.camera)).toBe(outside)
      sun.shadow.needsUpdate = false
    })
  try {
    draw(false)
    setShadowImpactBound(caster, 0.3)
    draw(true)
    setShadowImpactBound(caster, 0.8)
    draw(true)
    setShadowImpactBound(caster, 1)
    draw(false)
    caster.material.alphaTest = 0.1
    setShadowImpactBound(caster, 0.01)
    draw(false)
    receiver.setMatrixAt(0, new Matrix4().makeTranslation(4, 0, 0))
    receiver.instanceMatrix.needsUpdate = true
    draw(false, false)
  } finally {
    remove()
  }
})

test('re-enabling a light after edits, alpha cutouts, and a lost depth target refresh once each', () => {
  const { sun, frame, casters } = fixture()
  sun.castShadow = false
  casters[0]!.rotation.y += 0.1
  expect(frame()).toBe(false)
  sun.castShadow = true
  expect(frame()).toBe(true)
  expect(frame()).toBe(false)
  casters[0]!.material.color.set(0x889999)
  expect(frame()).toBe(false)
  casters[0]!.material.alphaTest = 0.1
  expect(frame()).toBe(true)
  expect(readShadowLedger().at(-1)?.reasons).toContain('material')
  expect(frame()).toBe(false)
  sun.shadow.map = {} as NonNullable<typeof sun.shadow.map>
  expect(frame()).toBe(true)
  sun.shadow.map = null
  expect(frame()).toBe(true)
  expect(readShadowLedger().at(-1)?.reasons).toContain('deviceGeneration')
  expect(frame()).toBe(false)
})

test('the request ledger distinguishes authored edits from internal and legacy calls', () => {
  const { frame } = fixture()
  resetShadowCacheStatsForTests()
  expect(() =>
    withCompilerShadowSource('document', () => {
      requestShadowUpdate()
      withCompilerShadowSource('presentation', () => requestShadowUpdate())
      withCompilerShadowSource('hydration', () => requestShadowUpdate())
      withCompilerShadowSource('storey', () => requestShadowUpdate())
      requestShadowUpdate('toggle')
      requestShadowUpdate()
      throw new Error('interrupted')
    }),
  ).toThrow('interrupted')
  requestShadowUpdate()
  expect(readShadowLedger().map(({ source, reasons }) => [source, ...reasons])).toEqual([
    ['document', 'edit'],
    ['presentation', 'casterContentGeneration'],
    ['hydration', 'geometry'],
    ['storey', 'pose'],
    ['explicit', 'toggle'],
    ['document', 'edit'],
    ['unspecified', 'edit'],
  ])
  expect(frame()).toBe(true)
  expect(frame()).toBe(false)
  expect(readShadowCacheStats().invalidations).toBe(1)
})

test('one mark attributes simultaneous edits and preserves dormant room damage until reactivation', () => {
  const { scene, sun, casters } = fixture()
  const spot = new SpotLight()
  spot.name = 'Daylight.RoomShadow'
  spot.castShadow = true
  spot.shadow.autoUpdate = false
  scene.add(spot)
  const draw = () =>
    renderWithSceneMatrices(scene, () => {
      const result = [sun.shadow.needsUpdate, spot.shadow.needsUpdate]
      sun.shadow.needsUpdate = spot.shadow.needsUpdate = false
      return result
    })
  setShadowOwner(spot, 'lamp-a')
  expect(draw()).toEqual([false, true])
  resetShadowCacheStatsForTests()
  spot.intensity = 0
  casters[0]!.rotation.y = 0.5
  casters[1]!.visible = false
  expect(draw()).toEqual([true, false])
  expect(draw()).toEqual([false, false])
  const marks = readShadowLedger().filter((event) => event.phase === 'marked')
  expect(marks).toHaveLength(1)
  expect(marks[0]!.light).toBe(sun.uuid)
  expect(marks[0]!.reasons).toEqual(expect.arrayContaining(['pose', 'visibility']))
  spot.intensity = 1
  expect(draw()).toEqual([false, true])
  expect(draw()).toEqual([false, false])
  resetShadowCacheStatsForTests()
  for (let i = 0; i < 16; i++) {
    spot.intensity = i % 2
    expect(draw()).toEqual([false, false])
  }
  expect(readShadowLedger()).toHaveLength(0)
  setShadowOwner(spot, 'lamp-b')
  expect(draw()).toEqual([false, true])
  expect(readShadowLedger().at(-1)?.reasons).toEqual(['assignmentGeneration'])
})

test('late compile-phase geometryRevision bump deduplicates into a single shadow invalidation and render, while standalone bumps still invalidate', () => {
  const { sun, frame: draw } = fixture()
  let geoRev = 1
  const readGeoRev = () => geoRev

  // Frame 0: initial stage + draw
  stageShadowInputs(sun, undefined, 'clip', geoRev, readGeoRev)
  expect(draw()).toBe(true)
  expect(draw()).toBe(false)
  resetShadowCacheStatsForTests()

  // Frame 1: Lights update (priority 6) sees geoRev=1, then compile phase requests shadow & bumps geoRev -> 2.
  stageShadowInputs(sun, undefined, 'clip', geoRev, readGeoRev)
  withCompilerShadowSource('hydration', () => requestShadowUpdate())
  geoRev = 2
  expect(draw()).toBe(true)

  // Frame 2: Lights update sees geoRev=2 — already rendered in Frame 1, must NOT trigger a 2nd shadow pass.
  stageShadowInputs(sun, undefined, 'clip', geoRev, readGeoRev)
  expect(draw()).toBe(false)
  expect(readShadowCacheStats().invalidations).toBe(1)
  expect(readShadowCacheStats().renders).toBe(1)

  // Standalone geometryRevision bump without requestShadowUpdate still invalidates once.
  geoRev = 3
  stageShadowInputs(sun, undefined, 'clip', geoRev, readGeoRev)
  expect(draw()).toBe(true)
  expect(draw()).toBe(false)
  expect(readShadowCacheStats().invalidations).toBe(2)
  expect(readShadowCacheStats().renders).toBe(2)
})

test('materialDepthPolicy distinguishes implicit null shadowSide from explicit shadowSide equal to side', () => {
  const implicitFront = new MeshBasicMaterial({ side: FrontSide })
  const explicitFront = new MeshBasicMaterial({ side: FrontSide, shadowSide: FrontSide })
  expect(materialDepthPolicy(implicitFront, true)).not.toBe(
    materialDepthPolicy(explicitFront, true),
  )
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
  const caster = casterAt(0)
  scene.add(group)
  expect(frame()).toBe(false)
  group.add(caster)
  expect(frame()).toBe(true)
  expect(frame()).toBe(true)
  scene.remove(group)
  expect(frame()).toBe(true)
  expect(frame()).toBe(false)
})
