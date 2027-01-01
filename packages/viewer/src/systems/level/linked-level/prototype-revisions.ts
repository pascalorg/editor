import { type AnyNodeId, findLevelAncestorId, sceneRegistry, useScene } from '@pascal-app/core'
import type * as THREE from 'three'
import { subscribeNodeGeometryRebuilds } from '../../geometry/geometry-rebuild-notifications'
import { subscribeWallRebuilds } from '../../wall/wall-rebuild-notifications'

export const prototypeRevisions = new WeakMap<THREE.Object3D, number>()
function invalidatePrototype(id?: string) {
  if (!id) return
  const { nodes } = useScene.document.retainedView()
  const level = findLevelAncestorId(id as AnyNodeId, nodes)
  const root = level && sceneRegistry.nodes.get(level)
  if (root && prototypeRevisions.has(root))
    prototypeRevisions.set(root, prototypeRevisions.get(root)! + 1)
}
sceneRegistry.subscribe(invalidatePrototype)
subscribeWallRebuilds(invalidatePrototype)
subscribeNodeGeometryRebuilds(invalidatePrototype)
