import { type AnyNodeId, findLevelAncestorId, sceneRegistry, useScene } from '@pascal-app/core'
import { Box3, type Object3D } from 'three'
import { sceneCompilers } from '../engine/compiler/scene-geometry'
import { CompilerStandIn } from '../engine/compiler/stand-in'

type Bounded = { boundingBox: Box3 | null; computeBoundingBox(): void }
const _box = new Box3()

/** As `Box3.expandByObject`, but it can leave out what is hidden. */
function expandMounted(object: Object3D, target: Box3, shownOnly: boolean) {
  if (shownOnly && !object.visible) return
  if (object instanceof CompilerStandIn) {
    object.compiler.expandNodeBounds(object.nodeId, target, shownOnly)
    return
  }
  object.updateWorldMatrix(false, false)
  const { geometry } = object as Object3D & { geometry?: Bounded }
  if (geometry) {
    // Instanced, batched and skinned meshes have a box of their own: the shape alone is not it.
    const own = object as Object3D & Partial<Bounded>
    const shape = own.boundingBox === undefined ? geometry : (own as Bounded)
    if (!shape.boundingBox) shape.computeBoundingBox()
    if (shape.boundingBox)
      target.union(_box.copy(shape.boundingBox).applyMatrix4(object.matrixWorld))
  }
  for (const child of object.children) expandMounted(child, target, shownOnly)
}

function shows(object: Object3D) {
  for (let at: Object3D | null = object; at; at = at.parent) if (!at.visible) return false
  return true
}

/**
 * `Box3.setFromObject` for scene objects. A node's box holds everything below it in the document:
 * compiled nodes hang beside their building, level or host in the scene, not under it, so a walk
 * of the object's children alone misses them. The compiler keeps the box of each storey, so the
 * document is read only down to the levels, and below a host. `shownOnly` leaves out what is hidden.
 */
export function worldBounds(object: Object3D, target = new Box3(), shownOnly = false): Box3 {
  target.makeEmpty()
  const standIn = object instanceof CompilerStandIn ? object : undefined
  const top = standIn?.nodeId ?? sceneRegistry.mountedId(object)
  if (!standIn) expandMounted(object, target, shownOnly)
  const compilers = standIn ? [standIn.compiler] : sceneCompilers(object, sceneRegistry)
  if (!(top && compilers.length) || (shownOnly && !object.visible)) return target

  const { document } = useScene
  // Old files can hold nodes that are each other's parents.
  const seen = new Set<string>()
  const descend = (id: string, measured: boolean) => {
    if (seen.has(id)) return
    seen.add(id)
    const drawn = sceneRegistry.nodes.get(id)
    const compiled = drawn instanceof CompilerStandIn
    if (drawn && !compiled) {
      if (shownOnly && !shows(drawn)) return
      if (!measured) {
        drawn.updateWorldMatrix(true, false)
        expandMounted(drawn, target, shownOnly)
      }
      measured = true
    }
    if (document.get(id as AnyNodeId)?.type === 'level') {
      const { nodes } = document.retainedView()
      for (const compiler of compilers) {
        compiler.expandStoreyBounds(id, target, shownOnly)
        // What React draws on a host that spans levels hangs beside them too.
        for (const frame of compiler.root.children) {
          const host = frame.userData.compiledParentId
          if (host && findLevelAncestorId(host, nodes) === id)
            expandMounted(frame, target, shownOnly)
        }
      }
      return
    }
    if (compiled) {
      drawn.compiler.expandNodeBounds(id, target, shownOnly)
      measured = false
    }
    for (const child of document.byParent(id as AnyNodeId)) descend(child.id, measured)
  }
  descend(top, true)
  return target
}
