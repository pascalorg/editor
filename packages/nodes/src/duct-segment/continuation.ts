import {
  type AnyNode,
  type AnyNodeId,
  type DuctFittingNode,
  DuctSegmentNode,
  linkPorts,
  type NodePort,
  portTaken,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import type { RunBodyHit, ScenePort } from '@pascal-app/editor/distribution'
import { useViewer } from '@pascal-app/viewer'
import {
  branchOn,
  continuationFrom,
  findMatedScenePorts,
  planDuctElbowBranchPromotion,
  planDuctTeeCrossPromotion,
} from '../shared/elbow-branch-continuation'
import { isPortKind } from '../shared/linked-port'
import { type DuctEndpoint, ductEndpointPort } from './continuation-handle'

export type DuctContinuationSeed = {
  duct: DuctSegmentNode
  port: ScenePort | null
  body: RunBodyHit | null
  promotedFitting?: DuctFittingNode
}

export function resolveDuctContinuationSeed(
  defaults: unknown,
  nodes: Record<string, AnyNode>,
): DuctContinuationSeed | null {
  const continuation = continuationFrom(defaults)
  if (typeof continuation?.portId === 'string' && typeof continuation.nodeId === 'string') {
    const source = nodes[continuation.nodeId]
    const port = source && linkPorts(source)?.find((p) => p.id === continuation.portId)
    if (!source || portTaken(source, continuation.portId, (id) => nodes[id])) return null
    if (!port || (port.system !== 'supply' && port.system !== 'return')) return null
    return {
      duct: DuctSegmentNode.parse({
        parentId: source.parentId,
        path: [
          [...port.position],
          port.position.map((value, index) => value + port.direction[index]!),
        ],
        shape: port.shape ?? 'round',
        diameter: port.diameter,
        width: port.width ?? 14 * 0.0254,
        height: port.height ?? 8 * 0.0254,
        system: port.system,
      }),
      port: { ...port, nodeId: source.id },
      body: null,
    }
  }
  if (!continuation || typeof continuation.nodeId !== 'string') return null
  const { endpoint, nodeId } = continuation
  const node = nodes[nodeId]
  if (!isPortKind(node, 'duct-segment')) return null
  if (endpoint === 'branch') {
    const body = branchOn(node, continuation)
    return body ? { duct: node, port: null, body } : null
  }
  if (endpoint !== 'start' && endpoint !== 'end') return null
  const port = ductEndpointPort(node, endpoint)
  if (!port) return null
  if (typeof continuation.fittingId !== 'string') return { duct: node, port, body: null }
  const fitting = nodes[continuation.fittingId]
  if (!isPortKind(fitting, 'duct-fitting')) return null
  const fittingPort = findMatedScenePorts(port, nodes).find((mate) => mate.nodeId === fitting.id)
  if (!fittingPort) return null
  if (fitting.fittingType === 'end-cap') return { duct: node, port, body: null }
  const promotion =
    fitting.fittingType === 'elbow'
      ? planDuctElbowBranchPromotion(fitting, fittingPort.id)
      : planDuctTeeCrossPromotion(fitting)
  return promotion
    ? {
        duct: node,
        port: promotion.continuationPort,
        body: null,
        promotedFitting: promotion.fitting,
      }
    : null
}

export function activateDuctBranch(
  duct: DuctSegmentNode,
  segmentIndex: number,
  point: [number, number, number],
): void {
  if (duct.path[segmentIndex] && duct.path[segmentIndex + 1])
    startFrom(duct, { nodeId: duct.id, endpoint: 'branch', segmentIndex, point })
}

export function activateDuctContinuation(
  duct: DuctSegmentNode,
  endpoint: DuctEndpoint,
  fittingId?: AnyNodeId,
): void {
  if (ductEndpointPort(duct, endpoint))
    startFrom(duct, { nodeId: duct.id, endpoint, ...(fittingId ? { fittingId } : {}) })
}

function startFrom(duct: DuctSegmentNode, continuation: Record<string, unknown>) {
  const editor = useEditor.getState()
  editor.setToolDefaults('duct-segment', {
    ...editor.toolDefaults['duct-segment'],
    routingMode: 'surface',
    crossingMode: 'connect',
    continuation,
    shape: duct.shape,
    diameter: duct.diameter,
    width: duct.width,
    height: duct.height,
    ductMaterial: duct.ductMaterial,
    seamDetail: duct.seamDetail,
    insulated: duct.insulated,
    insulationR: duct.insulationR,
    system: duct.system,
  })
  useViewer.getState().setSelection({ selectedIds: [] })
  editor.setTool('duct-segment')
}

export function activateDuctCollarContinuation(node: AnyNode, port: NodePort): void {
  const editor = useEditor.getState()
  editor.setToolDefaults('duct-segment', {
    ...editor.toolDefaults['duct-segment'],
    continuation: { nodeId: node.id, portId: port.id },
    shape: port.shape ?? 'round',
    diameter: port.diameter,
    width: port.width ?? 14 * 0.0254,
    height: port.height ?? 8 * 0.0254,
    system: port.system,
    ductMaterial: 'sheet-metal',
    elevation: port.position[1],
    routingMode:
      Math.hypot(port.direction[0], port.direction[2]) < 1e-6 ? 'vertical' : 'horizontal',
    targetElevation: port.position[1] + Math.sign(port.direction[1] || 1),
    crossingMode: 'connect',
  })
  useViewer.getState().setSelection({ selectedIds: [] })
  editor.setTool('duct-segment')
}
