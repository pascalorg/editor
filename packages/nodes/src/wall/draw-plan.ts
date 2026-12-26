import {
  type AnyNode,
  type AnyNodeId,
  changedNodeKeys,
  DEFAULT_LEVEL_HEIGHT,
  type DrawnOutline,
  editRecord,
  generateId,
  defaultI18n as i18n,
  isNativeWall,
  type PlacementEditPlan,
  planSeparatorInsertion,
  planWallInsertion,
  planWallRectangle,
  queryWalls,
  railingWallDefaults,
  readWallLevel,
  resolveWallConstruction,
  uncoveredWallSegments,
  type WallConstructionOptions,
  type WallNode,
  type WallPlanPoint,
  type WallTopologyChanges,
  wallClosesRoom,
  wallEdit,
  wallsDoubled,
  withPlannedIds,
} from '@pascal-app/core'
import {
  chainEndJoinsExistingWall,
  getWallLineKind,
  INVISIBLE_WALL_DRAFT_THICKNESS,
  useEditor,
  wallReason,
} from '@pascal-app/editor'

type Nodes = Record<AnyNodeId, AnyNode>
type Drawn = DrawnOutline & { run: NonNullable<DrawnOutline['run']> }

/** The generic wall a draft is drawn as before a type says otherwise. */
const DRAFT_THICKNESS = 0.1

/** What the armed tool draws every wall with: the line kind's own fields, else the armed type's. */
const drawnFields = (): Partial<WallNode> =>
  getWallLineKind() === 'railing'
    ? railingWallDefaults()
    : ((useEditor.getState().toolDefaults.wall as Partial<WallNode> | undefined) ?? {})

const drawnHeight = (nodes: Readonly<Record<string, AnyNode>>, levelId: string | null) => {
  const { height } = drawnFields()
  if (typeof height === 'number') return height
  const level = levelId ? nodes[levelId] : undefined
  return (level?.type === 'level' ? level.height : undefined) ?? DEFAULT_LEVEL_HEIGHT
}

/** The size the drafted sides are shown at. */
export function wallDraftLook(
  node: WallNode,
  { nodes }: { nodes: Readonly<Record<string, AnyNode>> },
): Partial<WallNode> {
  return {
    height: drawnHeight(nodes, node.parentId),
    thickness:
      getWallLineKind() === 'invisible'
        ? INVISIBLE_WALL_DRAFT_THICKNESS
        : (drawnFields().thickness ?? DRAFT_THICKNESS),
  }
}

/** A planner's operations as one placement: only the fields that differ are written. */
function placementOf(
  nodes: Nodes,
  levelId: AnyNodeId,
  { create, update, delete: removed }: WallTopologyChanges,
  primary: string | undefined,
  complete: boolean,
): PlacementEditPlan<WallNode> {
  const gone = new Set<string>(removed)
  const created = new Map(
    create
      .filter(({ node }) => !gone.has(node.id))
      .map(({ node, parentId }) => [
        node.id as string,
        { ...node, parentId: parentId ?? node.parentId },
      ]),
  )
  const changes: { id: string; data: Partial<AnyNode> }[] = []
  for (const { id, data } of update) {
    if (gone.has(id)) continue
    const fresh = created.get(id)
    if (fresh) {
      created.set(id, { ...fresh, ...data } as typeof fresh)
      continue
    }
    const before = nodes[id] as Record<string, unknown> | undefined
    const differs = Object.entries(data).filter(([key, value]) => before?.[key] !== value)
    if (before && differs.length)
      changes.push({ id, data: Object.fromEntries(differs) as Partial<AnyNode> })
  }
  const node = (primary && created.get(primary)) || [...created.values()].at(-1)
  if (!node) throw alreadyHere()
  return {
    node: node as AnyNode as WallNode,
    creates: [...created.values()]
      .filter((entry) => entry.id !== node.id)
      .map((entry) => ({ node: entry as AnyNode, parentId: entry.parentId })),
    changes,
    removals: [...gone].filter((id) => nodes[id as AnyNodeId]),
    complete,
    get rooms() {
      return wallEdit(
        readWallLevel(nodes, levelId),
        { create, update: changes as WallTopologyChanges['update'], delete: removed },
        {},
      ).rooms
    },
  }
}

const constructionOf = (
  nodes: Nodes,
  levelId: AnyNodeId,
  { source, run }: Drawn,
): WallConstructionOptions => ({
  // A single wall may stand no higher than what its last click pointed at.
  ...(source !== 'rectangle' && {
    supportCap: source === 'line' ? run.cap : run.base.elevation,
    constructionSourceNodeId: run.base.sourceNodeId,
    flatConstructionBase: run.base.flat,
  }),
  preferredSupportSlabId: run.base.supportSlabId,
  constructionElevation: run.base.elevation,
  constructionHeight: drawnHeight(nodes, levelId),
})

/** The planned walls settled on what they stand on, in the operations that create them. */
function settled(
  nodes: Nodes,
  levelId: AnyNodeId,
  changes: WallTopologyChanges,
  walls: readonly WallNode[],
  drawn: Drawn,
): WallTopologyChanges {
  const { walls: standing, sourceSupportUpdate } = resolveWallConstruction(
    nodes,
    levelId,
    walls,
    constructionOf(nodes, levelId, drawn),
  )
  const byId = new Map(standing.map((wall) => [wall.id as string, wall]))
  return {
    ...changes,
    create: changes.create.map((op) => ({ ...op, node: byId.get(op.node.id) ?? op.node })),
    update: sourceSupportUpdate ? mergeUpdate(changes.update, sourceSupportUpdate) : changes.update,
  }
}

const mergeUpdate = (
  updates: WallTopologyChanges['update'],
  next: { id: AnyNodeId; data: object },
): WallTopologyChanges['update'] => [
  ...updates.filter(({ id }) => id !== next.id),
  {
    id: next.id,
    data: { ...updates.find(({ id }) => id === next.id)?.data, ...next.data } as Partial<AnyNode>,
  },
]

const wallsOn = (nodes: Nodes, levelId: AnyNodeId) => queryWalls(nodes, levelId)

function apply(record: Nodes, { create, update, delete: removed }: WallTopologyChanges) {
  for (const id of removed) delete record[id]
  for (const { node, parentId } of create)
    record[node.id] = { ...node, ...(parentId && { parentId }) } as AnyNode
  for (const { id, data } of update)
    if (record[id]) record[id] = { ...record[id], ...data } as AnyNode
}

/** Whether a drawn end stops the run: it tees into a wall it did not draw, or closes a room. */
const ends = (nodes: Nodes, levelId: AnyNodeId, last: WallNode, own: readonly string[]) => {
  const walls = wallsOn(nodes, levelId)
  return (
    chainEndJoinsExistingWall([last.end[0], last.end[1]], walls, [...own, last.id]) ||
    wallClosesRoom(walls, last)
  )
}

function planInvisible(
  nodes: Nodes,
  levelId: AnyNodeId,
  drawn: Drawn,
  start: WallPlanPoint,
  end: WallPlanPoint,
) {
  const plan = planSeparatorInsertion(nodes, {
    levelId,
    start,
    end,
    joinRadius: drawn.run.joinRadius,
    mintId: () => generateId('separator'),
  })
  return placementOf(
    nodes,
    levelId,
    plan?.changes ?? { create: [], update: [], delete: [] },
    plan?.separators.at(-1)?.id,
    true,
  )
}

const alreadyHere = () =>
  Error(i18n._({ id: 'node.wall.draw.alreadyHere', message: 'There is already a wall here.' }))

/** What is drawn meets the walls that stand; it never stands in one, and takes none over. */
function refuseDoubled(nodes: Nodes, levelId: AnyNodeId, drawn: readonly WallNode[]) {
  const standing = wallsOn(nodes, levelId)
  const there = standing.find((other) => drawn.some((wall) => wallsDoubled(wall, other)))
  if (there) throw Error(wallReason({ there }))
}

/** Whether `point` lies on the straight wall, within a millimetre. */
function liesOn(point: WallPlanPoint, { start, end }: WallNode): boolean {
  const [dx, dz] = [end[0] - start[0], end[1] - start[1]]
  const squared = dx * dx + dz * dz
  if (!squared) return false
  const t = ((point[0] - start[0]) * dx + (point[1] - start[1]) * dz) / squared
  if (t < -1e-6 || t > 1 + 1e-6) return false
  return Math.hypot(start[0] + t * dx - point[0], start[1] + t * dz - point[1]) <= 1e-3
}

/**
 * Sides planned one after another against a scratch record: each joins the one before, divides
 * what it tees into and is built only where no wall stands yet. A later side can cut an earlier
 * one: the pieces are still the drawing's, and take its construction.
 */
function planRun(nodes: Nodes, levelId: AnyNodeId, drawn: Drawn, corners: WallPlanPoint[]) {
  const scratch = editRecord<AnyNode>(nodes) as Nodes
  const own = new Set<string>()
  let lastId: string | undefined
  const side = (start: WallPlanPoint, end: WallPlanPoint) => {
    const result = planWallInsertion(scratch, {
      levelId,
      start,
      end,
      joinRadius: drawn.run.joinRadius,
      wallDefaults: drawnFields(),
      keepDivided: true,
      byHand: true,
    })
    if (!result.ok) return
    const before = [...own].map((id) => scratch[id as AnyNodeId] as WallNode)
    const { changes, insertedWalls } = result.plan
    apply(scratch, changes)
    const inserted = new Set<string>(insertedWalls.map((wall) => wall.id))
    for (const { node } of changes.create)
      if (
        isNativeWall(node) &&
        (inserted.has(node.id) ||
          before.some((wall) => liesOn(node.start, wall) && liesOn(node.end, wall)))
      )
        own.add(node.id)
    lastId = insertedWalls.at(-1)?.id ?? lastId
  }
  for (const [index, end] of corners.slice(1).entries())
    for (const [from, to] of uncoveredWallSegments(corners[index]!, end, wallsOn(scratch, levelId)))
      side(from, to)
  const walls = [...own].flatMap((id) => {
    const wall = scratch[id as AnyNodeId]
    return isNativeWall(wall) ? [wall] : []
  })
  if (!walls.length) {
    const [[ax, az], [bx, bz]] = [corners[0]!, corners[1]!]
    const there = wallsOn(nodes, levelId).find((wall) =>
      liesOn([(ax + bx) / 2, (az + bz) / 2], wall),
    )
    if (there) throw Error(wallReason({ there }))
  }
  refuseDoubled(nodes, levelId, walls)
  const last = lastId ? scratch[lastId as AnyNodeId] : undefined
  const touched = [...changedNodeKeys(nodes, scratch)] as AnyNodeId[]
  const changes: WallTopologyChanges = {
    create: touched
      .filter((id) => scratch[id] && !nodes[id])
      .map((id) => ({ node: scratch[id]!, parentId: scratch[id]!.parentId as AnyNodeId })),
    update: touched
      .filter((id) => scratch[id] && nodes[id])
      .map((id) => ({ id, data: scratch[id]! as Partial<AnyNode> })),
    delete: touched.filter((id) => nodes[id] && !scratch[id]),
  }
  return placementOf(
    nodes,
    levelId,
    settled(nodes, levelId, changes, walls, drawn),
    lastId,
    isNativeWall(last) && ends(scratch, levelId, last, [...drawn.run.placed, ...own]),
  )
}

/** What a drawing with the wall tool makes: a line, a rectangle, or a run of sides. */
export function planDrawnWalls(
  node: WallNode,
  source: Readonly<Record<string, AnyNode>>,
  outline?: DrawnOutline,
): PlacementEditPlan<WallNode> {
  const levelId = node.parentId as AnyNodeId | null
  if (!outline?.run || !levelId) return { node }
  return withPlannedIds(source, () => drawnPlan(source as Nodes, levelId, outline as Drawn))
}

function drawnPlan(nodes: Nodes, levelId: AnyNodeId, outline: Drawn): PlacementEditPlan<WallNode> {
  const points = outline.polygon.map(([x, z]): WallPlanPoint => [x, z])
  if (outline.source === 'rectangle') {
    const plan = planWallRectangle(nodes, {
      levelId,
      start: points[0]!,
      end: points[2]!,
      wallDefaults: drawnFields(),
      keepDivided: true,
    })
    refuseDoubled(nodes, levelId, plan.walls)
    return placementOf(
      nodes,
      levelId,
      settled(nodes, levelId, plan.changes, plan.walls, outline),
      plan.walls.at(-1)?.id,
      true,
    )
  }
  if (outline.source === 'polygon')
    return planRun(nodes, levelId, outline, outline.open ? points : [...points, points[0]!])
  const [start, end] = [points[0]!, points[1]!]
  return getWallLineKind() === 'invisible'
    ? planInvisible(nodes, levelId, outline, start, end)
    : planRun(nodes, levelId, outline, [start, end])
}
