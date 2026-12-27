import {
  type AnyNode,
  type AnyNodeId,
  editRecord,
  isNativeWall,
  type LiveTransform,
} from '@pascal-app/core'

/** Overlay the small live edit set on the indexed scene without copying unrelated nodes. */
export function wallFloorplanSiblingOverrides(args: {
  nodeId: AnyNodeId
  nodes: Record<AnyNodeId, AnyNode>
  liveTransforms?: Map<string, LiveTransform>
  liveOverrides: Map<string, Record<string, unknown>>
}): Record<AnyNodeId, AnyNode> {
  const { nodes, liveOverrides, liveTransforms } = args
  if (liveOverrides.size === 0 && !liveTransforms?.size) return nodes
  let out: Record<AnyNodeId, AnyNode> | null = null
  const ids = new Set([...liveOverrides.keys(), ...(liveTransforms?.keys() ?? [])])
  for (const id of ids) {
    const override = liveOverrides.get(id)
    const existing =
      nodes[id as AnyNodeId] ??
      (override?.id === id && typeof override.type === 'string' ? (override as AnyNode) : undefined)
    if (!isNativeWall(existing) && existing?.type !== 'door' && existing?.type !== 'window') {
      continue
    }
    const liveTransform = liveTransforms?.get(id)
    const livePosition =
      liveTransform && (existing.type === 'door' || existing.type === 'window')
        ? { position: liveTransform.position }
        : undefined
    if ((!override || Object.keys(override).length === 0) && !livePosition) continue
    if (!out) out = editRecord(nodes)
    out[id as AnyNodeId] = { ...existing, ...override, ...livePosition } as AnyNode
  }
  return out ?? nodes
}
