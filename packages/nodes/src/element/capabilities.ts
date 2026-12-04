import type { AnyNode, ElementNode } from '@pascal-app/core'

/** Passive geometry still has BIM identity; it simply promises no host behaviour. */
export function elementCapabilityReport(
  node: ElementNode,
  nodes: Readonly<Record<string, AnyNode>> = {},
) {
  const type = node.typeId ? nodes[node.typeId] : undefined
  const contracts = node.contracts ?? (type?.type === 'element-type' ? type.contracts : undefined)
  return {
    nodeId: node.id,
    status: contracts?.hostsOpening?.length ? ('active' as const) : ('passive' as const),
    hostsOpening:
      contracts?.hostsOpening?.map((s) => ({ surfaceId: s.surfaceId, cutMode: s.cutMode })) ?? [],
  }
}
export function reportElementCapabilities(nodes: Readonly<Record<string, AnyNode>>) {
  return Object.values(nodes)
    .filter((node): node is ElementNode => node.type === 'element')
    .map((node) => elementCapabilityReport(node, nodes))
}
