import type { AnyNode, AnyNodeId } from '@pascal-app/core'
import { isSegmentLongEnough } from '../components/tools/wall/wall-drafting'

type PlanPoint = [number, number]
type Nodes = Readonly<Record<string, AnyNode>>
/** A node that runs from a start to an end, and may bend through points between them. */
export type LineNode = AnyNode & { start: PlanPoint; end: PlanPoint; path?: PlanPoint[] }

/** How far apart two stored ends may lie and still be one corner. */
const SAME_CORNER = 0.025
export const sameCorner = (a: readonly number[], b: readonly number[]) =>
  Math.abs(a[0]! - b[0]!) <= SAME_CORNER && Math.abs(a[1]! - b[1]!) <= SAME_CORNER

/** The others of a node's kind beside it that start or end at one of these points, seen or hidden. */
export function linesMeeting<N extends LineNode>(
  node: N,
  points: readonly PlanPoint[],
  nodes: Nodes,
): N[] {
  const parent = nodes[node.parentId as AnyNodeId] as { children?: readonly string[] } | undefined
  return (parent?.children ?? [])
    .map((id) => nodes[id] as N | undefined)
    .filter(
      (other): other is N =>
        other?.type === node.type &&
        other.id !== node.id &&
        points.some((at) => sameCorner(other.start, at) || sameCorner(other.end, at)),
    )
}

/** A line whose ends went where `follow` says, or null when nothing would be left of it. */
export function lineFollowing(line: LineNode, follow: (end: PlanPoint) => PlanPoint) {
  const [start, end] = [follow(line.start), follow(line.end)]
  if (!line.path) return isSegmentLongEnough(start, end) ? { start, end } : null
  const path: PlanPoint[] = [start, ...(line.path.slice(1, -1) as PlanPoint[]), end]
  return isSegmentLongEnough(start, path[1]!) && isSegmentLongEnough(end, path.at(-2)!)
    ? { start, end, path }
    : null
}
