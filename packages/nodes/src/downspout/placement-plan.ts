import {
  type AnyNode,
  type AnyNodeId,
  DownspoutNode,
  defaultI18n,
  downspoutLink,
  downspoutMount,
  type GutterNode,
  type GutterOutlet,
  outletLink,
  type PlacementEditPlan,
  type Refusal,
  type RoofSegmentNode,
  resolveAutomaticDownspoutLength,
  type SurfaceBinding,
  TUNING,
  usesAutomaticDownspoutLength,
} from '@pascal-app/core'

const PLAIN = DownspoutNode.parse({})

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
): PlacementEditPlan<DownspoutNode> & { refused?: Refusal } {
  const {
    position: _position,
    surfaceBinding: run,
    surfaceRotation: _surfaceRotation,
    rotation: _rotation,
    roofSegmentId: _segment,
    ...rest
  } = placed
  const node = rest as DownspoutNode
  const gutter = run?.feature === 'run' ? nodes[run.target] : undefined
  const segment = gutter?.parentId ? nodes[gutter.parentId] : undefined
  if (!run || gutter?.type !== 'gutter' || segment?.type !== 'roof-segment')
    return { node, refused: needsGutter(node, nodes) }
  // Put on a run it leaves the one it hung on; one that hangs already is judged by that.
  return planDownspoutOnRun({ ...node, links: [] }, gutter, segment, run.u, nodes)
}

/**
 * A downspout dropped at `offset` along a run: it drains a free outlet there when `reuse` allows,
 * else the plan drills one. The placement and the gutter's Add downspout share this plan. A length
 * or a bore its author gave it stays: only a plain one goes down to the ground, as wide as its outlet.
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
    diameter: node.diameter,
  }
  const outlets = reuse ? gutter.outlets : [...(gutter.outlets ?? []), outlet]
  const cut =
    !usesAutomaticDownspoutLength(node) &&
    (node.lengthMode === 'manual' || node.length !== PLAIN.length)
  return {
    node: {
      ...node,
      parentId: segment.id,
      containedIn: segment.containedIn,
      hostedBy: gutter.hostedBy,
      links: [downspoutLink(gutter.id, outlet.id)],
      diameter:
        node.diameter === PLAIN.diameter ? (outlet.diameter ?? node.diameter) : node.diameter,
      ...(!cut && {
        lengthMode: 'to-ground',
        length: resolveAutomaticDownspoutLength(
          nodes as Record<AnyNodeId, AnyNode>,
          segment,
          { ...gutter, outlets },
          outlet.offset ?? 0,
        ),
      }),
    },
    links: [{ id: gutter.id, links: [...(gutter.links ?? []), outletLink(node.id, outlet.id)] }],
    changes: reuse ? [] : [{ id: gutter.id, data: { outlets } as Partial<AnyNode> }],
  }
}

function needsGutter(node: DownspoutNode, nodes: Nodes): Refusal | undefined {
  const { gutterId, outletId } = downspoutMount(node)
  return gutterId && nodes[gutterId]?.type === 'gutter' && outletId
    ? undefined
    : {
        reason: defaultI18n._(
          /* i18n */ {
            id: 'node.downspout.placement.gutter',
            message: 'Place a downspout on a gutter.',
          },
        ),
      }
}
