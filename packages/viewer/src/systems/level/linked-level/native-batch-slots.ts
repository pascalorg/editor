import * as THREE from 'three'
import { compilerTemplates } from '../../../engine/compiler/template-batch'

// Native batches have no compiler face map. Require an authored owner
// and dense, uncoloured slots. r187's instanceCount excludes deleted IDs.
export function nativeBatchSlots(mesh: THREE.Mesh) {
  if (
    !(mesh instanceof THREE.BatchedMesh) ||
    compilerTemplates.has(mesh) ||
    (!mesh.userData.nodeId && !mesh.userData.instanceOwners) ||
    mesh.customSort ||
    Array.isArray(mesh.material) ||
    mesh.onBeforeRender !== THREE.BatchedMesh.prototype.onBeforeRender ||
    mesh.onBeforeShadow !== THREE.BatchedMesh.prototype.onBeforeShadow
  )
    return
  const batch = mesh as THREE.BatchedMesh & {
    _colorsTexture?: THREE.Texture
    _instanceInfo: { geometryIndex: number }[]
  }
  if (
    !batch._colorsTexture &&
    batch.instanceCount &&
    batch._instanceInfo.length === batch.instanceCount
  )
    return batch._instanceInfo
}
