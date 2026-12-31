import {
  type AnyNode,
  isNativeRoof,
  isNativeRoofSegment,
  queryNodes,
  type RoofSegmentNode,
} from '@pascal-app/core'

type Overrides = ReadonlyMap<string, Record<string, unknown>>

const NONE: Overrides = new Map()

/**
 * The stored nodes whose shape makes the solid a dormer is trimmed by: its host segment, that
 * segment's roof and, for a shed, the sheds it may join. `overrides` says who joins as shown.
 */
export function dormerHostInputs(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  segmentId: string | undefined,
  overrides: Overrides = NONE,
): AnyNode[] {
  const stored = segmentId ? nodes[segmentId] : undefined
  if (!isNativeRoofSegment(stored)) return []
  const shown = (segment: RoofSegmentNode) =>
    ({ ...segment, ...overrides.get(segment.id) }) as RoofSegmentNode
  const host = shown(stored)
  const inputs = new Map<string, AnyNode>([[stored.id, stored]])
  const includeRoof = (segment: RoofSegmentNode) => {
    const roof = segment.parentId ? nodes[segment.parentId] : undefined
    if (isNativeRoof(roof)) inputs.set(roof.id, roof)
  }
  includeRoof(host)
  if (host.roofType !== 'shed') return [...inputs.values()]
  const neighbors = host.shedJointNeighborIds
  for (const segment of queryNodes<RoofSegmentNode>(nodes, { type: 'roof-segment' })) {
    if (segment.id === host.id || !isNativeRoofSegment(segment)) continue
    const candidate = shown(segment)
    const mayJoin =
      candidate.roofType === 'shed' &&
      ((host.parentId && candidate.parentId === host.parentId) ||
        (host.shedJointScopeId && candidate.shedJointScopeId === host.shedJointScopeId)) &&
      (!neighbors?.length ||
        (candidate.shedJointOwnerId !== undefined &&
          neighbors.includes(candidate.shedJointOwnerId)))
    if (!mayJoin) continue
    inputs.set(segment.id, segment)
    includeRoof(candidate)
  }
  return [...inputs.values()]
}
