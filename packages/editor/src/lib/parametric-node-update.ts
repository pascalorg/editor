import {
  type AnyNode,
  type AnyNodeId,
  nodeRegistry,
  type ParametricDescriptor,
  useScene,
} from '@pascal-app/core'
import { editByHand } from './edit-consent'
import { nodeWith } from './node-with'

/** A field edit with what its kind's parametrics derive and reconcile from it, as updates. */
export function parametricNodeUpdates(
  nodeId: AnyNodeId,
  requestedPatch: Partial<AnyNode>,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const nodes = useScene.getState().nodes
  const node = nodes[nodeId]
  if (!node) return []

  const parametrics = nodeRegistry.forNode(node)?.parametrics as
    | ParametricDescriptor<AnyNode>
    | undefined
  let patch = requestedPatch as Record<string, unknown>
  if (parametrics?.derive) {
    const next = nodeWith(node, patch)
    patch = {
      ...patch,
      ...parametrics.derive(next, patch as Partial<AnyNode>, node, nodes),
    }
  }

  const updates: { id: AnyNodeId; data: Partial<AnyNode> }[] = [
    { id: nodeId, data: patch as Partial<AnyNode> },
  ]
  if (parametrics?.reconcile) {
    const next = nodeWith(node, patch)
    updates.push(...parametrics.reconcile(node, next, { ...nodes, [nodeId]: next }))
  }
  return updates
}

export function commitParametricNodeFields(
  nodeId: AnyNodeId,
  requestedPatch: Partial<AnyNode>,
): void {
  const updates = parametricNodeUpdates(nodeId, requestedPatch)
  editByHand(updates)
}
