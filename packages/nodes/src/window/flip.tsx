import { type AnyNodeId, isNativeWindow, useScene } from '@pascal-app/core'

/** R on a window: face the wall's other side. */
export function flipWindow(nodeId: AnyNodeId) {
  const scene = useScene.getState()
  const opening = scene.nodes[nodeId]
  if (!isNativeWindow(opening)) return
  scene.updateNode(nodeId, {
    side: opening.side === 'front' ? 'back' : 'front',
    rotation: [opening.rotation[0], opening.rotation[1] + Math.PI, opening.rotation[2]],
  })
  if (opening.parentId) scene.dirtyNodes.add(opening.parentId as AnyNodeId)
}
