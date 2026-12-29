import * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import type { WorldBox } from '../../../engine/portal-graph'
import { heldReasons } from '../../../lib/scene-visibility'

export type CachedItemMetrics = {
  bounds?: WorldBox
  center: THREE.Vector3
  radius: number
  maxExtent: number
}

const _box = new THREE.Box3()
const _size = new THREE.Vector3()
const _fallbackCenter = new THREE.Vector3()
const _sphere = new THREE.Sphere()

export function isStandInObject(object: THREE.Object3D): boolean {
  return object instanceof CompilerStandIn || Boolean(object.userData?.compilerStandIn)
}

export function protectedDraw(object: THREE.Object3D, id: string): boolean {
  const holds = heldReasons(object)
  const data = object.userData
  return Boolean(
    holds?.has('batched') ||
      (data.nodeId && data.nodeId !== id) ||
      data.slotId === 'glass' ||
      data.isGlass ||
      data.isOpeningGlass ||
      data.compilerStandIn ||
      data.compilerPage ||
      'isInstancedMesh' in object ||
      'isBatchedMesh' in object ||
      'isLine' in object ||
      'isPoints' in object ||
      'isSprite' in object,
  )
}

export function depthTestedTarget(m: THREE.Material) {
  return (
    m.depthTest &&
    m.depthFunc === THREE.LessEqualDepth &&
    !m.polygonOffset &&
    !('isShaderMaterial' in m) &&
    !('depthNode' in m && m.depthNode) &&
    !('positionNode' in m && m.positionNode) &&
    !('vertexNode' in m && m.vertexNode) &&
    !('geometryNode' in m && m.geometryNode) &&
    !('displacementMap' in m && m.displacementMap)
  )
}

// Measure the owned subtree and gather its draw targets in a single walk.
// Never invoke a compiler stand-in's lazy matrix or traversal overrides.
const partBox = new THREE.Box3()
export function collectDraws(
  root: THREE.Object3D,
  bounds: THREE.Box3,
  id?: string,
  targets?: THREE.Mesh[],
) {
  bounds.makeEmpty()
  root.parent?.updateWorldMatrix(true, false)
  const visit = (object: THREE.Object3D) => {
    const data = object.userData
    if (data.compilerProxy || data.compilerStandIn || (data.compilerPage && id)) return
    if (id && data.nodeId && data.nodeId !== id) return
    object.updateWorldMatrix(false, false, true)
    const mesh = object as THREE.Mesh
    if (mesh.geometry) {
      const owner = 'boundingBox' in mesh ? (mesh as THREE.InstancedMesh) : mesh.geometry
      if (!owner.boundingBox) owner.computeBoundingBox()
      if (owner.boundingBox)
        bounds.union(partBox.copy(owner.boundingBox).applyMatrix4(mesh.matrixWorld))
      if (targets && mesh.isMesh && !heldReasons(mesh)?.has('batched')) targets.push(mesh)
    }
    for (const child of object.children) visit(child)
  }
  visit(root)
  return bounds
}

export function measureObject(object: THREE.Object3D): CachedItemMetrics {
  const center = new THREE.Vector3()
  // What it hosts is measured by itself.
  if (object instanceof CompilerStandIn)
    object.compiler.expandNodeBounds(object.nodeId, _box.makeEmpty())
  else collectDraws(object, _box)
  if (
    !_box.isEmpty() &&
    Number.isFinite(_box.min.x) &&
    Number.isFinite(_box.min.y) &&
    Number.isFinite(_box.min.z) &&
    Number.isFinite(_box.max.x) &&
    Number.isFinite(_box.max.y) &&
    Number.isFinite(_box.max.z)
  ) {
    _box.getCenter(center)
    _box.getSize(_size)
    const maxExtent = Math.max(_size.x, _size.y, _size.z)
    const radius = _box.getBoundingSphere(_sphere).radius
    const { min, max } = _box
    return {
      bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
      center,
      radius,
      maxExtent,
    }
  }
  if (isStandInObject(object)) {
    _fallbackCenter.copy(object.position)
    const parent = object.parent
    if (parent && !isStandInObject(parent)) {
      parent.updateWorldMatrix(true, false)
      _fallbackCenter.applyMatrix4(parent.matrixWorld)
    }
    center.copy(_fallbackCenter)
    return { center, radius: 0, maxExtent: 0 }
  }
  object.updateWorldMatrix(true, false)
  _fallbackCenter.setFromMatrixPosition(object.matrixWorld)
  center.copy(_fallbackCenter)
  return { center, radius: 0, maxExtent: 0 }
}
