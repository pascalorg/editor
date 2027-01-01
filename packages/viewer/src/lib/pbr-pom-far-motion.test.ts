import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  DataTexture,
  Mesh,
  NoColorSpace,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  SRGBColorSpace,
} from 'three'
import { MeshPhysicalNodeMaterial } from 'three/webgpu'
import { SCENE_LAYER } from './layers'
import { applyPomFinish } from './pbr-pom'
import {
  FarPomController,
  POM_FAR_ENTER_M,
  POM_FAR_EXIT_M,
  POM_FAR_MOTION_ENTER_M,
} from './pbr-pom-far'

function makeTex(colorSpace: typeof SRGBColorSpace | typeof NoColorSpace = NoColorSpace) {
  const tex = new DataTexture(new Uint8Array([255, 128, 64, 255]), 1, 1, RGBAFormat)
  tex.colorSpace = colorSpace
  tex.needsUpdate = true
  return tex
}

test('FarPomController widens near->far enter threshold to 32m while moving, settles at 16.5m when stopped', () => {
  const scene = new Scene()
  const albedo = makeTex(SRGBColorSpace)
  const height = makeTex(NoColorSpace)
  const normal = makeTex(NoColorSpace)
  const rough = makeTex(NoColorSpace)
  const pomMat = new MeshPhysicalNodeMaterial({
    color: '#d9d4cc',
    roughness: 0.72,
    map: albedo,
    normalMap: normal,
    roughnessMap: rough,
  })
  const wired = applyPomFinish(pomMat, height, 0.02)
  expect(wired).toBe(true)

  const geo = new BoxGeometry(1, 1, 1)
  geo.computeBoundingBox()
  // Nearest point from origin at z=-22 is 21.5m (between 16.5m and 32m).
  const midMesh = new Mesh(geo, pomMat)
  midMesh.position.set(0, 0, -22)
  midMesh.layers.set(SCENE_LAYER)

  // Nearest point from origin at z=-36 is 35.5m (beyond 32m motion threshold).
  const farMesh = new Mesh(geo, pomMat)
  farMesh.position.set(0, 0, -36)
  farMesh.layers.set(SCENE_LAYER)

  scene.add(midMesh, farMesh)
  scene.updateMatrixWorld(true)

  const camera = new PerspectiveCamera(60, 1, 0.1, 200)
  camera.layers.set(SCENE_LAYER)
  const controller = new FarPomController()

  try {
    expect(POM_FAR_MOTION_ENTER_M).toBe(32)
    expect(POM_FAR_ENTER_M).toBe(16.5)
    expect(POM_FAR_EXIT_M).toBe(15)

    // Frame 1 (initial pose at z=-29 -> both midMesh at -22 and farMesh at -36 are < 15m).
    camera.position.set(0, 0, -29)
    camera.updateMatrixWorld(true)
    const p1 = controller.beginTrackedPass(scene, camera)!
    expect(controller.interceptPushRenderItem({ camera }, midMesh, pomMat, null)).toBe(pomMat)
    expect(controller.interceptPushRenderItem({ camera }, farMesh, pomMat, null)).toBe(pomMat)
    controller.suspendPass()
    controller.restore(p1.entries)

    // Frame 2 (camera moves > 0.2m to origin -> moving === true):
    // midMesh is at 21.5m (< 32m) -> stays near (NO swap churn while moving!).
    // farMesh is at 35.5m (> 32m) -> swaps to far variant.
    camera.position.set(0, 0, 0)
    camera.updateMatrixWorld(true)
    const p2 = controller.beginTrackedPass(scene, camera)!
    expect(controller.interceptPushRenderItem({ camera }, midMesh, pomMat, null)).toBe(pomMat)
    expect(controller.interceptPushRenderItem({ camera }, farMesh, pomMat, null)).not.toBe(pomMat)
    controller.suspendPass()
    controller.restore(p2.entries)

    // Frame 3 (camera stays at SAME position -> moving === false):
    // midMesh at 21.5m (> 16.5m stationary enter) now settles to far!
    const p3 = controller.beginTrackedPass(scene, camera)!
    expect(controller.interceptPushRenderItem({ camera }, midMesh, pomMat, null)).not.toBe(pomMat)
    controller.suspendPass()
    controller.restore(p3.entries)

    // Moving near again (< 15m exit) restores original even while moving.
    camera.position.set(0, 0, -8) // distance to midMesh = 13.5m < 15m
    camera.updateMatrixWorld(true)
    const p4 = controller.beginTrackedPass(scene, camera)!
    expect(p4.entries.some((e) => e.mesh === midMesh)).toBe(false)
    controller.suspendPass()
    controller.restore(p4.entries)

    // applyForCamera one-shot capture always uses stationary 16.5m threshold.
    camera.position.set(0, 0, 0)
    camera.updateMatrixWorld(true)
    const applied = controller.applyForCamera(scene, camera)
    expect(applied.some((e) => e.mesh === midMesh)).toBe(true)
    expect(applied.some((e) => e.mesh === farMesh)).toBe(true)
    controller.restore(applied)
  } finally {
    controller.dispose()
    geo.dispose()
    pomMat.dispose()
    albedo.dispose()
    height.dispose()
    normal.dispose()
    rough.dispose()
  }
})
