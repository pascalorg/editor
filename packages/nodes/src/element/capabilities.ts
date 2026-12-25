import type { AnyNode, AnyNodeId, BimClass, ElementLike } from '@pascal-app/core'
import { bimClassOf, isGeneralElement } from '@pascal-app/core'

/** Passive geometry still has BIM identity; it simply promises no host behaviour. */
export function elementCapabilityReport(
  node: ElementLike,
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
    .filter((node): node is ElementLike => isGeneralElement(node))
    .map((node) => elementCapabilityReport(node, nodes))
}

/** The class of a node, or of the composite part `subId` (`nodeId#placementId/partId`) names. */
export function elementClassAt(
  node: ElementLike,
  subId: string | null,
  get: (id: AnyNodeId) => AnyNode | undefined,
): BimClass {
  const partId = subId?.startsWith(`${node.id}#`) ? subId.split('/')[1] : undefined
  const type = partId && node.typeId ? get(node.typeId) : undefined
  const part =
    type?.type === 'element-type' ? type.parts?.find((p) => p.partId === partId) : undefined
  return part?.bimClass ?? bimClassOf(node)
}
