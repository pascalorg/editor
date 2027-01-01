import { sceneRegistry } from '@pascal-app/core'
import type { Object3D } from 'three'

/**
 * The node that an object is the root of, or was. It outlives the registry, which forgets a node as
 * soon as it is gone: what that left in the scene is nobody's, unlike a mesh that never was part of any.
 */
const nodeOfRoot = new WeakMap<Object3D, string>()
const note = (id: string, root?: Object3D) => {
  if (root) nodeOfRoot.set(root, id)
}
for (const [id, root] of sceneRegistry.mounted) note(id, root)
// A frame of the compiler is no root here: it is never in the scene. It is told with its object, for
// this hears of every node of a scene and has nothing to look up.
sceneRegistry.onMountChange(note)

export const nodeOfRootObject = (object: Object3D) => nodeOfRoot.get(object)

/** Whether an object was the root of a node that is gone by now, or has its root elsewhere. */
export function isLeftBehind(object: Object3D): boolean {
  const id = nodeOfRoot.get(object)
  if (id === undefined) return false
  const root = sceneRegistry.nodes.get(id)
  if (root === object) return false
  // A node whose root is a wrapper now still has what was its root before in it.
  for (let above = object.parent; root && above; above = above.parent)
    if (above === root) return false
  return true
}
