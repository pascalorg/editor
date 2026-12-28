import {
  type DoorNode,
  type FloorplanGeometry,
  type GeometryContext,
  resolveOpeningFrameDepth,
  WallNode,
  type WindowNode,
} from '@pascal-app/core'

const detachedPlanWall = WallNode.parse({
  id: 'wall_detached-opening-plan',
  start: [0, 0],
  end: [1, 0],
})

/** Reuse the opening's real symbol when its placement ghost has no wall yet. */
export function buildDetachedOpeningPlan<N extends DoorNode | WindowNode>(
  node: N,
  ctx: GeometryContext,
  build: (node: N, ctx: GeometryContext) => FloorplanGeometry | null,
): FloorplanGeometry | null {
  if (ctx.parent?.type !== 'level') return null
  const [x, y, z] = node.position
  const wall = {
    ...detachedPlanWall,
    parentId: node.parentId,
    start: [x - node.width / 2, z] as [number, number],
    end: [x + node.width / 2, z] as [number, number],
  }
  // This is only the pure plan builder's context, never a scene node or a mesh.
  return build(
    { ...node, parentId: wall.id, wallId: wall.id, position: [node.width / 2, y, 0] },
    { ...ctx, parent: wall, siblings: [], levelData: undefined },
  )
}

/**
 * Where an opening's plan symbol sits across its wall. A centred opening keeps
 * the long-standing symbol: centred in the cutout, as deep as the wall. An
 * opening offset from the centre plane draws its frame at that offset with its
 * resolved frame depth, like the 3D
 * renderer; the builder then also draws the cutout, because the wall is still
 * cut through its whole thickness.
 */
export function resolveOpeningPlanPlane(
  opening: Pick<DoorNode | WindowNode, 'position' | 'frameDepth'>,
  wallThickness: number,
): { offset: number; depth: number } {
  const offset = opening.position[2] ?? 0
  const frameDepth = resolveOpeningFrameDepth(opening, wallThickness)
  if (offset === 0 || !(frameDepth > 0)) return { offset: 0, depth: wallThickness }
  return { offset, depth: frameDepth }
}
