import {
  type AnyNode,
  type AnyNodeId,
  type DrawingPlan,
  getActiveRoofHeight,
  getLevelBelow,
  getWallArcData,
  isNativeRoof,
  type LevelNode,
  type PlacementEditPlan,
  queryNodes,
  type RoofHostRefusal,
  RoofNode,
  RoofSegmentNode,
  resolveLevelId,
  resolveRoofWallTopElevation,
  type WallNode,
} from '@pascal-app/core'
import { roofLevelTarget, roofTargetPlan } from './roof-level-target'

const DEFAULT_CONICAL_ROOF_PITCH = 40

function conicalSourceWallId(roof: RoofNode): unknown {
  const { metadata } = roof
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>).conicalSourceWallId
    : undefined
}

/** The construction-only operation never creates a second cone for the same wall. */
export function planConicalRoof(
  ...args: Parameters<typeof pickConicalRoof>
): PlacementEditPlan | null {
  const plan = pickConicalRoof(...args)
  return plan && 'node' in plan ? plan : null
}

/**
 * Pick a curved wall on the armed level or the one below. An existing cone selects its plane.
 * A new cone goes on the level directly above the wall's storey, or is refused where none takes it.
 */
export function pickConicalRoof(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  armedLevelId: LevelNode['id'],
  ids?: { roof: RoofNode['id']; segment: RoofSegmentNode['id'] },
): DrawingPlan | RoofHostRefusal | null {
  const arc = getWallArcData(wall)
  if (!(arc && nodes[armedLevelId]?.type === 'level')) return null
  const completeNodes = nodes as Record<string, AnyNode>
  const sourceLevelId = resolveLevelId(wall, completeNodes) as LevelNode['id']
  const levelBelowId = getLevelBelow(armedLevelId, completeNodes)?.id
  if (sourceLevelId !== armedLevelId && sourceLevelId !== levelBelowId) return null

  const roofs = queryNodes<RoofNode>(nodes, { type: 'roof' })
  const existing = roofs.find((roof) => isNativeRoof(roof) && conicalSourceWallId(roof) === wall.id)
  if (existing) {
    for (const id of existing.children) {
      const child = nodes[id]
      if (child?.type === 'roof-segment' && child.roofType === 'conical')
        return { selectExisting: child.id }
    }
    return null
  }
  const segment = RoofSegmentNode.parse({
    ...(ids && { id: ids.segment }),
    roofType: 'conical',
    width: arc.radius * 2,
    depth: arc.radius * 2,
    wallHeight: 0,
    pitch: DEFAULT_CONICAL_ROOF_PITCH,
    conicalStartAngle: arc.startAngle,
    conicalSweepAngle: arc.delta,
    conicalFullCircle: true,
  })
  const target = roofLevelTarget(nodes, sourceLevelId, getActiveRoofHeight(segment))
  if ('kind' in target) return target
  const roof = RoofNode.parse({
    ...(ids && { id: ids.roof }),
    name: `Roof ${roofs.length + 1}`,
    metadata: { conicalSourceWallId: wall.id },
    support: { kind: 'walls' },
    position: [
      arc.center.x,
      resolveRoofWallTopElevation(target.levelId, wall, target.nodes),
      arc.center.y,
    ],
    children: [segment.id],
  })

  return {
    ...roofTargetPlan(target, [
      { node: roof, parentId: target.levelId as AnyNodeId },
      { node: segment, parentId: roof.id as AnyNodeId },
    ]),
    // The cone itself carries the shape to edit.
    selection: [segment.id],
  }
}
