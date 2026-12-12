import type { AnyNode } from '../schema/types'

export type ParamBoundsField<N> = {
  min?: number
  max?: number
  bounds?: (node: N, host: AnyNode | null) => { min?: number; max?: number }
}

/**
 * Resolves the host node for a parametric field bounds function. Prefers an
 * explicit hosting/attachment target (`hostedBy.hostId`, `roofSegmentId`) and
 * falls back to `parentId`.
 */
export function resolveParamHost(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): AnyNode | null {
  const hostId =
    ('hostedBy' in node && node.hostedBy ? node.hostedBy.hostId : undefined) ??
    ('roofSegmentId' in node && typeof node.roofSegmentId === 'string'
      ? node.roofSegmentId
      : undefined) ??
    node.parentId ??
    null
  return hostId ? (nodes[hostId] ?? null) : null
}

/**
 * Evaluates static `min`/`max` and optional node/host-dependent `bounds`, with
 * values returned by `bounds` overriding `min`/`max` when present.
 */
export function resolveParamBounds<N>(
  field: ParamBoundsField<N>,
  node: N | undefined,
  host: AnyNode | null,
): { min: number | undefined; max: number | undefined } {
  const dynamic = field.bounds && node !== undefined ? field.bounds(node, host) : undefined
  return {
    min: dynamic?.min ?? field.min,
    max: dynamic?.max ?? field.max,
  }
}
