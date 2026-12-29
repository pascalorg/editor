import { expect, spyOn, test } from 'bun:test'
import {
  ArrayCamera,
  BoxGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
} from 'three'
import { LayerPassIndex } from './layer-pass'
import {
  cullDistantTransmissiveParticles,
  resetTransmissiveParticleCullCacheForTests,
  restoreCulledTransmissiveParticles,
} from './transmissive-particle-cull'
import { acquireLod0Lock } from './visual-lod'

test('observed particle lists follow nested replacements and ignore the fallback clock', () => {
  const root = new Group()
  const scene = new Scene().add(root)
  const camera = new PerspectiveCamera()
  const index = new LayerPassIndex(scene, [0])
  const pane = new InstancedMesh(
    new BoxGeometry(),
    new MeshPhysicalMaterial({ transmission: 1 }),
    1,
  )
  pane.frustumCulled = false
  pane.position.z = -150
  pane.updateMatrixWorld()
  const now = spyOn(performance, 'now').mockReturnValue(0)
  try {
    expect(cullDistantTransmissiveParticles(scene, camera)).toHaveLength(0)
    now.mockReturnValue(2000)
    expect(cullDistantTransmissiveParticles(scene, camera)).toHaveLength(0)
    expect(now).not.toHaveBeenCalled()
    root.add(pane)
    const hidden = cullDistantTransmissiveParticles(scene, camera)
    expect(hidden).toEqual([pane])
    restoreCulledTransmissiveParticles(hidden)
    root.clear()
    expect(cullDistantTransmissiveParticles(scene, camera)).toHaveLength(0)
    pane.frustumCulled = true
    root.add(pane)
    expect(cullDistantTransmissiveParticles(scene, camera)).toHaveLength(0)
    pane.frustumCulled = false
    const toggled = cullDistantTransmissiveParticles(scene, camera)
    expect(toggled).toEqual([pane])
    restoreCulledTransmissiveParticles(toggled)
  } finally {
    now.mockRestore()
    index.dispose()
    pane.dispose()
    pane.geometry.dispose()
    pane.material.dispose()
  }
})

test('cullDistantTransmissiveParticles hides off-frustum and >45m clouds while preserving nearby panes during motion and lod0Locked captures', async () => {
  resetTransmissiveParticleCullCacheForTests()

  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 1000)
  camera.position.set(0, 2, 10)
  camera.lookAt(0, 2, 0)
  camera.updateMatrixWorld()

  const geom = new BoxGeometry(1, 1, 1)
  geom.computeBoundingSphere()

  const transMat = new MeshPhysicalMaterial({ transmission: 0.8, transparent: true })
  const nearCloud = new InstancedMesh(geom, transMat, 4)
  nearCloud.frustumCulled = false
  nearCloud.position.set(0, 2, 0)
  nearCloud.updateMatrixWorld(true)

  const farCloud = new InstancedMesh(geom, transMat, 4)
  farCloud.frustumCulled = false
  farCloud.position.set(0, 2, -65)
  farCloud.updateMatrixWorld(true)

  const offscreenCloud = new InstancedMesh(geom, transMat, 4)
  offscreenCloud.frustumCulled = false
  offscreenCloud.position.set(120, 2, 0)
  offscreenCloud.updateMatrixWorld(true)

  const opaqueMat = new MeshStandardMaterial()
  const nonTransmissive = new InstancedMesh(geom, opaqueMat, 2)
  nonTransmissive.frustumCulled = false
  nonTransmissive.position.set(0, 2, -120)
  nonTransmissive.updateMatrixWorld(true)

  scene.add(nearCloud, farCloud, offscreenCloud, nonTransmissive)

  try {
    // 1. Stationary camera: near (<45m & in frustum) stays visible; far (>45m) & off-frustum hide.
    const hiddenStationary = cullDistantTransmissiveParticles(scene, camera)
    expect(nearCloud.visible).toBe(true)
    expect(farCloud.visible).toBe(false)
    expect(offscreenCloud.visible).toBe(false)
    expect(nonTransmissive.visible).toBe(true)
    expect(new Set(hiddenStationary)).toEqual(new Set([farCloud, offscreenCloud]))
    restoreCulledTransmissiveParticles(hiddenStationary)
    expect(farCloud.visible).toBe(true)
    expect(offscreenCloud.visible).toBe(true)

    camera.position.x += 0.5
    camera.updateMatrixWorld()
    const moving = cullDistantTransmissiveParticles(scene, camera)
    expect(nearCloud.visible).toBe(true)
    expect(new Set(moving)).toEqual(new Set([farCloud, offscreenCloud]))
    restoreCulledTransmissiveParticles(moving)

    // 3. lod0Locked() disables culling so exports/hero captures render everything.
    const release = await acquireLod0Lock()
    try {
      const hiddenLocked = cullDistantTransmissiveParticles(scene, camera)
      expect(hiddenLocked).toHaveLength(0)
      expect(nearCloud.visible).toBe(true)
      expect(farCloud.visible).toBe(true)
      expect(offscreenCloud.visible).toBe(true)
    } finally {
      release()
    }
  } finally {
    resetTransmissiveParticleCullCacheForTests()
    geom.dispose()
    transMat.dispose()
    opaqueMat.dispose()
  }
})

test('active instance transforms and either array eye decide visibility independently of the mesh origin', () => {
  const scene = new Scene()
  const pane = new InstancedMesh(
    new BoxGeometry(),
    new MeshPhysicalMaterial({ transmission: 1 }),
    2,
  )
  pane.frustumCulled = false
  pane.position.x = 100
  pane.setMatrixAt(0, new Matrix4().makeTranslation(5, 0, -5))
  pane.setMatrixAt(1, new Matrix4().makeTranslation(-100, 0, -5))
  scene.add(pane)
  scene.updateMatrixWorld()
  const near = new PerspectiveCamera(60, 1, 0.1, 200)
  const far = near.clone()
  far.position.x = 300
  far.updateMatrixWorld()
  const stereo = new ArrayCamera([far, near])
  stereo.position.x = 300
  stereo.updateMatrixWorld()
  const cull = (camera: PerspectiveCamera) => {
    const hidden = cullDistantTransmissiveParticles(scene, camera)
    restoreCulledTransmissiveParticles(hidden)
    return hidden
  }
  expect(cull(near)).toHaveLength(0)
  expect(cull(stereo)).toHaveLength(0)
  pane.count = 1
  expect(cull(stereo)).toEqual([pane])
  pane.setMatrixAt(0, new Matrix4().makeTranslation(-100, 0, -5))
  pane.instanceMatrix.needsUpdate = true
  expect(cull(stereo)).toHaveLength(0)
  pane.dispose()
  pane.geometry.dispose()
  pane.material.dispose()
})

test('distance pruning leaves opening glass and off-camera shadow casters in every pass', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const material = new MeshPhysicalMaterial({ transmission: 0.03 })
  const pane = new InstancedMesh(new BoxGeometry(), material, 1)
  pane.frustumCulled = false
  pane.position.z = -150
  scene.add(pane)
  scene.updateMatrixWorld()
  material.userData.isOpeningGlass = true
  expect(cullDistantTransmissiveParticles(scene, camera)).toHaveLength(0)
  material.userData.isOpeningGlass = false
  pane.castShadow = true
  expect(cullDistantTransmissiveParticles(scene, camera)).toHaveLength(0)
  expect(pane.visible).toBe(true)
  pane.dispose()
  pane.geometry.dispose()
  material.dispose()
})
