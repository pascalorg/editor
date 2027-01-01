import { computeGutterEaveY, type GutterNode } from '../../schema/nodes/gutter'
import type { RoofSegmentNode } from '../../schema/nodes/roof-segment'
import type { AnyNode } from '../../schema/types'
import { CORNER_EPSILON_SQ, gutterEndpointsInFrame, planDistSq } from './gutter-mitres'

/**
 * Shared eave-Y for a connected run of gutters.
 *
 * Each gutter normally derives its mount height independently from its
 * own host segment via `computeGutterEaveY` (wallHeight − overhang·tan(pitch)
 * + tuck, or wallHeight on a flat deck). Two segments that read as the
 * same height in the inspector can still land at different eave Ys when
 * their pitch / overhang / roofType differ — so gutters that meet at a
 * corner inherit two heights and the run visibly steps at the joint.
 *
 * This walks the connected component of gutters that meet at corners
 * (same plan-space endpoint test the mitre detector uses — Y is
 * deliberately ignored, so the grouping survives the very height drift
 * we're correcting) and returns ONE height for the whole run: the
 * HIGHEST member eave. Aligning up means no gutter ever sinks into a
 * roof surface; a lower roof gets a small fascia gap, which reads
 * cleaner than a gutter clipping through its slope.
 *
 * Deterministic + symmetric: every gutter in the run computes the same
 * component and the same max, so they all converge on the identical Y
 * without any shared coordinator or store write. Isolated gutters (no
 * corner neighbour) get their own eave Y unchanged.
 *
 * Pure: no React, no scene access, no store mutation.
 */

/** A sibling gutter paired with its FULL host segment (needs the eave-Y inputs). */
export type GutterWithSegment = {
  gutter: GutterNode
  segment: RoofSegmentNode
}

export function prescribedLeanToEaveY(gutter: GutterNode): number | null {
  const metadata = gutter.metadata
  if (!(metadata && typeof metadata === 'object' && !Array.isArray(metadata))) return null
  const value = (metadata as Record<string, unknown>).leanToGutterEaveY
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function guttersMeet(
  ea: ReturnType<typeof gutterEndpointsInFrame>,
  eb: ReturnType<typeof gutterEndpointsInFrame>,
): boolean {
  return (
    planDistSq(ea.minus.pos, eb.plus.pos) <= CORNER_EPSILON_SQ ||
    planDistSq(ea.minus.pos, eb.minus.pos) <= CORNER_EPSILON_SQ ||
    planDistSq(ea.plus.pos, eb.plus.pos) <= CORNER_EPSILON_SQ ||
    planDistSq(ea.plus.pos, eb.minus.pos) <= CORNER_EPSILON_SQ
  )
}

// Each gutter mounts at `segment.position[1] + computeGutterEaveY(segment)` in
// the roof frame (the renderer adds the segment-local eave Y under the
// segment's group). Segments can sit at different Y offsets, so the run
// has to be compared — and the answer returned — in the SHARED roof
// frame, not raw segment-local eave Ys.
function worldEaveY(segment: RoofSegmentNode): number {
  return (segment.position?.[1] ?? 0) + computeGutterEaveY(segment)
}

export function computeSharedEaveY(
  subject: GutterNode,
  subjectSegment: RoofSegmentNode,
  siblings: readonly GutterWithSegment[],
): number {
  const prescribed = prescribedLeanToEaveY(subject)
  if (prescribed !== null) return prescribed
  const subjectBaseY = subjectSegment.position?.[1] ?? 0
  if (siblings.length === 0) return computeGutterEaveY(subjectSegment)

  // Index 0 is the subject; the rest are candidates. Walk the corner
  // graph from the subject and keep the tallest eave in its component.
  const nodes: GutterWithSegment[] = [{ gutter: subject, segment: subjectSegment }, ...siblings]
  const ends = nodes.map(({ gutter, segment }) => gutterEndpointsInFrame(gutter, segment))
  const visited = new Array<boolean>(nodes.length).fill(false)
  visited[0] = true
  const queue = [0]
  let maxWorldEaveY = worldEaveY(subjectSegment)

  while (queue.length > 0) {
    const i = queue.pop()!
    for (let j = 0; j < nodes.length; j++) {
      if (visited[j]) continue
      const other = nodes[j]!
      if (guttersMeet(ends[i]!, ends[j]!)) {
        visited[j] = true
        queue.push(j)
        const eaveY = worldEaveY(other.segment)
        if (eaveY > maxWorldEaveY) maxWorldEaveY = eaveY
      }
    }
  }

  // Back to the SUBJECT's segment-local frame — the renderer applies the
  // returned value under the subject segment's group, which already adds
  // `subjectBaseY`.
  return maxWorldEaveY - subjectBaseY
}

type Nodes = Readonly<Record<string, AnyNode | undefined>>

/** Older scenes can mount the gutter with just the parent link. */
export function gutterSegment(gutter: GutterNode | undefined, nodes: Nodes) {
  const id = gutter?.roofSegmentId ?? gutter?.parentId
  const segment = id ? nodes[id] : undefined
  return segment?.type === 'roof-segment' ? segment : undefined
}

/** Only a common roof gives endpoints a common frame. Lean-to assemblies
 * prescribe their cross-roof joints using the wall transforms at assembly time.
 * Preserve object identities so live views can shallow-compare the members. */
export function gutterRunNodes(node: GutterNode, segment: RoofSegmentNode, nodes: Nodes) {
  const roof = segment.parentId ? nodes[segment.parentId] : undefined
  const members: (GutterNode | RoofSegmentNode)[] = []
  if (roof?.type !== 'roof') return members
  for (const sid of roof.children) {
    const seg = nodes[sid]
    if (seg?.type !== 'roof-segment') continue
    members.push(seg)
    for (const gid of seg.children) {
      const g = nodes[gid]
      if (g?.type === 'gutter' && g.id !== node.id) members.push(g)
    }
  }
  return members
}

export function gutterSiblings(members: readonly (GutterNode | RoofSegmentNode)[]) {
  const segById = new Map<string, RoofSegmentNode>()
  const siblings: GutterWithSegment[] = []
  for (const member of members) {
    if (member.type === 'roof-segment') segById.set(member.id, member)
  }
  for (const g of members) {
    if (g.type !== 'gutter') continue
    const id = g.roofSegmentId ?? g.parentId
    const seg = id ? segById.get(id) : undefined
    if (seg) siblings.push({ gutter: g, segment: seg })
  }
  return siblings
}

/** Read only the height for a frame. A prescribed joint needs no scene-wide mitre search. */
export function resolveGutterFrameEaveY(
  node: GutterNode,
  segment: RoofSegmentNode,
  nodes: Nodes,
): number {
  return (
    prescribedLeanToEaveY(node) ??
    computeSharedEaveY(node, segment, gutterSiblings(gutterRunNodes(node, segment, nodes)))
  )
}
