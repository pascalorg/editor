import {
  type AnyNode,
  type AnyNodeId,
  editRecord,
  isCabinetDuplicableNode,
  type LiveTransformLike,
} from '@pascal-app/core'

// Each symbol resolves its whole ancestry. Overlay only the live parts, retaining the
// scene's query indexes instead of copying the storey once per affected symbol.
export function cabinetFloorplanSiblingOverrides(args: {
  nodeId: AnyNodeId
  nodes: Record<AnyNodeId, AnyNode>
  liveTransforms: Map<string, LiveTransformLike>
  liveOverrides: Map<string, Record<string, unknown>>
}): Record<AnyNodeId, AnyNode> {
  const { nodes, liveOverrides, liveTransforms } = args
  if (liveOverrides.size === 0 && liveTransforms.size === 0) return nodes

  let out: Record<AnyNodeId, AnyNode> | null = null
  for (const [id, live] of liveTransforms) {
    const existing = nodes[id as AnyNodeId]
    if (!isCabinetDuplicableNode(existing)) continue
    out ??= editRecord(nodes)
    out[existing.id] = { ...existing, position: live.position, rotation: live.rotation }
  }
  for (const [id, override] of liveOverrides) {
    const existing = (out ?? nodes)[id as AnyNodeId]
    if (!isCabinetDuplicableNode(existing)) continue
    if (Object.keys(override).length === 0) continue
    out ??= editRecord(nodes)
    out[id as AnyNodeId] = { ...existing, ...override } as AnyNode
  }

  return out ?? nodes
}
