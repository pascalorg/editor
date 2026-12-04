import type { Mesh, Object3D } from 'three'

const listeners = new Set<(object: Object3D) => void>()

/** Geometry/material producers publish once after replacing a subtree's materials. */
export function notifyRoomMaterialsChanged(object: Object3D): void {
  for (const listener of listeners) listener(object)
}

export function subscribeRoomMaterials(listener: (object: Object3D) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function flagRoomGlass(root: Object3D): void {
  root.traverse((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh || mesh.userData.slotId !== 'glass' || !mesh.material) return
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (!material || material.userData.isGlass) continue
      material.userData.isGlass = true
      material.needsUpdate = true
    }
  })
}

/** Observe structural containers only; meshes never receive observers or property wrappers. */
export function observeRoomContainers(
  root: Object3D,
  changed: (object: Object3D) => void,
): () => void {
  const cleanups = new Map<Object3D, () => void>()
  const detach = (object: Object3D) => {
    cleanups.get(object)?.()
    cleanups.delete(object)
    for (const child of object.children) if (!(child as Mesh).isMesh) detach(child)
  }
  const attach = (object: Object3D) => {
    if ((object as Mesh).isMesh || cleanups.has(object)) return
    const added = ({ child }: { child: Object3D }) => {
      attach(child)
      changed(child)
    }
    const removed = ({ child }: { child: Object3D }) => {
      detach(child)
      if (!(child as Mesh).isMesh) changed(child)
    }
    object.addEventListener('childadded', added)
    object.addEventListener('childremoved', removed)
    cleanups.set(object, () => {
      object.removeEventListener('childadded', added)
      object.removeEventListener('childremoved', removed)
    })
    for (const child of object.children) attach(child)
  }
  attach(root)
  return () => detach(root)
}
