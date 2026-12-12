import { type AnyNodeId, type RoofSegmentNode, useScene } from '@pascal-app/core'
import { computeAutoFit, flippedPanelDims } from './geometry'
import type { SolarPanelNode } from './schema'

function resolveHostSegment(node: SolarPanelNode): RoofSegmentNode | null {
  const hostId = (node.roofSegmentId ?? node.parentId) as AnyNodeId | null | undefined
  if (!hostId) return null
  const host = useScene.getState().nodes[hostId]
  return host?.type === 'roof-segment' ? (host as RoofSegmentNode) : null
}

export function canAutoFitSolarPanel(node: SolarPanelNode): boolean {
  const segment = resolveHostSegment(node)
  return segment !== null && computeAutoFit(segment, node) !== null
}

export function autoFitSolarPanel(node: SolarPanelNode): void {
  const segment = resolveHostSegment(node)
  const fit = segment ? computeAutoFit(segment, node) : null
  if (!fit) return
  useScene.getState().updateNode(node.id, { rows: fit.rows, columns: fit.columns })
}

export function flipSolarPanelOrientation(node: SolarPanelNode): void {
  useScene.getState().updateNode(node.id, {
    ...flippedPanelDims(node),
    panelTypePreset: undefined,
  })
}
