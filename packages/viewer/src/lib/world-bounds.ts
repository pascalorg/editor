import { type AnyNodeId, sceneRegistry, useScene } from '@pascal-app/core'
import { Box3, type BufferGeometry, type InstancedMesh, type Object3D } from 'three'
import { CompilerStandIn } from '../engine/compiler/stand-in'

const _box = new Box3()

/**
 * `Box3.setFromObject` for scene objects. A node's box holds everything below it in the document:
 * compiled nodes hang beside their building, level or host in the scene, not under it, so a walk
 * of the object's children alone misses them. Compiled parts are measured without making a proxy.
 * `shownOnly` leaves out what is hidden, by itself or by what it belongs to.
 */
export function worldBounds(object: Object3D, target = new Box3(), shownOnly = false): Box3 {
  target.makeEmpty()
  const measured = new Set<Object3D>()
  const measure = (visited: Object3D) => {
    if (measured.has(visited) || visited.userData.compilerProxy) return
    if (shownOnly && !visited.visible) return
    measured.add(visited)
    const compiled = visited instanceof CompilerStandIn
    if (compiled) {
      visited.compiler.forEachSource(visited.nodeId, (source) => target.union(source.bounds))
    } else {
      // As `Box3.expandByObject`: each object's world matrix from its parent's, never recursing.
      visited.updateWorldMatrix(false, false)
      // An instanced mesh spans its instances, not the one shape they share.
      const instanced = visited as InstancedMesh
      const shape: { boundingBox: Box3 | null; computeBoundingBox(): void } | undefined =
        instanced.isInstancedMesh
          ? instanced
          : (visited as Object3D & { geometry?: BufferGeometry }).geometry
      if (shape) {
        if (!shape.boundingBox) shape.computeBoundingBox()
        if (shape.boundingBox)
          target.union(_box.copy(shape.boundingBox).applyMatrix4(visited.matrixWorld))
      }
    }
    for (const child of visited.children) measure(child)
    const id = compiled ? visited.nodeId : sceneRegistry.mountedId(visited)
    if (!id) return
    for (const node of useScene.document.byParent(id as AnyNodeId)) {
      const child = sceneRegistry.nodes.get(node.id)
      if (child) measure(child)
    }
  }
  measure(object)
  return target
}
