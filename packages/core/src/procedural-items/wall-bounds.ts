import { isImmutableNodeRecord, queryNodes } from '../runtime/node-queries'
import type { ProceduralItemNode } from './node'
import { isProceduralItem, resolveLocalPose } from './node-frames'
import type { QueryNodes } from './query'
import { evaluateRecipe } from './recipe'
import { type Bounds, boundsOf, boxCorners, frame, transformPoint } from './spatial'

export function wallBounds(
  node: ProceduralItemNode,
  nodes: QueryNodes,
  evaluation = evaluateRecipe(node.recipe, node.parameters),
) {
  const pose = resolveLocalPose(node, nodes, evaluation)
  const basis = frame(pose.position, pose.rotation)
  return boundsOf(boxCorners(evaluation.min, evaluation.max).map((p) => transformPoint(basis, p)))
}

// The same sibling can have a different pose on a new wall revision. Cache only
// committed neighbours, never the moving candidate or a mutable scene.
const snapshots = new WeakMap<QueryNodes, Map<string, Bounds>>()

// The shorter escape distance along each wall axis. Keep an existing override
// editable only while no axis penetrates that neighbour any further.
function depth(a: Bounds, b: Bounds, i: number) {
  return Math.min(a.max[i]! - b.min[i]!, b.max[i]! - a.min[i]!)
}

function sameFace(a: ProceduralItemNode, b: ProceduralItemNode) {
  return a.wallId === b.wallId && (a.side ?? 'front') === (b.side ?? 'front')
}

export function checkWallOccupancy(node: ProceduralItemNode, nodes: QueryNodes, bounds: Bounds) {
  let boxes = snapshots.get(nodes)
  if (!boxes && isImmutableNodeRecord(nodes)) {
    boxes = new Map()
    snapshots.set(nodes, boxes)
  }
  let previous: Bounds | undefined
  for (const other of queryNodes(nodes, { parentId: node.wallId })) {
    if (!isProceduralItem(other) || other.id === node.id || !sameFace(other, node)) continue
    let box = boxes?.get(other.id)
    if (!box) {
      box = wallBounds(other, nodes)
      boxes?.set(other.id, box)
    }
    if (bounds.min.some((_, i) => depth(bounds, box, i) <= 1e-6)) continue
    const current = nodes[node.id]
    if (
      isProceduralItem(current) &&
      sameFace(current, node) &&
      !current.metadata?.isNew &&
      !current.metadata?.isTransient
    ) {
      previous ??= wallBounds(current, nodes)
      const before = previous
      if (before.min.every((_, i) => depth(bounds, box, i) <= depth(before, box, i) + 1e-10))
        continue
    }
    throw new Error('Another design occupies this part of the wall')
  }
}
