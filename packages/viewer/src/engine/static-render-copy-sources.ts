import { DynamicDrawUsage, type InstancedMesh, Matrix4, type Mesh, type Object3D } from 'three'
import { BAKE_INSTANCED_MAX_VERTS } from './static-render-mesh-classify'

/** Templates that no other shares its geometry and material with: only a copy can merge those. */
export function lonelyTemplates(container: Object3D): Mesh[] {
  const byLook = new Map<string, Mesh[]>()
  for (const child of container.children) {
    if (!child.visible || !child.userData.linkedTemplate || !('isInstancedMesh' in child)) continue
    const mesh = child as InstancedMesh
    const key = `${mesh.geometry.id}|${[mesh.material].flat().map(({ id }) => id)}`
    const alike = byLook.get(key)
    if (alike) alike.push(mesh)
    else byLook.set(key, [mesh])
  }
  return [...byLook.values()].flatMap((alike) => (alike.length === 1 ? alike : []))
}

/** World matrices `mesh` draws its geometry with, or null when it cannot be copied exactly. */
export function drawMatrices(mesh: Mesh): Matrix4[] | null {
  if (!('isInstancedMesh' in mesh)) return [mesh.matrixWorld.clone()]
  const { count, geometry, instanceColor, instanceMatrix, morphTexture } = mesh as InstancedMesh
  if (instanceColor || morphTexture || instanceMatrix.usage === DynamicDrawUsage) return null
  if (count * geometry.attributes.position!.count > BAKE_INSTANCED_MAX_VERTS) return null
  return Array.from({ length: count }, (_, i) => {
    const matrix = new Matrix4()
    ;(mesh as InstancedMesh).getMatrixAt(i, matrix)
    return matrix.premultiply(mesh.matrixWorld)
  })
}
