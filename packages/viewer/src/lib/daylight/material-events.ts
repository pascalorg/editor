import type { Material, Mesh, Object3D } from 'three'
import type { RenderCompiler } from '../../engine/compiler/render-compiler'
import { traverseCompiled } from '../../engine/compiler/stand-in'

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
  const flag = (material: Material | null | undefined) => {
    if (!material || material.userData.isGlass) return
    material.userData.isGlass = true
    material.needsUpdate = true
  }
  const compilers = new Set<RenderCompiler>()
  traverseCompiled(
    root,
    (object) => {
      const mesh = object as Mesh
      if (!mesh.isMesh || mesh.userData.slotId !== 'glass' || !mesh.material) return
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material])
        flag(material)
    },
    (standIn) => compilers.add(standIn.compiler),
  )
  // Compiled parts once per compiler: a pass per stand-in re-walked every part's node, about
  // 200 ms per scan at 50k elements, and this scan reruns on every registry change while loading.
  for (const compiler of compilers)
    compiler.forEachSlotMaterial((slotId, material) => {
      if (slotId === 'glass') flag(material)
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
