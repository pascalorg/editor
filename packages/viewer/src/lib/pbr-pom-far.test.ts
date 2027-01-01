import { expect, test } from 'bun:test'
import {
  ArrayCamera,
  BatchedMesh,
  Box3,
  BoxGeometry,
  DataTexture,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  NoColorSpace,
  type Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  SRGBColorSpace,
  Vector3,
} from 'three'
import {
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type WebGPURenderer,
} from 'three/webgpu'
import { SCENE_LAYER } from './layers'
import { OptimizationDebugView, POM_BAND_METRES, shadingTint } from './optimization-debug-view'
import { applyPomFinish, resolvePomHeight } from './pbr-pom'
import { FarPomController, getFarPomMaterial, isPomMaterial, POM_FAR_EXIT_M } from './pbr-pom-far'

function makeTexture(colorSpace: typeof SRGBColorSpace | typeof NoColorSpace = NoColorSpace) {
  const tex = new DataTexture(new Uint8Array([255, 128, 64, 255]), 1, 1, RGBAFormat)
  tex.colorSpace = colorSpace
  tex.needsUpdate = true
  return tex
}

function makePomMaterial({ placeholder = false, clearcoat = 0 } = {}) {
  const mat = new MeshPhysicalNodeMaterial({
    color: '#d9d4cc',
    roughness: 0.72,
    metalness: 0.1,
    map: makeTexture(SRGBColorSpace),
    normalMap: makeTexture(),
    roughnessMap: makeTexture(),
    clearcoat,
  })
  expect(applyPomFinish(mat, makeTexture(), 0.02, { keepGraphAtZero: placeholder })).toBe(true)
  if (placeholder) mat.userData.__pomPlaceholder = true
  return mat
}

type PomMaterials = ConstructorParameters<typeof Mesh>[1]

/** A cube two metres wide, so its nearest face is a metre nearer than `z`. */
function cubeAt(material: PomMaterials, z: number, x = 0) {
  const mesh = new Mesh(new BoxGeometry(2, 2, 2), material)
  mesh.position.set(x, 0, z)
  return mesh
}

function beautyCamera(z = 0) {
  const camera = new PerspectiveCamera(50, 1, 0.1, 1000)
  camera.layers.enable(SCENE_LAYER)
  camera.position.z = z
  camera.updateMatrixWorld(true)
  return camera
}

function pomScene(...objects: Object3D[]) {
  const scene = new Scene().add(...objects)
  scene.updateMatrixWorld(true)
  return { scene, camera: beautyCamera(), controller: new FarPomController() }
}

/** Counts what the debug view paints for a frame that drew each mesh with the material it held. */
function shadingCounts(
  { scene, camera, controller }: ReturnType<typeof pomScene>,
  drawn: () => { object: Mesh; material: unknown; group?: { materialIndex: number } }[],
) {
  const drawingPipeline = { beginRenderList(_list: unknown) {} }
  const renderer = {
    opaque: true,
    transparent: true,
    toneMapping: 0,
    autoClear: false,
    sortObjects: true,
    info: { render: { frameCalls: 0, drawCalls: 0, triangles: 0, lines: 0, points: 0 } },
    drawingPipeline,
    getMRT: () => null,
    getRenderTarget: () => null,
    render: () => {},
  } as unknown as WebGPURenderer
  const view = new OptimizationDebugView(renderer, scene, () => camera)
  const swapped = controller.applyForCamera(scene, camera)
  drawingPipeline.beginRenderList({
    scene,
    camera,
    renderItems: [],
    renderItemsIndex: 0,
    opaque: drawn(),
    transparent: [],
    bundles: [],
  })
  controller.restore(swapped)
  return { view, counts: view.render(camera, 'shading')! }
}

test('getFarPomMaterial caches one stable non-POM variant, rebuilt on an edit and disposed with its source', () => {
  expect(POM_FAR_EXIT_M).toBe(POM_BAND_METRES)
  const mat = makePomMaterial({ clearcoat: 0.5 })
  expect(isPomMaterial(mat)).toBe(true)
  expect(isPomMaterial(makePomMaterial({ placeholder: true }))).toBe(false)

  const farA = getFarPomMaterial(mat)
  expect(getFarPomMaterial(mat)).toBe(farA)
  expect(farA).not.toBe(mat)
  expect(isPomMaterial(farA)).toBe(false)
  expect(shadingTint(farA, 0)).toBe('physical')
  expect(resolvePomHeight(farA)).toBeUndefined()
  expect(farA.userData.__isFarPomVariant).toBe(true)
  expect(farA.userData.__pomScale).toBeUndefined()
  expect(farA.normalNode).toBeNull()
  expect(farA.colorNode).toBeNull()
  expect(farA.map).toBe(mat.map)
  expect(farA.normalMap).toBe(mat.normalMap)
  expect(farA.roughnessMap).toBe(mat.roughnessMap)
  expect(farA.roughnessNode).toBeTruthy()
  expect(farA.clearcoatRoughnessNode).toBeTruthy()

  // Updating the source material rebuilds the cached far variant and disposes the old one.
  let disposals = 0
  const countDisposal = () => disposals++
  farA.addEventListener('dispose', countDisposal)
  mat.roughness = 0.35
  mat.needsUpdate = true
  const farC = getFarPomMaterial(mat)
  expect(farC).not.toBe(farA)
  expect(disposals).toBe(1)
  expect(farC.roughness).toBeCloseTo(0.35, 5)

  farC.addEventListener('dispose', countDisposal)
  mat.dispose()
  expect(disposals).toBe(2)
})

test('FarPomController swaps distant POM meshes with hysteresis and preserves shadows, probes, and close range', () => {
  const mat = makePomMaterial()
  const secondMat = makePomMaterial()
  const pendingMat = makePomMaterial()
  pendingMat.userData.pendingTextures = 1

  const nearMesh = cubeAt(mat, -10)
  const farMesh = cubeAt(mat, -30)
  const multiMesh = cubeAt([mat, secondMat], -25)
  const pendingMesh = cubeAt(pendingMat, -50)
  const instancedFar = new InstancedMesh(farMesh.geometry, mat, 2)
  instancedFar.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, -30))
  instancedFar.setMatrixAt(1, new Matrix4().makeTranslation(2, 0, -35))
  instancedFar.instanceMatrix.needsUpdate = true
  const { scene, camera, controller } = pomScene(
    nearMesh,
    farMesh,
    multiMesh,
    pendingMesh,
    instancedFar,
  )

  // Non-perspective, ArrayCamera, and non-SCENE_LAYER cameras never swap.
  const shadowCam = new PerspectiveCamera(50, 1, 0.1, 1000)
  shadowCam.layers.set(2)
  for (const other of [
    new OrthographicCamera(-10, 10, 10, -10),
    new ArrayCamera([camera]),
    shadowCam,
  ])
    expect(controller.applyForCamera(scene, other)).toHaveLength(0)

  const swapped = controller.applyForCamera(scene, camera)
  expect(nearMesh.material).toBe(mat)
  expect(pendingMesh.material).toBe(pendingMat)
  expect(farMesh.material).toBe(getFarPomMaterial(mat))
  expect(instancedFar.material).toBe(getFarPomMaterial(mat))
  expect((multiMesh.material as unknown[])[0]).toBe(getFarPomMaterial(mat))
  expect((multiMesh.material as unknown[])[1]).toBe(getFarPomMaterial(secondMat))

  // Restoring recovers exact original materials (shadows / probes), and reapply restores swapped materials.
  controller.restore(swapped)
  expect(farMesh.material).toBe(mat)
  expect(instancedFar.material).toBe(mat)
  expect((multiMesh.material as unknown[])[0]).toBe(mat)

  controller.reapply(swapped)
  expect(farMesh.material).toBe(getFarPomMaterial(mat))
  controller.restore(swapped)

  // Hysteresis: moving into 15.0..16.5m stays swapped; moving < 15.0m restores original POM.
  // The finish edited since the last pass draws with its new variant.
  mat.normalScale.set(0.25, 0.35)
  farMesh.position.z = -16.8 // AABB distance = 15.8 m (>= 15, < 16.5)
  farMesh.updateMatrixWorld(true)
  const bandSwapped = controller.applyForCamera(scene, camera)
  expect(farMesh.material).toBe(getFarPomMaterial(mat))
  controller.restore(bandSwapped)

  farMesh.position.z = -15.5 // AABB distance = 14.5 m (< 15)
  farMesh.updateMatrixWorld(true)
  controller.applyForCamera(scene, camera)
  expect(farMesh.material).toBe(mat)
})

test('OptimizationDebugView reads submitted far-POM RenderList materials so farPom === 0 after beauty restore', () => {
  const mat = makePomMaterial()
  const nearMesh = cubeAt(mat, -5)
  const farMesh = cubeAt(mat, -40)
  const { counts } = shadingCounts(pomScene(nearMesh, farMesh), () =>
    [nearMesh, farMesh].map((object) => ({ object, material: object.material })),
  )
  expect(counts.nearPom).toBe(1)
  expect(counts.farPom).toBe(0)
})

test('getFarPomMaterial preserves specular AA/floor on standard normal+roughness materials and invalidates mutable shading props', () => {
  const stdMat = new MeshStandardNodeMaterial({
    roughness: 0.5,
    map: makeTexture(SRGBColorSpace),
    normalMap: makeTexture(),
    roughnessMap: makeTexture(),
    emissive: '#ffffff',
    emissiveIntensity: 1,
  })
  expect(applyPomFinish(stdMat, makeTexture(), 0.02)).toBe(true)

  const far1 = getFarPomMaterial(stdMat)
  expect(far1.roughnessNode).toBeTruthy()
  expect(far1.normalScale.x).toBe(1)
  expect(far1.emissiveIntensity).toBe(1)

  stdMat.normalScale.set(0.2, 0.3)
  stdMat.emissiveIntensity = 0
  const far2 = getFarPomMaterial(stdMat)
  expect(far2).not.toBe(far1)
  expect(far2.normalScale.x).toBeCloseTo(0.2, 5)
  expect(far2.normalScale.y).toBeCloseTo(0.3, 5)
  expect(far2.emissiveIntensity).toBe(0)
})

test('FarPomController handles sparse material arrays, unboxed BatchedMesh transforms, and per-slot multi-material shading tints', () => {
  const mat = makePomMaterial()
  // Sparse material array should not throw on undefined holes and must swap safely.
  const sparseMesh = cubeAt([mat, undefined as unknown as MeshPhysicalNodeMaterial], -40)

  // Unboxed BatchedMesh with a near instance at z = -3 must NOT swap to far even if its geometry bounds are at z = 0 or distant.
  const batched = new BatchedMesh(2, 128, 256, mat)
  const instance = batched.addInstance(batched.addGeometry(sparseMesh.geometry))
  batched.setMatrixAt(instance, new Matrix4().makeTranslation(0, 0, -3))
  batched.boundingBox = null

  // Multi-material far mesh with group materialIndex 0 (standard) & 1 (physical clearcoat).
  const multi = cubeAt([mat, makePomMaterial({ clearcoat: 0.6 })], -40)
  const { view, counts } = shadingCounts(pomScene(sparseMesh, batched, multi), () => {
    expect(batched.material).toBe(mat)
    const [swapped, hole] = sparseMesh.material as unknown[]
    expect(swapped).toBe(getFarPomMaterial(mat))
    expect(hole).toBeUndefined()
    return (multi.material as unknown[]).map((material, materialIndex) => ({
      object: multi,
      material,
      group: { materialIndex },
    }))
  })
  expect(counts.farPom).toBe(0)
  // Per-slot debug copy must distinguish slot 0 (standard) from slot 1 (physical clearcoat).
  const copies = (view as unknown as { copies: Map<Mesh, Mesh> }).copies
  const [standard, physical] = copies.get(multi)!.material as unknown[]
  expect(standard).not.toBe(physical)
})

test('OptimizationDebugView ignores unsubmitted multi-material slots when counting farPom', () => {
  const multi = cubeAt([makePomMaterial(), makePomMaterial()], -40)
  multi.geometry.clearGroups()
  multi.geometry.addGroup(0, 36, 0)
  const { counts } = shadingCounts(pomScene(multi), () => [
    {
      object: multi,
      material: (multi.material as unknown[])[0],
      group: { materialIndex: 0 },
    },
  ])
  expect(counts.nearPom).toBe(0)
  expect(counts.farPom).toBe(0)
})

test('FarPomController invalidates cached world bounds when mesh transform moves across cutoff', () => {
  const mat = makePomMaterial()
  const mesh = cubeAt(mat, -40)
  const { scene, camera, controller } = pomScene(mesh)
  // The second pass at -40 reads the bounds the first one kept.
  for (const [z, swaps] of [
    [-40, 1],
    [-40, 1],
    [-5, 0],
    [-30, 1],
  ] as const) {
    mesh.position.z = z
    mesh.updateMatrixWorld(true)
    const swapped = controller.applyForCamera(scene, camera)
    expect(swapped).toHaveLength(swaps)
    controller.restore(swapped)
    expect(mesh.material).toBe(mat)
  }
})

test('FarPomController invalidates cached bounds when geometry or instanced boundingBox mutates in place', () => {
  const mat = makePomMaterial()
  const farBox = () => new Box3(new Vector3(-1, -1, -40), new Vector3(1, 1, -38))
  const boxes = [farBox(), farBox()] as const
  const mesh = cubeAt(mat, 0)
  mesh.geometry.boundingBox = boxes[0]
  const inst = new InstancedMesh(new BoxGeometry(1, 1, 1), mat, 1)
  inst.boundingBox = boxes[1]
  inst.setMatrixAt(0, new Matrix4())
  const { scene, camera, controller } = pomScene(mesh, inst)

  const swapped = controller.applyForCamera(scene, camera)
  expect(swapped).toHaveLength(2)
  controller.restore(swapped)

  for (const box of boxes) box.set(new Vector3(-1, -1, -4), new Vector3(1, 1, -2))
  expect(controller.applyForCamera(scene, camera)).toHaveLength(0)
})

test('FarPomController beginTrackedPass + interceptPushRenderItem handles single, multi, eviction, and nested passes', () => {
  const pomMat = makePomMaterial()
  const pomMat2 = makePomMaterial()
  const plainMat = new MeshPhysicalNodeMaterial({ roughness: 0.6 })
  const farSingle = cubeAt(pomMat, -40)
  const mixedMulti = cubeAt([plainMat, pomMat2], -42, 2)
  const sparseMulti = cubeAt([undefined as unknown as MeshPhysicalNodeMaterial, pomMat], -44, -2)
  const nearSingle = cubeAt(pomMat, -5)
  const {
    scene,
    camera: activeCamera,
    controller,
  } = pomScene(new Group().add(farSingle, mixedMulti, sparseMulti, nearSingle))
  const push = (mesh: Mesh, material: Material, materialIndex?: number, camera = activeCamera) =>
    controller.interceptPushRenderItem(
      { camera },
      mesh,
      material,
      materialIndex === undefined ? null : { materialIndex },
    )

  // Frame 1: newly visible meshes intercepted during pushRenderItem
  const pass1 = controller.beginTrackedPass(scene, activeCamera)
  expect(pass1).not.toBeNull()
  expect(pass1!.entries).toHaveLength(0)

  const farSingleSub = push(farSingle, pomMat)
  expect(farSingleSub).not.toBe(pomMat)
  expect(farSingle.material).toBe(farSingleSub)
  expect(isPomMaterial(farSingleSub)).toBe(false)

  // Slot 0 of [plainMat, pomMat2] is non-POM so it stays plainMat; slot 1 swaps the whole array
  const mixedSlot0 = push(mixedMulti, plainMat, 0)
  expect(mixedSlot0).toBe(plainMat)
  expect((mixedMulti.material as unknown[])[1]).toBe(pomMat2)

  const mixedSlot1 = push(mixedMulti, pomMat2, 1)
  expect(mixedSlot1).not.toBe(pomMat2)
  expect((mixedMulti.material as MeshPhysicalNodeMaterial[])[0]).toBe(plainMat)
  expect((mixedMulti.material as MeshPhysicalNodeMaterial[])[1]).toBe(mixedSlot1)

  const sparseSlot1 = push(sparseMulti, pomMat, 1)
  expect(sparseSlot1).toBe(farSingleSub)

  // Near mesh stays untouched
  const nearSub = push(nearSingle, pomMat)
  expect(nearSub).toBe(pomMat)
  expect(nearSingle.material).toBe(pomMat)

  // Reflection camera inside pass sees nothing swapped if suspended + restored
  controller.restore(pass1!.entries)
  controller.suspendPass()
  expect(farSingle.material).toBe(pomMat)
  expect(push(farSingle, pomMat, undefined, beautyCamera(-39))).toBe(pomMat)
  controller.reapply(pass1!.entries)
  controller.resumePass(pass1)
  expect(farSingle.material).toBe(farSingleSub)

  // End frame 1 restore
  controller.suspendPass()
  controller.restore(pass1!.entries)
  expect(farSingle.material).toBe(pomMat)
  expect((mixedMulti.material as MeshPhysicalNodeMaterial[])[1]).toBe(pomMat2)

  // Frame 2: tracked meshes swap up-front in beginTrackedPass even before pushRenderItem (e.g. clipped)
  const pass2 = controller.beginTrackedPass(scene, activeCamera)
  expect(new Set(pass2!.entries.map((e) => e.mesh))).toEqual(
    new Set([farSingle, mixedMulti, sparseMulti]),
  )
  expect(farSingle.material).toBe(farSingleSub)
  // Slot 1 still resolves cleanly if StandardDrawingPipeline cached original array ref
  expect(push(mixedMulti, pomMat2, 1)).toBe(mixedSlot1)
  controller.suspendPass()
  controller.restore(pass2!.entries)

  // Frame 3: eviction checks (moved near, hidden parent, removed from scene)
  farSingle.position.set(0, 0, -4)
  farSingle.updateMatrixWorld(true)
  sparseMulti.removeFromParent()
  const hiddenParent = new Group()
  hiddenParent.visible = false
  hiddenParent.add(mixedMulti)
  scene.add(hiddenParent)

  const pass3 = controller.beginTrackedPass(scene, activeCamera)
  expect(pass3!.entries).toHaveLength(0)
  expect(farSingle.material).toBe(pomMat)
  controller.suspendPass()

  // Returning hiddenParent to visible re-admits mixedMulti via interceptPushRenderItem
  hiddenParent.visible = true
  const pass4 = controller.beginTrackedPass(scene, activeCamera)
  expect(pass4!.entries).toHaveLength(0)
  const reAdmitted = push(mixedMulti, pomMat2, 1)
  expect(reAdmitted).toBe(mixedSlot1)
  controller.suspendPass()
})
