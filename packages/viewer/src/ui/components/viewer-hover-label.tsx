'use client'

import { useNode, usePascalI18n } from '@pascal-app/core'
import useViewer from '../../store/use-viewer'
import { nodeDisplayLabel } from '../lib/node-display-label'
import type { DescriptorTranslator } from '../lib/room-name-messages'
import { type ViewerNodes, zoneLabel } from '../lib/viewer-selection'

/** The hovered node's name, for the bottom pill. A room reads as the room. */
export function viewerHoverLabel(
  hoveredId: string | null,
  nodes: ViewerNodes,
  i18n: DescriptorTranslator,
): string | null {
  const node = hoveredId ? nodes[hoveredId] : undefined
  if (!node) return null
  return node.type === 'zone' ? zoneLabel(node, i18n) : nodeDisplayLabel(node)
}

/**
 * What a click would select, named in a pill above the controls bar. Every
 * viewer surface's hit source sets the hover (`applyViewerHover`); hidden in
 * the walkthrough and on devices without a hovering pointer. Names come from
 * the parametric scene store unless the surface passes its own graph.
 */
export function ViewerHoverLabel({ nodes: nodesProp }: { nodes?: ViewerNodes }) {
  const i18n = usePascalI18n()
  const hoveredId = useViewer((s) => s.hoveredId)
  const walkthrough = useViewer((s) => s.walkthroughMode)
  const sceneNode = useNode(nodesProp ? null : hoveredId)
  const node = nodesProp ? (hoveredId ? nodesProp[hoveredId] : undefined) : sceneNode
  const label =
    walkthrough || !node
      ? null
      : node.type === 'zone'
        ? zoneLabel(node, i18n)
        : nodeDisplayLabel(node)
  if (!label) return null
  return (
    <div
      className="pointer-events-none absolute bottom-24 left-1/2 z-20 -translate-x-1/2 rounded-full border border-border/60 bg-background/90 px-3 py-1 text-foreground text-sm shadow-elevation-3 backdrop-blur [@media(hover:none)]:hidden"
      data-testid="viewer-hover-label"
    >
      {label}
    </div>
  )
}
