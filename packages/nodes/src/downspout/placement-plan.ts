import {
  type AnyNode,
  type AnyNodeId,
  type DownspoutNode,
  defaultI18n,
  downspoutLink,
  downspoutMount,
  type GutterNode,
  type GutterOutlet,
  outletLink,
  type PlacementEditPlan,
  type RoofSegmentNode,
  resolveAutomaticDownspoutLength,
  type SurfaceBinding,
  TUNING,
} from '@pascal-app/core'

const DEFAULT_OUTLET_DIAMETER = 0.07

type Nodes = Readonly<Record<string, AnyNode>>
type Placed = DownspoutNode & {
  position?: [number, number, number]
  surfaceBinding?: SurfaceBinding
  surfaceRotation?: number
  rotation?: unknown
  roofSegmentId?: string
}

/** Outlets of a run that no downspout drains yet. */
function freeOutlets(gutter: GutterNode, self: string) {
  const used = new Set((gutter.links ?? []).filter((l) => l.target !== self).map((l) => l.port))
  return (gutter.outlets ?? []).filter((outlet) => !used.has(`outlet:${outlet.id}`))
}

/**
 * A downspout placed on a gutter run: a free outlet near the pointer drains into it, anywhere
 * else the plan drills one there. Downspout and outlet land together, in one undo.
 */
export function planDownspoutPlacement(
  placed: Placed,
  nodes: Nodes,
): PlacementEditPlan<DownspoutNode> {
  const {
    position: _position,
    surfaceBinding: run,
    surfaceRotation: _surfaceRotation,
    rotation: _rotation,
    roofSegmentId: _segment,
    ...rest
  } = placed
  const node = { ...rest } as DownspoutNode
  node.links = []
  const gutter = run?.feature === 'run' ? nodes[run.target] : undefined
  const segment = gutter?.parentId ? nodes[gutter.parentId] : undefined
  if (!run || gutter?.type !== 'gutter' || segment?.type !== 'roof-segment') return { node }
  return planDownspoutOnRun(node, gutter, segment, run.u, nodes)
}

/**
 * A downspout dropped at `offset` along a run: it drains a free outlet there when `reuse` allows,
 * else the plan drills one. The placement and the gutter's Add downspout share this plan.
 */
export function planDownspoutOnRun(
  node: DownspoutNode,
  gutter: GutterNode,
  segment: RoofSegmentNode,
  offset: number,
  nodes: Nodes,
  { reuse: allowReuse = true }: { reuse?: boolean } = {},
): PlacementEditPlan<DownspoutNode> {
  const reuse = allowReuse
    ? freeOutlets(gutter, node.id)
        .map((outlet) => ({ outlet, distance: Math.abs((outlet.offset ?? 0) - offset) }))
        .filter(({ distance }) => distance <= TUNING.host.gutterOutlet)
        .sort((a, b) => a.distance - b.distance)[0]?.outlet
    : undefined
  // One outlet per downspout identity, so preview and commit name the same outlet.
  const outlet: GutterOutlet = reuse ?? {
    id: `outlet_${node.id.replace(/^downspout_/, '')}`,
    offset,
    diameter: DEFAULT_OUTLET_DIAMETER,
  }
  const outlets = reuse ? gutter.outlets : [...(gutter.outlets ?? []), outlet]
  const length = resolveAutomaticDownspoutLength(
    nodes as Record<AnyNodeId, AnyNode>,
    segment,
    { ...gutter, outlets },
    outlet.offset ?? 0,
  )
  return {
    node: {
      ...node,
      parentId: segment.id,
      containedIn: segment.containedIn,
      hostedBy: gutter.hostedBy,
      links: [downspoutLink(gutter.id, outlet.id)],
      diameter: outlet.diameter ?? DEFAULT_OUTLET_DIAMETER,
      lengthMode: 'to-ground',
      length,
    },
    links: [{ id: gutter.id, links: [...(gutter.links ?? []), outletLink(node.id, outlet.id)] }],
    changes: reuse ? [] : [{ id: gutter.id, data: { outlets } as Partial<AnyNode> }],
  }
}

export function validateDownspoutPlacement(node: DownspoutNode, nodes: Nodes): string | null {
  const { gutterId, outletId } = downspoutMount(node)
  return gutterId && nodes[gutterId]?.type === 'gutter' && outletId
    ? null
    : defaultI18n._(
        /* i18n */ {
          id: 'node.downspout.placement.gutter',
          message: 'Place a downspout on a gutter.',
        },
      )
}
