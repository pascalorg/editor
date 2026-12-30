import { nodeRegistry } from '../registry/registry'
import type {
  GeometryContext,
  MeasurementFeature,
  MeasurementFeatureBinding,
} from '../registry/types'
import type { MeasurementPoint } from '../schema/nodes/measurement'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { closestMeasurementFeatureBinding } from './measurement-geometry'

type NodeResolver = (id: AnyNodeId) => AnyNode | undefined
/** The scene the resolved nodes belong to, for kinds whose features read beyond their own node. */
type SceneNodes = GeometryContext['sceneNodes']

function childIds(node: AnyNode): AnyNodeId[] {
  return 'children' in node && Array.isArray(node.children) ? (node.children as AnyNodeId[]) : []
}

export function measurementGeometryContext(
  node: AnyNode,
  resolve: NodeResolver,
  sceneNodes: SceneNodes,
): GeometryContext {
  const parent = node.parentId ? (resolve(node.parentId as AnyNodeId) ?? null) : null
  const children = childIds(node)
    .map(resolve)
    .filter((child): child is AnyNode => child !== undefined)
  const siblings = parent
    ? childIds(parent)
        .map(resolve)
        .filter(
          (sibling): sibling is AnyNode => sibling !== undefined && sibling.type === node.type,
        )
    : []

  const contextResolve: GeometryContext['resolve'] = <N = AnyNode>(id: AnyNodeId) =>
    resolve(id) as N | undefined
  return { resolve: contextResolve, parent, children, siblings, sceneNodes }
}

/**
 * A witness needs only a binding. A plan label may be absent, while a surface
 * hit needs a resolved feature and a parameter to follow it on later edits.
 */
export function matchMeasurementFeatureForNode(
  node: AnyNode,
  resolve: NodeResolver,
  point: MeasurementPoint,
  maxDistance: number,
  sceneNodes: SceneNodes,
  need: 'binding' | 'label' | 'resolved' = 'resolved',
) {
  const contribution = nodeRegistry.forNode(node)?.measurement
  if (!contribution) return null
  const context = measurementGeometryContext(node, resolve, sceneNodes)
  let features = need === 'resolved' ? undefined : contribution.features(node, context)
  const candidates = () => (features ??= contribution.features(node, context))
  const lookup = (binding: MeasurementFeatureBinding) =>
    contribution.resolve?.(node, context, {
      nodeId: node.id,
      featureId: binding.featureId,
      parameters: binding.parameters,
    }) ?? candidates().find((feature) => feature.id === binding.featureId)

  const custom = contribution.match?.(node, context, point, maxDistance)
  if (need !== 'resolved') {
    const binding = custom ?? closestMeasurementFeatureBinding(candidates(), point, maxDistance)
    return binding && { ...binding, feature: need === 'label' ? lookup(binding) : undefined }
  }
  if (custom) {
    const feature = lookup(custom)
    if (feature) return resolvedBinding(custom, feature)
  }
  return closestMeasurementFeature(candidates(), point, maxDistance)
}

function resolvedBinding(binding: MeasurementFeatureBinding, feature: MeasurementFeature) {
  const t = typeof binding.parameters?.t === 'number' ? binding.parameters.t : 0.5
  return {
    feature,
    featureId: feature.id,
    point: binding.point,
    t,
    parameters: binding.parameters ?? { t },
    distance: binding.distance,
  }
}

export type MeasurementFeatureMatch = ReturnType<typeof resolvedBinding>

export function closestMeasurementFeature(
  features: readonly MeasurementFeature[],
  point: MeasurementPoint,
  maxDistance: number,
): MeasurementFeatureMatch | null {
  const binding = closestMeasurementFeatureBinding(features, point, maxDistance)
  if (!binding) return null
  const feature = features.find((candidate) => candidate.id === binding.featureId)
  return feature ? resolvedBinding(binding, feature) : null
}
