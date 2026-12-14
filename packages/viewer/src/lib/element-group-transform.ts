import {
  type AnyNodeId,
  createElementTransformResolver,
  getEffectiveNode,
  isElementNode,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { type Group, Matrix4 } from 'three'

/** Shared by React commits and geometry rebuilds; never reads rendered ancestor matrices. */
export function applyElementGroupTransform(group: Group, id: AnyNodeId) {
  const nodes = useScene.document.retainedView().nodes
  const reader = {
    get: (nodeId: AnyNodeId) => {
      const stored = nodes[nodeId]
      if (!stored) return undefined
      const node = getEffectiveNode(stored)
      const live = isElementNode(node) ? useLiveTransforms.getState().get(nodeId) : undefined
      return live && isElementNode(node)
        ? {
            ...node,
            position: live.position,
            rotation: [node.rotation[0], live.rotation, node.rotation[2]] as [
              number,
              number,
              number,
            ],
          }
        : node
    },
    query: () => Object.values(nodes),
    view: () => ({ nodes }),
  }
  new Matrix4()
    .fromArray(createElementTransformResolver(reader).relativeToParent(id))
    .decompose(group.position, group.quaternion, group.scale)
  group.updateMatrix()
}
