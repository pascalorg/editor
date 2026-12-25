'use client'
import {
  type AnyNodeId,
  downspoutMount,
  type GutterNode,
  type RoofSegmentNode,
  resolveGutterOutletById,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import DownspoutPreview from './preview'
import { computeDownspoutRouting } from './routing'
import type { DownspoutNode } from './schema'

// The placement group already supplies the outlet frame. Only the pipe
// shape needs the gutter's transient override here.
export default function DownspoutPlacementPreview({
  node,
  invalid,
}: {
  node: DownspoutNode
  invalid?: boolean
}) {
  const { gutterId, outletId } = downspoutMount(node)
  const stored = useScene((s) =>
    gutterId ? (s.nodes[gutterId as AnyNodeId] as GutterNode | undefined) : undefined,
  )
  const override = useLiveNodeOverrides((s) =>
    gutterId ? (s.get(gutterId as AnyNodeId) as Partial<GutterNode> | undefined) : undefined,
  )
  const segment = useScene((s) =>
    node.parentId
      ? (s.nodes[node.parentId as AnyNodeId] as RoofSegmentNode | undefined)
      : undefined,
  )
  const gutter = stored && override ? ({ ...stored, ...override } as GutterNode) : stored
  const outlet = gutter ? resolveGutterOutletById(gutter, outletId) : null
  if (invalid || !gutter || !outlet || segment?.type !== 'roof-segment')
    return <DownspoutPreview invalid node={node} />
  return (
    <DownspoutPreview node={node} routing={computeDownspoutRouting(gutter, segment, outletId)} />
  )
}
