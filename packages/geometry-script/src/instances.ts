import * as THREE from 'three'

/**
 * Leaves only what each InstancedMesh draws. The exporter would store the whole capacity of its
 * colors, and the shape of one that draws no copies at all, which is taken out: a plain object
 * holds its place when it has children or is one of `kept`. Edits the tree it is given, never the
 * attributes in it. Returns the root, itself replaced when it draws nothing.
 */
export function dropUndrawnInstances(root: THREE.Object3D, kept?: Set<THREE.Object3D>) {
  const instanced: THREE.InstancedMesh[] = []
  root.traverse((object) => {
    if ((object as THREE.InstancedMesh).isInstancedMesh)
      instanced.push(object as THREE.InstancedMesh)
  })
  let top = root
  // Children first: a parent left with none goes too.
  for (const mesh of instanced.reverse()) {
    if (mesh.count > 0) {
      const colors = mesh.instanceColor
      if (colors && colors.count > mesh.count) {
        mesh.instanceColor = new THREE.InstancedBufferAttribute(
          colors.array.slice(0, mesh.count * colors.itemSize),
          colors.itemSize,
          colors.normalized,
        )
      }
      continue
    }
    const { parent } = mesh
    if (parent && !mesh.children.length && !kept?.has(mesh)) {
      parent.remove(mesh)
      continue
    }
    const holder = new THREE.Object3D().copy(mesh as THREE.Object3D, false)
    holder.uuid = mesh.uuid
    for (const child of [...mesh.children]) holder.add(child)
    if (kept?.delete(mesh)) kept.add(holder)
    if (parent) {
      const place = parent.children.indexOf(mesh)
      parent.remove(mesh)
      parent.add(holder)
      parent.children.splice(place, 0, parent.children.pop()!)
    } else top = holder
  }
  return top
}
