// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { describe, expect, test } from 'bun:test'
import { sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { SCENE_LAYER } from './layers'
import { attachOcclusionCuller, createOcclusionCuller } from './occlusion-culler'
import { renderWithSceneMatrices } from './scene-matrices'
import { hideFromScene } from './scene-visibility'

const opaque = new THREE.MeshStandardMaterial()

function owned(kind: string, mesh: THREE.Mesh, id = `${kind}_${mesh.id}`) {
  const owner = new THREE.Group()
  owner.userData = { kind, pascalId: id }
  owner.add(mesh)
  return owner
}

/** A 10×10 m wall at z = 0 between the camera (z = 10) and whatever stands behind it. */
function scene(wallMaterial: THREE.Material = opaque) {
  const root = new THREE.Group()
  const level = new THREE.Group()
  level.userData = { kind: 'level', pascalId: 'level_0' }
  root.add(level)
  const wall = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 0.2), wallMaterial)
  level.add(owned('wall', wall))
  const item = (x: number, z: number) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), opaque)
    mesh.position.set(x, 0, z)
    level.add(owned('item', mesh))
    return mesh
  }
  const camera = new THREE.PerspectiveCamera(60, 1.6, 0.1, 100)
  camera.position.set(0, 0, 10)
  camera.lookAt(0, 0, 0)
  const update = () => {
    root.updateMatrixWorld(true)
    camera.updateMatrixWorld()
  }
  return { root, level, wall, item, camera, update }
}

describe('occlusion culler', () => {
  test('culls what is wholly behind a wall, keeps what peeks past it or stands in front', () => {
    const s = scene()
    const behind = s.item(0, -3)
    const beside = s.item(8, -3)
    const front = s.item(0, 3)
    s.update()
    const culled = createOcclusionCuller(s.root).cull(s.camera)
    expect(culled.has(behind)).toBe(true)
    expect(culled.has(beside)).toBe(false)
    expect(culled.has(front)).toBe(false)
    expect(culled.has(s.wall)).toBe(false)
  })

  test('glass and hidden walls hide nothing', () => {
    const glass = scene(new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.3 }))
    const behindGlass = glass.item(0, -3)
    glass.update()
    expect(createOcclusionCuller(glass.root).cull(glass.camera).has(behindGlass)).toBe(false)

    const hidden = scene()
    const behindHidden = hidden.item(0, -3)
    hidden.wall.parent!.visible = false
    hidden.update()
    expect(createOcclusionCuller(hidden.root).cull(hidden.camera).has(behindHidden)).toBe(false)
  })

  test('a merged wall still occludes, unless its level is held back', () => {
    const s = scene()
    const behind = s.item(0, -3)
    hideFromScene(s.wall, 'batched')
    s.update()
    expect(createOcclusionCuller(s.root).cull(s.camera).has(behind)).toBe(true)
    hideFromScene(s.wall, 'shadow-only')
    expect(createOcclusionCuller(s.root).cull(s.camera).has(behind)).toBe(false)
  })

  test('a hole in the wall shows what is behind it', () => {
    const s = scene()
    // Rebuild the wall as four panels around a 2×2 m opening.
    const panels = [
      [10, 4, 0, 3],
      [10, 4, 0, -3],
      [4, 2, -3, 0],
      [4, 2, 3, 0],
    ] as const
    s.wall.parent!.removeFromParent()
    for (const [w, h, x, y] of panels) {
      const panel = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.2), opaque)
      panel.position.set(x, y, 0)
      s.level.add(owned('wall', panel, 'wall_hole'))
    }
    const throughHole = s.item(0, -3)
    const behindPanel = s.item(-3.5, -1)
    s.update()
    const culled = createOcclusionCuller(s.root).cull(s.camera)
    expect(culled.has(throughHole)).toBe(false)
    expect(culled.has(behindPanel)).toBe(true)
  })

  test('a box reaching behind the eye is always drawn', () => {
    const s = scene()
    const around = s.item(0, 9.9)
    around.scale.setScalar(4)
    s.update()
    expect(createOcclusionCuller(s.root).cull(s.camera).has(around)).toBe(false)
    expect(around.layers.isEnabled(SCENE_LAYER)).toBe(true)
  })

  test('culls only renders through its camera, through the pipeline, until detached', () => {
    const s = scene()
    const behind = s.item(0, -3)
    s.update()
    const world = new THREE.Scene()
    world.add(s.root)
    const pipeline = { isCulled: (_object: THREE.Object3D, _camera: THREE.Camera) => false }
    let enabled = true
    const detach = attachOcclusionCuller({
      scene: world,
      pipeline,
      culler: createOcclusionCuller(s.root),
      getCamera: () => s.camera,
      isEnabled: () => enabled,
    })
    const render = (camera: THREE.Camera) => {
      const args = [null, world, camera, null, null, null] as unknown as Parameters<
        THREE.Scene['onBeforeRender']
      >
      world.onBeforeRender(...args)
      const result = {
        behind: pipeline.isCulled(behind, camera),
        wall: pipeline.isCulled(s.wall, camera),
      }
      world.onAfterRender(...args)
      return result
    }
    expect(render(s.camera)).toEqual({ behind: false, wall: false })
    expect(render(s.camera)).toEqual({ behind: true, wall: false })
    // Outside a render, and through another camera (the sun's shadow, a capture), nothing is.
    expect(pipeline.isCulled(behind, s.camera)).toBe(false)
    expect(render(s.camera.clone()).behind).toBe(false)
    expect(behind.layers.isEnabled(SCENE_LAYER)).toBe(true)
    enabled = false
    expect(render(s.camera).behind).toBe(false)
    enabled = true
    expect(render(s.camera).behind).toBe(false)
    expect(render(s.camera).behind).toBe(true)
    const pane = new THREE.MeshStandardMaterial()
    pane.userData.isOpeningGlass = true
    s.wall.material = pane
    expect(render(s.camera).behind).toBe(false)
    s.wall.material = opaque
    expect(render(s.camera).behind).toBe(false)
    expect(render(s.camera).behind).toBe(true)
    s.wall.removeFromParent()
    expect(render(s.camera).behind).toBe(false)
    detach()
    expect(render(s.camera).behind).toBe(false)
  })

  test('same-frame overlay passes without SCENE_LAYER preserve occlusion history for the next beauty frame', () => {
    const s = scene()
    const behind = s.item(0, -3)
    s.update()
    const world = new THREE.Scene()
    world.add(s.root)
    const pipeline = { isCulled: (_object: THREE.Object3D, _camera: THREE.Camera) => false }
    const detach = attachOcclusionCuller({
      scene: world,
      pipeline,
      culler: createOcclusionCuller(s.root),
      getCamera: () => s.camera,
      isEnabled: () => true,
    })
    const renderer = { info: { frame: 1 } }
    const render = (frame: number) => {
      renderer.info.frame = frame
      const args = [renderer, world, s.camera, null, null, null] as unknown as Parameters<
        THREE.Scene['onBeforeRender']
      >
      world.onBeforeRender(...args)
      const culled = pipeline.isCulled(behind, s.camera)
      world.onAfterRender(...args)
      return culled
    }
    try {
      // Beauty frame 1 sees behind for the first time (seeded in previous, not culled yet).
      expect(render(1)).toBe(false)
      // Same-frame overlay pass disables SCENE_LAYER on the same camera & frame: must not wipe previous.
      s.camera.layers.disable(SCENE_LAYER)
      s.camera.layers.enable(SCENE_LAYER === 0 ? 1 : 0)
      expect(render(1)).toBe(false)
      s.camera.layers.enable(SCENE_LAYER)
      // Beauty frame 2 hits previous on the same geometry/pose and culls behind.
      expect(render(2)).toBe(true)
    } finally {
      s.camera.layers.enable(SCENE_LAYER)
      detach()
    }
  })

  test('a single-sided plane occludes from its front only', () => {
    const s = scene()
    s.wall.geometry = new THREE.PlaneGeometry(10, 10)
    const behind = s.item(0, -3)
    s.update()
    expect(createOcclusionCuller(s.root).cull(s.camera).has(behind)).toBe(true)
    s.wall.rotation.y = Math.PI
    s.update()
    expect(createOcclusionCuller(s.root).cull(s.camera).has(behind)).toBe(false)
  })

  test('an item behind the near part of a wall seen at an angle is culled', () => {
    const s = scene()
    s.wall.rotation.y = 0.9
    const behind = s.item(-2.33, 0.41)
    behind.scale.setScalar(0.5)
    s.update()
    expect(createOcclusionCuller(s.root).cull(s.camera).has(behind)).toBe(true)
  })

  test('works through an orthographic camera', () => {
    const s = scene()
    const behind = s.item(0, -3)
    const beside = s.item(7, -3)
    const camera = new THREE.OrthographicCamera(-8, 8, 5, -5, 0.1, 100)
    camera.position.set(0, 0, 10)
    camera.lookAt(0, 0, 0)
    s.update()
    camera.updateMatrixWorld()
    const culled = createOcclusionCuller(s.root).cull(camera)
    expect(culled.has(behind)).toBe(true)
    expect(culled.has(beside)).toBe(false)
  })

  test('merged walls set aside for the render still occlude', () => {
    const s = scene()
    const behind = s.item(0, -3)
    hideFromScene(s.wall, 'batched')
    s.update()
    const culler = createOcclusionCuller(s.root)
    let culled = false
    let setAside = false
    renderWithSceneMatrices(s.root, () => {
      setAside = !s.wall.parent!.visible
      culled = culler.cull(s.camera).has(behind)
    })
    expect(setAside).toBe(true)
    expect(culled).toBe(true)
  })

  test('uses BatchedMesh / InstancedMesh own bounds, respects occlusionExempt and frustumCulled=false, and supports live sceneRegistry walls but no Material[]', () => {
    const s = scene()
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), opaque, 2)
    inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, -3))
    inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(0, 0, -4))
    inst.computeBoundingBox()
    inst.computeBoundingSphere()
    s.level.add(inst)

    const instPeeking = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), opaque, 2)
    instPeeking.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, -3))
    instPeeking.setMatrixAt(1, new THREE.Matrix4().makeTranslation(8, 0, -3))
    instPeeking.computeBoundingBox()
    instPeeking.computeBoundingSphere()
    s.level.add(instPeeking)

    const batched = new THREE.BatchedMesh(1, 24, 36, opaque)
    const geoId = batched.addGeometry(new THREE.BoxGeometry(1, 1, 1))
    const instId = batched.addInstance(geoId)
    batched.setMatrixAt(instId, new THREE.Matrix4().makeTranslation(0, 0, -3))
    batched.computeBoundingBox()
    batched.computeBoundingSphere()
    s.level.add(batched)

    const exempt = s.item(0, -3)
    exempt.userData.occlusionExempt = true
    const noFrustum = s.item(0, -3)
    noFrustum.frustumCulled = false

    s.update()
    const culled = createOcclusionCuller(s.root).cull(s.camera)
    expect(culled.has(inst)).toBe(true)
    expect(culled.has(instPeeking)).toBe(false)
    expect(culled.has(batched)).toBe(true)
    expect(culled.has(exempt)).toBe(false)
    expect(culled.has(noFrustum)).toBe(false)

    // A live wall takes its kind from the scene registry.
    const liveRoot = new THREE.Group()
    const liveWallGroup = new THREE.Group()
    const liveWallMesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 0.2), opaque)
    liveWallGroup.add(liveWallMesh)
    const liveBehind = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), opaque)
    liveBehind.position.set(0, 0, -3)
    liveRoot.add(liveWallGroup, liveBehind)
    const camera = new THREE.PerspectiveCamera(60, 1.6, 0.1, 100)
    camera.position.set(0, 0, 10)
    camera.lookAt(0, 0, 0)
    liveRoot.updateMatrixWorld(true)
    camera.updateMatrixWorld()

    sceneRegistry.nodes.set('wall_live_occ', liveWallGroup)
    sceneRegistry.byType.wall.add('wall_live_occ')
    try {
      expect(createOcclusionCuller(liveRoot).cull(camera).has(liveBehind)).toBe(true)

      // Groups can be missing or wind differently, so not even an opaque Material[] occludes.
      const glassMat = new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.4 })
      for (const second of [glassMat, opaque]) {
        liveWallMesh.material = [opaque, second]
        expect(createOcclusionCuller(liveRoot).cull(camera).has(liveBehind)).toBe(false)
      }
    } finally {
      sceneRegistry.nodes.delete('wall_live_occ')
      sceneRegistry.byType.wall.delete('wall_live_occ')
    }
  })
})

test('replacing position or index buffers with a fresh version-zero attribute loses occlusion immediately', () => {
  for (const key of ['position', 'index']) {
    const s = scene()
    const behind = s.item(0, -3)
    s.update()
    const culler = createOcclusionCuller(s.root)
    const geometry = s.wall.geometry
    expect(culler.cull(s.camera).has(behind)).toBe(true)
    if (key === 'position')
      geometry.setAttribute('position', geometry.getAttribute('position').clone())
    else geometry.setIndex(geometry.index!.clone())
    expect(culler.cull(s.camera).has(behind)).toBe(false)
    culler.dispose()
  }
})

test('small trim triangles are excluded from projection along with their unused vertices', () => {
  const s = scene()
  const geometry = new THREE.BufferGeometry()
  const detail = Array.from({ length: 120 }, (_, i) => [
    0,
    0,
    0,
    0.01,
    0,
    0,
    0,
    0.01,
    i * 0.00001,
  ]).flat()
  // The useful, shared vertices come after all the rejected triangles.
  const n = detail.length / 3
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([...detail, -5, -5, 0, 5, -5, 0, 5, 5, 0, -5, 5, 0], 3),
  )
  geometry.setIndex([...Array.from({ length: n }, (_, i) => i), n, n + 1, n + 2, n, n + 2, n + 3])
  s.wall.geometry = geometry
  const behind = s.item(0, -3)
  s.update()
  const culler = createOcclusionCuller(s.root)
  expect(culler.cull(s.camera).has(behind)).toBe(true)
  expect(culler.stats.triangles).toBe(2)
  expect(culler.stats.projectedVertices).toBe(4)
  expect(geometry.getAttribute('position').count).toBe(n + 4)
})

test('shared wall corners project once without welding render vertices or changing occlusion', () => {
  const s = scene()
  const behind = s.item(0, -3)
  s.update()
  const culler = createOcclusionCuller(s.root)
  expect(culler.cull(s.camera).has(behind)).toBe(true)
  expect(culler.stats.triangles).toBe(12)
  expect(culler.stats.projectedVertices).toBe(8)
  expect(s.wall.geometry.getAttribute('position').count).toBe(24)
})

test('a multi-material wall containing glass cannot occlude the interior', () => {
  const s = scene()
  const behind = s.item(0, -3)
  ;(s.wall as THREE.Mesh).material = [opaque, new THREE.MeshStandardMaterial({ transparent: true })]
  s.update()
  expect(createOcclusionCuller(s.root).cull(s.camera).has(behind)).toBe(false)
})

test('a missing after-render callback cannot pin an old camera pose', () => {
  const s = scene()
  const behind = s.item(0, -3)
  s.update()
  const world = new THREE.Scene()
  world.add(s.root)
  const pipeline = { isCulled: (_object: THREE.Object3D, _camera: THREE.Camera) => false }
  const detach = attachOcclusionCuller({
    scene: world,
    pipeline,
    culler: createOcclusionCuller(s.root),
    getCamera: () => s.camera,
  })
  const args = [null, world, s.camera, null, null, null] as unknown as Parameters<
    THREE.Scene['onBeforeRender']
  >
  // Two frames have to agree before anything is left out.
  world.onBeforeRender(...args)
  expect(pipeline.isCulled(behind, s.camera)).toBe(false)
  world.onBeforeRender(...args)
  expect(pipeline.isCulled(behind, s.camera)).toBe(true)
  s.camera.position.set(0, 0, -10)
  s.camera.lookAt(0, 0, 0)
  s.update()
  world.onBeforeRender(...args)
  expect(pipeline.isCulled(behind, s.camera)).toBe(false)
  world.onAfterRender(...args)
  detach()
})

test('temporal jitter leaves the two-frame agreement intact, a new lens restarts it', () => {
  const s = scene()
  const behind = s.item(0, -3)
  s.update()
  const world = new THREE.Scene()
  world.add(s.root)
  const pipeline = { isCulled: (_object: THREE.Object3D, _camera: THREE.Camera) => false }
  const detach = attachOcclusionCuller({
    scene: world,
    pipeline,
    culler: createOcclusionCuller(s.root),
    getCamera: () => s.camera,
  })
  const args = [null, world, s.camera, null, null, null] as unknown as Parameters<
    THREE.Scene['onBeforeRender']
  >
  const frame = (jitter: number) => {
    s.camera.setViewOffset(1600, 1000, jitter, -jitter, 1600, 1000)
    world.onBeforeRender(...args)
    const culled = pipeline.isCulled(behind, s.camera)
    world.onAfterRender(...args)
    return culled
  }
  expect(frame(0.25)).toBe(false)
  expect(frame(-0.375)).toBe(true)
  expect(frame(0.125)).toBe(true)
  s.camera.fov = 50
  expect(frame(0.25)).toBe(false)
  expect(frame(-0.25)).toBe(true)
  detach()
})

test('switching to transparent material invalidates occlusion before the periodic relist', () => {
  const s = scene()
  const behind = s.item(0, -3)
  s.update()
  const culler = createOcclusionCuller(s.root)
  expect(culler.cull(s.camera).has(behind)).toBe(true)
  culler.changed()
  s.wall.material = new THREE.MeshStandardMaterial({ transparent: true })
  expect(culler.changed()).toBe(true)
  expect(culler.cull(s.camera).has(behind)).toBe(false)
})
