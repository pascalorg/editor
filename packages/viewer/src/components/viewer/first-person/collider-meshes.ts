import type { Mesh, Object3D } from 'three'
import type { disposeBoundsTree } from 'three-mesh-bvh'

export function hasWorldMatrixElementsChanged(
  recorded: readonly number[] | undefined,
  current: ArrayLike<number>,
): boolean {
  if (!Array.isArray(recorded) || recorded.length !== 16) return true
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs((recorded[i] ?? 0) - (current[i] ?? 0)) > 1e-5) return true
  }
  return false
}

export function hasWindowWorldMatrixChanged(collider: Mesh, root: Object3D | undefined): boolean {
  if (!root) return true
  const recorded = collider.userData.windowWorldMatrix as number[] | undefined
  if (!Array.isArray(recorded) || recorded.length !== 16) return true
  root.updateWorldMatrix(true, false)
  return hasWorldMatrixElementsChanged(recorded, root.matrixWorld.elements)
}

export function hasDoorWorldMatrixChanged(collider: Mesh, root: Object3D | undefined): boolean {
  if (!root) return true
  const recorded = collider.userData.doorWorldMatrix as number[] | undefined
  if (!Array.isArray(recorded) || recorded.length !== 16) return true
  root.updateWorldMatrix(true, false)
  return hasWorldMatrixElementsChanged(recorded, root.matrixWorld.elements)
}

export function disposeColliderMeshes(meshes: Iterable<Mesh>) {
  for (const mesh of meshes) {
    const geometry = mesh.geometry as typeof mesh.geometry & {
      disposeBoundsTree?: typeof disposeBoundsTree
    }
    geometry.disposeBoundsTree?.()
    geometry.dispose()
  }
}
