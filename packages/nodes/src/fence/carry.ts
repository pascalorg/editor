import {
  type AnyNode,
  type AnyNodeId,
  type FenceFeatureNode,
  type FenceNode,
  fenceFeatureData,
  fenceFeaturePlacementIssue,
  getFenceCenterlineLength,
  isFenceFeatureNode,
  resolveFenceFeatures,
  resolveFenceSupportSlabPatch,
  sameWallPoint,
} from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode>>

const away = (a: readonly [number, number], b: readonly [number, number]) =>
  Math.hypot(b[0] - a[0], b[1] - a[1])

const sameLine = (was: FenceNode, is: FenceNode) =>
  sameWallPoint(was.start, is.start) &&
  sameWallPoint(was.end, is.end) &&
  JSON.stringify(was.path ?? null) === JSON.stringify(is.path ?? null)

/**
 * The gates and passages of a fence are stored by their distance from its start. When the start
 * moves they stay where they were in the yard; what the fence no longer reaches slides along it, and
 * slides its neighbours. Without room, what needs it.
 */
export function carryFenceFeatures(
  was: FenceNode,
  is: FenceNode,
  nodes: Nodes,
): { id: AnyNodeId; data: Partial<AnyNode> }[] | { needs: AnyNode } {
  const supportUpdates: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  if (!sameLine(was, is)) {
    // What it was put on it stays on, as far as that reaches.
    const support = resolveFenceSupportSlabPatch(is, nodes as Record<string, AnyNode>, {
      preferredSlabId: is.supportSlabId,
    })
    if (support.supportSlabId !== is.supportSlabId)
      supportUpdates.push({ id: is.id as AnyNodeId, data: support })
  }
  const length = getFenceCenterlineLength(is)
  const grown = length - getFenceCenterlineLength(was)
  if (Math.abs(grown) < 1e-9 && is.postSize === was.postSize) return supportUpdates
  // Turned or carried off, a fence that also grew keeps the end that went the shorter way.
  const keepsEnd =
    sameWallPoint(was.end, is.end) !== sameWallPoint(was.start, is.start)
      ? sameWallPoint(was.end, is.end)
      : away(was.end, is.end) < away(was.start, is.start) - 1e-9
  const margin = Math.max(is.postSize / 2, 0.04)
  const gap = Math.max(is.postSize, 0.05)
  const row = was.children
    .map((id) => nodes[id])
    .filter(isFenceFeatureNode)
    // One it did not reach before has no place to keep.
    .filter((child) =>
      [null, 'overlap'].includes(fenceFeaturePlacementIssue(was, fenceFeatureData(child))),
    )
    .map((child: FenceFeatureNode) => ({
      child,
      half: child.width / 2,
      at: child.center + (keepsEnd ? grown : 0),
    }))
    .sort((a, b) => a.at - a.half - (b.at - b.half))
  // Two that were closer than they should be, or over each other, go on so.
  const apart = row.map(({ at, half }, i) =>
    i ? Math.min(gap, at - half - (row[i - 1]!.at + row[i - 1]!.half)) : 0,
  )
  const passed = row.find(({ at, half }) => at - half < margin || at + half > length - margin)
  for (const [i, one] of row.entries()) {
    const before = row[i - 1]
    const from = before ? before.at + before.half + apart[i]! : margin
    one.at = Math.max(one.at, Math.max(from, margin) + one.half)
  }
  for (const [i, one] of [...row.entries()].reverse()) {
    const next = row[i + 1]
    const to = next ? next.at - next.half - apart[i + 1]! : length - margin
    one.at = Math.min(one.at, Math.min(to, length - margin) - one.half)
  }
  // What the fence is not built around after this has no room on it.
  const standing = new Set(
    resolveFenceFeatures({
      ...is,
      features: row.map(({ child, at }) => ({ ...fenceFeatureData(child), center: at })),
    }).map(({ id }) => id),
  )
  const blocked = row.find(({ child }) => !standing.has(child.id))
  if (blocked) return { needs: (passed ?? blocked).child }
  return [
    ...supportUpdates,
    ...row.flatMap(({ child, at }) =>
      Math.abs(at - child.center) < 1e-9
        ? []
        : [{ id: child.id as AnyNodeId, data: { center: at } as Partial<AnyNode> }],
    ),
  ]
}
