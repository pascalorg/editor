import type { BufferGeometry, Material, Matrix4, Mesh, Object3D } from 'three'
import { CompilerStandIn } from '../../engine/compiler/stand-in'

export type NodePart = {
  geometry: BufferGeometry
  material: Material | Material[]
  matrixWorld: Matrix4
  /** The mesh that holds the part, when the part is not compiled. */
  mesh?: Mesh
}

/**
 * Each mesh of a node. A compiled node is read from its compiler: a walk of its frame would build
 * a pick mesh for every part. `shownOnly` leaves out what is hidden.
 */
export function visitNodeParts(
  object: Object3D,
  visit: (part: NodePart) => void,
  shownOnly = false,
) {
  if (object instanceof CompilerStandIn) {
    if (shownOnly && !object.visible) return
    object.compiler.forEachGeometry(object.nodeId, (geometry, matrixWorld, _part, material) =>
      visit({ geometry, material, matrixWorld }),
    )
    return
  }
  const read = (child: Object3D) => {
    const mesh = child as Mesh
    const { geometry, material, matrixWorld } = mesh
    if (mesh.isMesh && geometry) visit({ geometry, material, matrixWorld, mesh })
  }
  if (shownOnly) object.traverseVisible(read)
  else object.traverse(read)
}
