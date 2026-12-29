import * as THREE from 'three'
import { linkedDrawState } from '../../../lib/batch-upload-state'
import { LinkedVisual } from '../../../lib/linked-visual-group'
import type { GroupSubset } from './types'

/**
 * Prototype-owned BatchedMesh fields safely shared read-only across linked floor wrappers.
 * Per-camera draw scratch state (`_indirectTexture`, `_mergedDraw*`, `_multiDraw*`,
 * `_visibilityChanged`, `_previousMatricesTexture`) MUST stay proxy-owned so concurrent
 * floors never clobber each other's visible-instance indirect buffers.
 */
const BATCHED_SHARED_KEYS = [
  'isBatchedMesh',
  'perObjectFrustumCulled',
  'sortObjects',
  'boundingBox',
  'boundingSphere',
  'customSort',
  'count',
  '_instanceInfo',
  '_geometryInfo',
  '_availableInstanceIds',
  '_availableGeometryIds',
  '_nextIndexStart',
  '_nextVertexStart',
  '_geometryCount',
  '_geometryInitialized',
  '_maxInstanceCount',
  '_maxVertexCount',
  '_maxIndexCount',
  '_matricesTexture',
  '_colorsTexture',
] as const

type BatchedScratchState = {
  _maxInstanceCount?: number
  _multiDrawCounts?: Int32Array
  _multiDrawStarts?: Int32Array
  _multiDrawCount?: number
  _multiDrawBytesPerElement?: number
  _mergedDrawCounts?: Int32Array
  _mergedDrawStarts?: Int32Array
  _mergedDrawInstanceCounts?: Int32Array
  _mergedDrawCount?: number
  _visibilityChanged?: boolean
  _indirectTexture?: THREE.DataTexture | null
  _previousMatricesTexture?: THREE.DataTexture | null
  _initIndirectTexture?: () => void
}

export const borrowedSubsets = new WeakMap<THREE.Object3D, GroupSubset>()

export function disposeProxyOwnedResources(root: THREE.Object3D): void {
  root.traverse((obj) => {
    if (obj instanceof LinkedVisual) obj.dispose()
    const subset = borrowedSubsets.get(obj)
    if (subset) {
      borrowedSubsets.delete(obj)
      if (--subset.users === 0) {
        subset.geometry?.dispose()
        subset.geometry = undefined
      }
    }
    if (!obj.userData?.linkedBatchedProxy) return
    const batched = obj as unknown as BatchedScratchState
    batched._indirectTexture?.dispose()
    batched._indirectTexture = null
    batched._previousMatricesTexture?.dispose()
    batched._previousMatricesTexture = null
  })
}

/**
 * Create a lightweight render wrapper reusing the exact source `BufferGeometry`, `Material`,
 * `InstancedMesh.instanceMatrix`, or `BatchedMesh` instance matrices while isolating
 * per-draw indirect/scratch state and stripping prototype-level visibility holds.
 */
export function cloneLightweightMesh(source: THREE.Mesh, baseMask: number): THREE.Mesh {
  const material = source.material
  let clone: THREE.Mesh

  if ((source as THREE.BatchedMesh).isBatchedMesh) {
    clone = new THREE.Mesh(source.geometry, material)
    Object.setPrototypeOf(clone, Object.getPrototypeOf(source))
    const src = source as unknown as BatchedScratchState & Record<string, unknown>
    const dst = clone as unknown as BatchedScratchState & Record<string, unknown>
    for (const key of BATCHED_SHARED_KEYS) {
      ;(dst as Record<string, unknown>)[key] = (src as Record<string, unknown>)[key]
    }
    // A source setVisibleAt only dirties its own list. r187 skips the entire list
    // update on unsorted, non-culled pages, even if a shared slot changed. Let
    // Three rebuild the copy's indirect list for each eye and shadow camera.
    if (!(source as THREE.BatchedMesh).sortObjects)
      (clone as THREE.BatchedMesh).perObjectFrustumCulled = true
    const maxCount = src._maxInstanceCount ?? 0
    dst._visibilityChanged = true
    dst._multiDrawCounts = src._multiDrawCounts
      ? src._multiDrawCounts.slice()
      : new Int32Array(maxCount)
    dst._multiDrawStarts = src._multiDrawStarts
      ? src._multiDrawStarts.slice()
      : new Int32Array(maxCount)
    dst._multiDrawCount = 0
    dst._multiDrawBytesPerElement = src._multiDrawBytesPerElement ?? 1
    dst._mergedDrawCounts = src._mergedDrawCounts
      ? src._mergedDrawCounts.slice()
      : new Int32Array(maxCount)
    dst._mergedDrawStarts = src._mergedDrawStarts
      ? src._mergedDrawStarts.slice()
      : new Int32Array(maxCount)
    dst._mergedDrawInstanceCounts = src._mergedDrawInstanceCounts
      ? src._mergedDrawInstanceCounts.slice()
      : new Int32Array(maxCount)
    dst._mergedDrawCount = 0
    dst._previousMatricesTexture = null
    if (src._indirectTexture?.image) {
      const srcTex = src._indirectTexture
      const srcImg = srcTex.image as {
        data?: Uint32Array | null
        width: number
        height: number
      }
      const dataCopy = srcImg.data ? srcImg.data.slice() : null
      const indirect = new THREE.DataTexture(
        dataCopy,
        srcImg.width,
        srcImg.height,
        srcTex.format as THREE.PixelFormat,
        srcTex.type,
      )
      indirect.magFilter = srcTex.magFilter
      indirect.minFilter = srcTex.minFilter
      indirect.needsUpdate = true
      dst._indirectTexture = indirect
    } else if (typeof dst._initIndirectTexture === 'function') {
      dst._initIndirectTexture()
    } else {
      dst._indirectTexture = null
    }
    clone.userData.linkedBatchedProxy = true
  } else if ((source as THREE.InstancedMesh).isInstancedMesh) {
    const inst = source as THREE.InstancedMesh
    const instClone = new THREE.InstancedMesh(inst.geometry, material, inst.count)
    instClone.instanceMatrix = inst.instanceMatrix
    instClone.instanceColor = inst.instanceColor
    instClone.count = inst.count
    instClone.boundingBox = inst.boundingBox
    instClone.boundingSphere = inst.boundingSphere
    clone = instClone
  } else {
    clone = new THREE.Mesh(source.geometry, material)
  }

  clone.castShadow = source.castShadow
  clone.receiveShadow = source.receiveShadow
  clone.frustumCulled = linkedDrawState(source).frustumCulled
  clone.renderOrder = source.renderOrder
  clone.layers.mask = baseMask
  clone.userData.linkedLevelProxyChild = true
  return clone
}
