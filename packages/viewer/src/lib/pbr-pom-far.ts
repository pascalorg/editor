import {
  type ArrayCamera,
  type BatchedMesh,
  Box3,
  type BufferAttribute,
  type Camera,
  type InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  type Object3D,
  PerspectiveCamera,
  type Scene,
  Vector3,
} from 'three'
import type { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { SCENE_LAYER } from './layers'
import { POM_FADE_END_M } from './pbr-pom'
import { getFarPomMaterial, isPomMaterial } from './pbr-pom-variant'

export { getFarPomMaterial, isPomMaterial }

/** Enter/exit distances (m) >= POM_FADE_END_M so swapped meshes already evaluate zero relief. */
export const POM_FAR_ENTER_M = 16.5
export const POM_FAR_MOTION_ENTER_M = 32.0
export const POM_FAR_EXIT_M = POM_FADE_END_M

type FarMaterialArrayEntry = {
  materials: Material[]
  farArray: Material[]
}

export type SwappedPomEntry = {
  mesh: Mesh
  original: Material | Material[]
  swapped: Material | Material[]
}

export type ActiveFarPomPass = {
  scene: Scene
  camera: Camera
  camMask: number
  entries: SwappedPomEntry[]
  swappedSet: Set<Mesh>
}

function isFiniteBox(box: Box3): boolean {
  return (
    !box.isEmpty() &&
    Number.isFinite(box.min.x) &&
    Number.isFinite(box.min.y) &&
    Number.isFinite(box.min.z) &&
    Number.isFinite(box.max.x) &&
    Number.isFinite(box.max.y) &&
    Number.isFinite(box.max.z)
  )
}

function hasPendingPom(material: Material | (Material | null | undefined)[]): boolean {
  if (Array.isArray(material)) {
    let anyActive = false
    for (let i = 0; i < material.length; i++) {
      const m = material[i]
      if (!m) continue
      if (Number(m.userData?.pendingTextures) > 0) return false
      if (isPomMaterial(m)) anyActive = true
    }
    return anyActive
  }
  return !(Number(material.userData?.pendingTextures) > 0) && isPomMaterial(material)
}

type CachedMeshPomState = {
  far: boolean
  moving: boolean
  valid: boolean
  worldBox: Box3
  matrix: Float64Array
  eye: Vector3
  geometry: unknown
  hasBbox: boolean
  bbox: Box3
  posVer: number
  hasSphere: boolean
  sphereCenter: Vector3
  sphereR: number
  instCount: number
  instVersion: number
  dispPad: number
}

function createCachedMeshPomState(): CachedMeshPomState {
  return {
    far: false,
    moving: false,
    valid: false,
    worldBox: new Box3(),
    matrix: new Float64Array(16),
    eye: new Vector3(Number.NaN, Number.NaN, Number.NaN),
    geometry: null,
    hasBbox: false,
    bbox: new Box3(),
    posVer: -1,
    hasSphere: false,
    sphereCenter: new Vector3(),
    sphereR: -1,
    instCount: -1,
    instVersion: -1,
    dispPad: 0,
  }
}

function matrixMatches(a: Float64Array, b: readonly number[] | Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Brackets beauty renders by temporarily swapping distant POM meshes (`> 16.5 m` enter /
 * `< 15 m` exit) to non-POM standard variants, while nested shadow/probe passes restore originals.
 */
export class FarPomController {
  private readonly meshCache = new WeakMap<Mesh, CachedMeshPomState>()
  private readonly multiArrays = new WeakMap<Material[], FarMaterialArrayEntry>()
  private trackedFarMeshes: Mesh[] = []
  private readonly trackedFarSet = new Set<Mesh>()
  private activePass: ActiveFarPomPass | null = null
  private readonly localBoxes = new WeakMap<object, { version: number; box: Box3 }>()
  private readonly frameSingleMat = new Map<Material, boolean | Material>()
  private readonly frameArrayMat = new Map<Material[], boolean | Material[]>()
  private readonly eye = new Vector3()
  private readonly lastEye = new Vector3(Number.NaN, Number.NaN, Number.NaN)
  private moving = false
  private readonly worldBox = new Box3()
  private readonly instanceBox = new Box3()
  private readonly instancePose = new Matrix4()
  private readonly stack: Object3D[] = []

  private measureWorldBounds(mesh: Mesh, out: Box3): boolean {
    const instanced = mesh as InstancedMesh
    if (instanced.boundingBox) {
      out.copy(instanced.boundingBox).applyMatrix4(mesh.matrixWorld)
      return isFiniteBox(out)
    }

    const batch = mesh as unknown as BatchedMesh & {
      _instanceInfo?: Map<number, { active: boolean; geometryIndex: number }>
      _geometryInfo?: { boundingBox?: Box3 }[]
    }
    if (!instanced.isInstancedMesh && !(batch as BatchedMesh).isBatchedMesh && mesh.geometry) {
      const geo = mesh.geometry
      const posCount = geo.attributes.position?.count ?? 0
      if (!geo.boundingBox && posCount > 0 && posCount <= 128) geo.computeBoundingBox()
      if (geo.boundingBox) out.copy(geo.boundingBox)
      else {
        out.makeEmpty()
        geo.boundingSphere?.getBoundingBox(out)
      }
      const surface = mesh.material as MeshPhysicalNodeMaterial
      if (surface?.displacementMap) {
        out.expandByScalar(Math.abs(surface.displacementScale) + Math.abs(surface.displacementBias))
      }
      out.applyMatrix4(mesh.matrixWorld)
      if (isFiniteBox(out)) return true
    }

    const position = mesh.geometry?.attributes?.position as BufferAttribute | undefined
    if (!position) return false
    let local = mesh.geometry.boundingBox
    if (!local) {
      const data = (position as unknown as { data?: { version: number } }).data
      const version = data ? data.version : position.version
      let cached = this.localBoxes.get(position)
      if (!cached || cached.version !== version) {
        cached = { version, box: new Box3().setFromBufferAttribute(position) }
        this.localBoxes.set(position, cached)
      }
      local = cached.box
    }
    if (instanced.isInstancedMesh) {
      out.makeEmpty()
      for (let i = 0; i < instanced.count; i++) {
        instanced.getMatrixAt(i, this.instancePose)
        out.union(this.instanceBox.copy(local).applyMatrix4(this.instancePose))
      }
      out.applyMatrix4(mesh.matrixWorld)
      return isFiniteBox(out)
    }
    if ((batch as BatchedMesh).isBatchedMesh && batch._instanceInfo && batch._geometryInfo) {
      out.makeEmpty()
      for (const [i, slot] of batch._instanceInfo.entries()) {
        if (!slot.active) continue
        batch.getMatrixAt(i, this.instancePose)
        const shape = batch._geometryInfo[slot.geometryIndex]?.boundingBox ?? local
        out.union(this.instanceBox.copy(shape).applyMatrix4(this.instancePose))
      }
      out.applyMatrix4(mesh.matrixWorld)
      return isFiniteBox(out)
    }
    out.copy(local).applyMatrix4(mesh.matrixWorld)
    return isFiniteBox(out)
  }

  private resolveFarArray(materials: (Material | null | undefined)[]): Material[] {
    const resolved = materials.map((m) => (m && isPomMaterial(m) ? getFarPomMaterial(m) : m))
    const cached = this.multiArrays.get(materials as Material[])
    if (
      cached &&
      cached.farArray.length === resolved.length &&
      cached.farArray.every((m, i) => m === resolved[i])
    ) {
      return cached.farArray
    }
    const cleanResolved = resolved as Material[]
    this.multiArrays.set(materials as Material[], {
      materials: materials as Material[],
      farArray: cleanResolved,
    })
    return cleanResolved
  }

  private classifyMaterial(original: Material | (Material | null | undefined)[]): boolean {
    if (Array.isArray(original)) {
      const key = original as Material[]
      const cached = this.frameArrayMat.get(key)
      if (cached !== undefined) return cached !== false
      const eligible = hasPendingPom(original)
      this.frameArrayMat.set(key, eligible)
      return eligible
    }
    const cached = this.frameSingleMat.get(original)
    if (cached !== undefined) return cached !== false
    const eligible = hasPendingPom(original)
    this.frameSingleMat.set(original, eligible)
    return eligible
  }

  private getOrBuildFarMaterial(original: Material | Material[]): Material | Material[] {
    if (Array.isArray(original)) {
      const cached = this.frameArrayMat.get(original)
      if (cached && cached !== true) return cached
      const resolved = this.resolveFarArray(original)
      this.frameArrayMat.set(original, resolved)
      return resolved
    }
    const cached = this.frameSingleMat.get(original)
    if (cached && cached !== true) return cached
    const resolved = getFarPomMaterial(original as MeshStandardNodeMaterial)
    this.frameSingleMat.set(original, resolved)
    return resolved
  }

  private evaluateMeshFarState(
    mesh: Mesh,
    original: Material | Material[],
    preFetched?: CachedMeshPomState,
  ): boolean | null {
    let cached = preFetched ?? this.meshCache.get(mesh)
    if (!cached) {
      cached = createCachedMeshPomState()
      this.meshCache.set(mesh, cached)
    }

    const instanced = mesh as InstancedMesh
    const batch = mesh as unknown as BatchedMesh
    const unboxedBatch = Boolean(batch.isBatchedMesh && !instanced.boundingBox)
    const geo = mesh.geometry
    const sourceBox = instanced.boundingBox ?? geo?.boundingBox ?? null
    const position = geo?.attributes?.position as BufferAttribute | undefined
    const posData = (position as unknown as { data?: { version: number } } | undefined)?.data
    const posVer = position ? (posData ? posData.version : position.version) : -1
    const unboxedInst = Boolean(instanced.isInstancedMesh && !instanced.boundingBox)
    const instCount = unboxedInst ? instanced.count : -1
    const instVersion = unboxedInst ? instanced.instanceMatrix.version : -1
    const surface = Array.isArray(original) ? null : (original as MeshPhysicalNodeMaterial)
    const dispPad = surface?.displacementMap
      ? Math.abs(surface.displacementScale) + Math.abs(surface.displacementBias)
      : 0
    const sphere = !sourceBox && !unboxedInst && !batch.isBatchedMesh ? geo?.boundingSphere : null

    const boundsMatch =
      !unboxedBatch &&
      cached.valid &&
      cached.geometry === geo &&
      cached.instCount === instCount &&
      cached.instVersion === instVersion &&
      cached.dispPad === dispPad &&
      cached.posVer === posVer &&
      (sourceBox ? cached.hasBbox && cached.bbox.equals(sourceBox) : !cached.hasBbox) &&
      (sphere
        ? cached.hasSphere &&
          cached.sphereR === sphere.radius &&
          cached.sphereCenter.equals(sphere.center)
        : !cached.hasSphere) &&
      matrixMatches(cached.matrix, mesh.matrixWorld.elements)

    if (boundsMatch) {
      if (cached.eye.equals(this.eye) && cached.moving === this.moving) return cached.far
      const distance = cached.worldBox.distanceToPoint(this.eye)
      const enterM = this.moving ? POM_FAR_MOTION_ENTER_M : POM_FAR_ENTER_M
      const isFar = cached.far ? distance >= POM_FAR_EXIT_M : distance > enterM
      cached.far = isFar
      cached.moving = this.moving
      cached.eye.copy(this.eye)
      return isFar
    }

    const targetBox = unboxedBatch ? this.worldBox : cached.worldBox
    if (!this.measureWorldBounds(mesh, targetBox)) {
      cached.valid = false
      cached.far = false
      cached.eye.set(Number.NaN, Number.NaN, Number.NaN)
      return null
    }

    if (unboxedBatch) {
      cached.valid = false
      cached.eye.set(Number.NaN, Number.NaN, Number.NaN)
    } else {
      const updatedBox = instanced.boundingBox ?? geo?.boundingBox ?? null
      const updatedSphere =
        !updatedBox && !unboxedInst && !batch.isBatchedMesh ? geo?.boundingSphere : null
      cached.valid = true
      cached.matrix.set(mesh.matrixWorld.elements)
      cached.geometry = geo
      cached.instCount = instCount
      cached.instVersion = instVersion
      cached.dispPad = dispPad
      cached.posVer = posVer
      cached.hasBbox = Boolean(updatedBox)
      if (updatedBox) cached.bbox.copy(updatedBox)
      cached.hasSphere = Boolean(updatedSphere)
      if (updatedSphere) {
        cached.sphereCenter.copy(updatedSphere.center)
        cached.sphereR = updatedSphere.radius
      }
      cached.eye.copy(this.eye)
    }

    const distance = targetBox.distanceToPoint(this.eye)
    const enterM = this.moving ? POM_FAR_MOTION_ENTER_M : POM_FAR_ENTER_M
    const isFar = cached.far ? distance >= POM_FAR_EXIT_M : distance > enterM
    cached.far = isFar
    cached.moving = this.moving
    return isFar
  }

  private classifySingleMaterial(material: Material): boolean {
    const cached = this.frameSingleMat.get(material)
    if (cached !== undefined) return cached !== false
    const eligible = !(Number(material.userData?.pendingTextures) > 0) && isPomMaterial(material)
    this.frameSingleMat.set(material, eligible)
    return eligible
  }

  private isFarEligiblePass(scene: Scene, camera: Camera): boolean {
    return (
      scene.visible &&
      camera instanceof PerspectiveCamera &&
      !(camera as ArrayCamera).isArrayCamera &&
      camera.layers.isEnabled(SCENE_LAYER) &&
      !scene.overrideMaterial
    )
  }

  /**
   * Starts a zero-traversal far-POM beauty pass by updating only previously-far meshes
   * so `RenderBundles.clipped()` still observes far variants, while newly visible draws are
   * caught by {@link interceptPushRenderItem} during projection.
   */
  beginTrackedPass(scene: Scene, camera: Camera): ActiveFarPomPass | null {
    if (!this.isFarEligiblePass(scene, camera)) {
      this.activePass = null
      return null
    }

    this.frameSingleMat.clear()
    this.frameArrayMat.clear()
    this.eye.setFromMatrixPosition(camera.matrixWorld)
    this.moving = Number.isFinite(this.lastEye.x) && this.eye.distanceToSquared(this.lastEye) > 0.04
    this.lastEye.copy(this.eye)
    const camMask = camera.layers.mask
    const entries: SwappedPomEntry[] = []
    const swappedSet = new Set<Mesh>()

    let write = 0
    for (let i = 0; i < this.trackedFarMeshes.length; i++) {
      const mesh = this.trackedFarMeshes[i]!
      let visibleInScene = mesh.visible
      let cur: Object3D | null = mesh.parent
      while (cur && cur !== scene) {
        if (!cur.visible) visibleInScene = false
        cur = cur.parent
      }
      if (cur !== scene || !visibleInScene || (mesh.layers.mask & camMask) === 0) {
        this.trackedFarSet.delete(mesh)
        continue
      }
      const original = mesh.material
      if (
        !original ||
        !this.classifyMaterial(original) ||
        !this.evaluateMeshFarState(mesh, original)
      ) {
        this.trackedFarSet.delete(mesh)
        continue
      }
      this.trackedFarMeshes[write++] = mesh
      const farMat = this.getOrBuildFarMaterial(original)
      mesh.material = farMat
      entries.push({ mesh, original, swapped: farMat })
      swappedSet.add(mesh)
    }
    this.trackedFarMeshes.length = write

    const pass: ActiveFarPomPass = { scene, camera, camMask, entries, swappedSet }
    this.activePass = pass
    return pass
  }

  suspendPass(): void {
    this.activePass = null
  }

  resumePass(pass: ActiveFarPomPass | null): void {
    this.activePass = pass
  }

  interceptPushRenderItem(
    renderList: { camera?: Camera },
    object: Object3D,
    material: Material,
    group?: { materialIndex?: number } | null,
  ): Material {
    const pass = this.activePass
    if (!pass || renderList.camera !== pass.camera) return material

    const mesh = object as Mesh
    if (pass.swappedSet.has(mesh)) {
      if (group != null && Array.isArray(mesh.material)) {
        return mesh.material[group.materialIndex ?? 0] ?? material
      }
      return Array.isArray(mesh.material) ? material : mesh.material
    }

    if (!this.classifySingleMaterial(material)) return material
    if (
      !mesh.isMesh ||
      mesh.userData?.isWaterReflector ||
      (mesh.layers.mask & pass.camMask) === 0
    ) {
      return material
    }
    const original = mesh.material
    if (
      !original ||
      !this.classifyMaterial(original) ||
      !this.evaluateMeshFarState(mesh, original)
    ) {
      return material
    }

    const farMat = this.getOrBuildFarMaterial(original)
    mesh.material = farMat
    pass.entries.push({ mesh, original, swapped: farMat })
    pass.swappedSet.add(mesh)
    if (!this.trackedFarSet.has(mesh)) {
      this.trackedFarSet.add(mesh)
      this.trackedFarMeshes.push(mesh)
    }
    if (Array.isArray(farMat) && group != null) {
      return farMat[group.materialIndex ?? 0] ?? material
    }
    return farMat as Material
  }

  applyForCamera(scene: Scene, camera: Camera): SwappedPomEntry[] {
    if (!this.isFarEligiblePass(scene, camera)) {
      return []
    }

    this.frameSingleMat.clear()
    this.frameArrayMat.clear()
    this.eye.setFromMatrixPosition(camera.matrixWorld)
    this.moving = false
    this.lastEye.copy(this.eye)
    const camMask = camera.layers.mask
    const swapped: SwappedPomEntry[] = []
    const stack = this.stack
    stack.length = 0
    stack.push(scene)

    try {
      while (stack.length > 0) {
        const node = stack.pop()!
        if (!node.visible) continue
        const children = node.children
        const childCount = children.length
        if (childCount > 0) {
          for (let i = childCount - 1; i >= 0; i--) {
            stack.push(children[i]!)
          }
        }
        const mesh = node as Mesh
        if (!mesh.isMesh || mesh.userData?.isWaterReflector || (mesh.layers.mask & camMask) === 0) {
          continue
        }
        const original = mesh.material
        if (!original || !this.classifyMaterial(original)) continue
        if (!this.evaluateMeshFarState(mesh, original)) continue
        const farMat = this.getOrBuildFarMaterial(original)
        mesh.material = farMat
        swapped.push({ mesh, original, swapped: farMat })
      }
    } catch (error) {
      this.restore(swapped)
      throw error
    }

    return swapped
  }

  restore(entries: readonly SwappedPomEntry[]): void {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      entry.mesh.material = entry.original
    }
  }

  reapply(entries: readonly SwappedPomEntry[]): void {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      entry.mesh.material = entry.swapped
    }
  }

  dispose(): void {
    this.stack.length = 0
    this.frameSingleMat.clear()
    this.frameArrayMat.clear()
    this.trackedFarMeshes.length = 0
    this.trackedFarSet.clear()
    this.activePass = null
    this.lastEye.set(Number.NaN, Number.NaN, Number.NaN)
    this.moving = false
  }
}
