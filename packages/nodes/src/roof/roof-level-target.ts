import {
  type AnyNode,
  type AnyNodeId,
  getLevelElevations,
  isNativeWall,
  isRoofLevel,
  type LevelNode,
  type PlacementEditPlan,
  planRoofLevel,
  type RoofHostFootprint,
  type RoofHostRefusal,
  type RoofNode,
  type RoofSegmentNode,
  resolveRoofElevation,
  seatRoofs,
  standsOverStorey,
  useScene,
} from '@pascal-app/core'
import { applySceneChanges } from '@pascal-app/core/agent-operations'
import { roofRefusalWords, selectPlacedNode, useFloorplanMode } from '@pascal-app/editor'

/**
 * Where a roof drawn by hand goes, by core's rule for every roof writer (`planRoofLevel`): on the
 * level directly above the storey whose walls carry it, which over the top storey is the
 * building's roof level, created or declared in the same undo step as the roof.
 */
export type RoofLevelTarget = {
  levelId: LevelNode['id']
  create: { node: AnyNode; parentId?: AnyNodeId }[]
  update: { id: AnyNodeId; data: Partial<AnyNode> }[]
  /** The scene with the target written, to resolve the roof's elevation against. */
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
}

/** A roof drawn by hand, in the plan of the level it was drawn on: its footprint and form. */
export type DrawnRoof = {
  center: [number, number]
  /** Along plan x and z (a cone: its diameter both ways). */
  width: number
  depth: number
  roofType: string
}

/** Whether a roof drawn on a walled level stands over that storey (core's `standsOverStorey`). */
function overStorey(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  levelId: LevelNode['id'],
  drawn: DrawnRoof,
): boolean {
  const level = nodes[levelId]
  if (level?.type !== 'level' || !level.children.some((id) => isNativeWall(nodes[id]))) return false
  return standsOverStorey(nodes, levelId, {
    cx: drawn.center[0],
    cz: drawn.center[1],
    yaw: 0,
    hw: drawn.width / 2,
    hd: drawn.depth / 2,
    reach: { x: 0, z: 0 },
    roofType: drawn.roofType,
    peak: 0,
  })
}

/** The target of a roof carried by `storeyId`'s walls, `roofHeight` its rise over its eaves. */
export function roofLevelTarget(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  storeyId: LevelNode['id'],
  roofHeight: number,
  footprint?: RoofHostFootprint,
): RoofLevelTarget | RoofHostRefusal {
  const plan = planRoofLevel(nodes, storeyId, roofHeight, footprint)
  if (plan.kind === 'refuse') return plan
  const create =
    plan.kind === 'roof' && plan.create
      ? [{ node: plan.create, parentId: (plan.create.parentId ?? undefined) as AnyNodeId }]
      : []
  const update = (plan.kind === 'roof' ? plan.update : []).map(({ id, data }) => ({
    id: id as AnyNodeId,
    data: data as Partial<AnyNode>,
  }))
  return {
    levelId: plan.levelId as LevelNode['id'],
    create,
    update,
    nodes: create.length || update.length ? applySceneChanges(nodes, { create, update }) : nodes,
  }
}

/**
 * The target of a roof drawn on the armed level: over that storey (`overStorey`), the level above
 * its walls; else the level itself (a porch on its posts, an empty upper level or the roof level,
 * already above what it covers).
 */
export function drawnRoofLevelTarget(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  levelId: LevelNode['id'],
  roofHeight: number,
  drawn: DrawnRoof,
  footprint?: RoofHostFootprint,
): RoofLevelTarget | RoofHostRefusal {
  const effectiveFootprint: RoofHostFootprint | undefined =
    footprint && footprint.length > 0
      ? footprint
      : drawn.width > 0 && drawn.depth > 0
        ? [
            [
              [drawn.center[0] - drawn.width / 2, drawn.center[1] - drawn.depth / 2],
              [drawn.center[0] + drawn.width / 2, drawn.center[1] - drawn.depth / 2],
              [drawn.center[0] + drawn.width / 2, drawn.center[1] + drawn.depth / 2],
              [drawn.center[0] - drawn.width / 2, drawn.center[1] + drawn.depth / 2],
            ],
          ]
        : undefined
  return overStorey(nodes, levelId, drawn)
    ? roofLevelTarget(nodes, levelId, roofHeight, effectiveFootprint)
    : { levelId, create: [], update: [], nodes }
}

/**
 * How a roof drawn on the armed level stands: lifted onto the roof level over the armed storey, on
 * that storey's walls, following their height as a roof over a room does; anywhere else (a lower
 * wing's storey above, an empty level) on the level plane it was drawn on.
 */
export function drawnRoofSupport(
  target: RoofLevelTarget,
  armedLevelId: string,
): NonNullable<RoofNode['support']> {
  return target.levelId !== armedLevelId && isRoofLevel(target.nodes[target.levelId as AnyNodeId])
    ? { kind: 'walls' }
    : { kind: 'level' }
}

/** A roof's eave on the wall tops under it, read with the roof written into the target's scene. */
export function seatedRoofElevation(
  target: RoofLevelTarget,
  roof: RoofNode,
  segments: RoofSegmentNode[],
): number {
  const seated = applySceneChanges(target.nodes, {
    create: [
      { node: roof, parentId: target.levelId as AnyNodeId },
      ...segments.map((segment) => ({ node: segment as AnyNode, parentId: roof.id as AnyNodeId })),
    ],
  })
  return resolveRoofElevation(seated[roof.id as AnyNodeId] as RoofNode, seated)
}

/** How far above the armed level a target sits (m), to draw the roof's ghost where it lands. */
export function roofLevelTargetOffset(target: RoofLevelTarget, armedLevelId: string): number {
  const elevations = getLevelElevations(target.nodes as Record<AnyNodeId, AnyNode>)
  return (elevations.get(target.levelId)?.baseY ?? 0) - (elevations.get(armedLevelId)?.baseY ?? 0)
}

/** A roof write as one placement edit plan; updates that change a parent are its transfers. */
export function roofEditPlan(
  nodeId: string,
  edit: {
    create: readonly { node: AnyNode; parentId?: AnyNodeId }[]
    update?: readonly { id: AnyNodeId; data: Partial<AnyNode> }[]
  },
): PlacementEditPlan {
  const placed = edit.create.find(({ node }) => node.id === nodeId)
  if (!placed) throw Error(`The roof plan does not create "${nodeId}".`)
  const changes: { id: string; data: Partial<AnyNode> }[] = []
  const transfers: { id: string; parentId: string }[] = []
  for (const { id, data } of edit.update ?? []) {
    const { parentId, ...rest } = data as Partial<AnyNode> & { parentId?: string | null }
    if (typeof parentId === 'string') transfers.push({ id, parentId })
    if (Object.keys(rest).length || typeof parentId !== 'string')
      changes.push({ id, data: rest as Partial<AnyNode> })
  }
  return {
    node: { ...placed.node, parentId: placed.parentId ?? placed.node.parentId } as AnyNode,
    creates: edit.create
      .filter((entry) => entry !== placed)
      .map(({ node, parentId }) => ({ node, parentId: parentId ?? node.parentId ?? null })),
    changes,
    transfers,
  }
}

/** The plan of a roof's nodes with its target level: the level first, then `ops` in order. */
export function roofTargetPlan(
  target: RoofLevelTarget,
  ops: { node: AnyNode; parentId?: AnyNodeId }[],
): PlacementEditPlan {
  return roofEditPlan(ops[0]!.node.id, {
    create: [...target.create, ...ops],
    update: target.update,
  })
}

/**
 * The plan of a roof edit through the seat every roof writer runs (`seatRoofs`): a segment added
 * to a roof held by a storey that puts it on that storey's walls takes the roof to the level
 * above them, as a transfer in the same plan. The plan selects the created node.
 */
export function seatedRoofPlan(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  nodeId: string,
  edit: { create: { node: AnyNode; parentId?: AnyNodeId }[] },
): PlacementEditPlan | RoofHostRefusal {
  const seated = seatRoofs(nodes, {
    ...edit,
    update: [] as { id: AnyNodeId; data: Partial<AnyNode> }[],
  })
  if ('kind' in seated) return seated
  const { changes } = seated
  return roofEditPlan(nodeId, { create: changes.create ?? [], update: changes.update ?? [] })
}

/**
 * A roof edit from the plan or an inspector (a move, a turn, a resize, a field), committed through
 * the seat (`seatRoofs`) in one store call: an edit that puts a storey-held roof on its walls takes
 * it to the level above them, and the selection follows `selectId` there. Refused, nothing is
 * written and the person is told why.
 */
export function commitSeatedRoofEdit(
  update: { id: AnyNodeId; data: Partial<AnyNode> }[],
  /** Null for an edit of several roofs at once: the selection stays as it is. */
  selectId: AnyNodeId | null,
  /** Nodes the edit takes away with it, in the same step. */
  remove: AnyNodeId[] = [],
): RoofHostRefusal | null {
  const scene = useScene.getState()
  const seated = seatRoofs(scene.nodes, { update, delete: remove })
  if ('kind' in seated) {
    useFloorplanMode.getState().showNotice(roofRefusalWords(seated))
    return seated
  }
  const { changes, notes } = seated
  if (!notes.length && !remove.length) {
    scene.updateNodes(update)
    return null
  }
  scene.applyNodeChanges(changes)
  if (notes.length && selectId) selectPlacedNode(selectId)
  return null
}
