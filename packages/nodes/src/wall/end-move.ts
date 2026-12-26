import {
  type AnyNode,
  type AnyNodeId,
  carriedBy,
  editRecord,
  followJoins,
  type HandleEditPlan,
  isNativeWall,
  mayJoin,
  needsRoom,
  noWallEdit,
  planWallJoinEdit,
  planWallSplitAtPoint,
  queryNodes,
  readWallJoins,
  resolveMovedWallSupportSlabPatch,
  seatedWall,
  separatorsAlong,
  TUNING,
  type WallNode,
  type WallPlanPoint,
  type WallReason,
  wallEdit,
} from '@pascal-app/core'
import { isSnappingOff, wordedWallEdit } from '@pascal-app/editor'
import { type Line, lastThatFits, type Nodes, type WallLevel } from './edit-plan'

export type WallEnd = 'start' | 'end'
type Changes = {
  create: { node: AnyNode; parentId?: AnyNodeId }[]
  update: { id: AnyNodeId; data: Partial<AnyNode> }[]
  delete: AnyNodeId[]
}

const samePoint = (a: WallPlanPoint, b: WallPlanPoint) => a[0] === b[0] && a[1] === b[1]

/** Only direct end incidences follow. A through port can have unrelated taps. */
export function wallsAtEnd(wall: WallNode, end: WallEnd, beside: readonly WallNode[]): WallNode[] {
  const ids = new Set(
    wall.links
      .filter((link) => link.port === end && link.targetPort !== 'through')
      .map((link) => link.target),
  )
  return beside.filter((other) => ids.has(other.id))
}

function linkedEndUpdates(
  wall: WallNode,
  end: WallEnd,
  to: WallPlanPoint,
  linked: readonly WallNode[],
): (readonly [AnyNodeId, Partial<AnyNode>])[] {
  const updates = new Map<AnyNodeId, Partial<WallNode>>()
  for (const { port, target, targetPort } of wall.links) {
    if (port !== end || (targetPort !== 'start' && targetPort !== 'end')) continue
    if (target !== wall.id && !linked.some((other) => other.id === target)) continue
    const id = target as AnyNodeId
    updates.set(id, { ...updates.get(id), [targetPort]: to })
  }
  return [...updates]
}

/** The walls an end at `to` moves: the wall, those at its corner, those that end along any of them. */
function endLines(
  { nodes, wall, walls }: WallLevel,
  end: WallEnd,
  to: WallPlanPoint,
  detached: boolean,
) {
  const lines = new Map<string, Line>([[wall.id, { start: wall.start, end: wall.end, [end]: to }]])
  if (detached) return lines
  for (const [id, data] of linkedEndUpdates(wall, end, to, wallsAtEnd(wall, end, walls))) {
    const { start, end } = nodes[id] as WallNode
    lines.set(id, { start, end, ...lines.get(id), ...(data as Partial<Line>) })
  }
  followJoins(nodes, lines, new Set())
  return lines
}

/** Whether the doors and windows of every wall the end moves still have room. */
const endFits = (level: WallLevel, end: WallEnd, to: WallPlanPoint, detached: boolean) =>
  !needsRoom(endStuck(level, end, to, detached))
const endStuck = (level: WallLevel, end: WallEnd, to: WallPlanPoint, detached: boolean) =>
  carriedBy(level.nodes, endLines(level, end, to, detached), detached).stuck

/** How far a wall draws an end onto its line. */
const pull = () => (isSnappingOff() ? 1e-3 : TUNING.wall.touch)

/** The place on a wall the end already ends along, when the point is still on that wall. */
function stillAlong({ nodes, wall }: WallLevel, end: WallEnd, point: WallPlanPoint) {
  for (const { port, target, targetPort } of wall.links) {
    const host = nodes[target as AnyNodeId]
    if (port !== end || targetPort !== 'through' || !isNativeWall(host)) continue
    const [dx, dz] = [host.end[0] - host.start[0], host.end[1] - host.start[1]]
    const length = Math.hypot(dx, dz)
    const along = ((point[0] - host.start[0]) * dx + (point[1] - host.start[1]) * dz) / length
    if (along < TUNING.wall.touch || along > length - TUNING.wall.touch) continue
    const at: WallPlanPoint = [
      host.start[0] + (dx * along) / length,
      host.start[1] + (dz * along) / length,
    ]
    if (Math.hypot(point[0] - at[0], point[1] - at[1]) <= pull()) return at
  }
  return null
}

/**
 * One edit that puts a wall's end at a point: the walls at that corner come along, a wall the point
 * falls on is divided there so the two join, what the walls carry keeps its place, and each moved
 * wall elects the floor it stands on. `detached` leaves the corner and joins nothing; an `exact`
 * end, as a typed length puts it, is not drawn to a wall nearby. `shape` is what else the wall
 * becomes by it.
 */
export function planWallEndMove(
  level: WallLevel,
  end: WallEnd,
  point: WallPlanPoint,
  {
    detached,
    exact = false,
    stopped = null,
    shape,
  }: {
    detached: boolean
    exact?: boolean
    stopped?: WallReason | null
    shape?: Partial<WallNode>
  },
): HandleEditPlan {
  const { nodes, wall, walls } = level
  // The end leaves the point for a wall nearby only where the doors and windows still fit.
  const reaches = (to: WallPlanPoint) =>
    samePoint(to, point) ||
    endFits(level, end, to, detached) ||
    !endFits(level, end, point, detached)
  const tap = detached || exact ? null : stillAlong(level, end, point)
  const along = tap && reaches(tap) ? tap : null
  const split =
    detached || exact || tap
      ? null
      : planWallSplitAtPoint(nodes as Record<AnyNodeId, AnyNode>, {
          point,
          levelId: wall.parentId as AnyNodeId | null,
          ignoreWallIds: [...endLines(level, end, point, false).keys()],
          byHand: true,
          radius: pull(),
          keepDivided: true,
        })
  const joined = split?.ok && reaches(split.plan.point) ? split.plan : null
  const to = along ?? joined?.point ?? point
  const lines = endLines(level, end, to, detached)
  const { carried, stuck } = carriedBy(nodes, lines, detached)
  const changes = joined?.changes ?? { create: [], update: [], delete: [] }
  const after = editRecord(nodes)
  const updates = new Map<AnyNodeId, Partial<AnyNode>>()
  const update = (id: AnyNodeId, data: Partial<AnyNode>) => {
    updates.set(id, { ...updates.get(id), ...data } as Partial<AnyNode>)
    after[id] = { ...after[id], ...data } as AnyNode
  }
  for (const { id, data } of changes.update) update(id, data)
  for (const { node, parentId } of changes.create)
    after[node.id] = { ...node, parentId: parentId ?? node.parentId } as AnyNode

  // The split already projected the host's incidences. Join the dragged group
  // only at a unique snapped target, never by re-bucketing the final level.
  const pieces = [
    ...walls.map((w) => after[w.id]),
    ...changes.create.map((c) => after[c.node.id]),
  ].filter(isNativeWall)
  const before = readWallJoins(pieces, new Map(pieces.map((w) => [w.id, w.links])))
  const hits = new Map<object, readonly [string, WallEnd]>()
  // Snapped, the point can be another wall's very end already, where nothing is divided.
  if (joined || !(detached || exact || along))
    for (const other of pieces) {
      if (lines.has(other.id) || !mayJoin({ part: wall }, { part: other }, { nodes })) continue
      for (const port of ['start', 'end'] as const)
        if (samePoint(other[port], to))
          hits.set(before.atEnd(other.id, port) ?? other[port], [other.id, port])
    }
  for (const [id, line] of lines) {
    const was = nodes[id as AnyNodeId] as WallNode
    update(
      id as AnyNodeId,
      {
        ...(!samePoint(was.start, line.start) && { start: line.start }),
        ...(!samePoint(was.end, line.end) && { end: line.end }),
      } as Partial<AnyNode>,
    )
  }
  for (const [id, data] of carried) update(id, data)
  if (shape) update(wall.id as AnyNodeId, shape as Partial<AnyNode>)
  if (!detached)
    for (const { id, data } of separatorsAlong(level, new Map([[wall.id, lines.get(wall.id)!]])))
      update(id, data)
  // At another wall the corner leaves whatever it ended along; its own ends go on together.
  const source = [wall.id, end] as const
  const corner = [
    source,
    ...wall.links.flatMap(({ port, target, targetPort }): (readonly [string, WallEnd])[] =>
      port === end && (targetPort === 'start' || targetPort === 'end')
        ? [[target, targetPort]]
        : [],
    ),
  ]
  const joins = hits.size === 1
  const { forward } = planWallJoinEdit(
    before,
    pieces.map((w) => after[w.id] as WallNode),
    {
      release: detached ? [source] : joins ? corner : undefined,
      join: joins ? [...corner, ...hits.values()] : undefined,
    },
  )
  for (const [id, row] of forward.links) update(id as AnyNodeId, { links: [...row] })
  for (const id of lines.keys())
    update(
      id as AnyNodeId,
      seatedWall(after[id as AnyNodeId] as WallNode, after) as Partial<AnyNode>,
    )
  const create = changes.create.map((entry) => {
    updates.delete(entry.node.id)
    return { ...entry, node: after[entry.node.id]! }
  })
  return wordedWallEdit(
    wallEdit(
      level,
      {
        create,
        delete: [],
        update: [...updates].map(([id, data]) => ({ id, data })),
        divided: changes.divided,
      },
      { stuck, stopped, detached, held: wall.id },
    ),
  )
}

/** The end as it is dragged: at the point, or as far towards it as the doors and windows leave room. */
export function planWallEndDrag(
  level: WallLevel,
  end: WallEnd,
  point: WallPlanPoint,
  detached: boolean,
): HandleEditPlan {
  const stuck = endStuck(level, end, point, detached)
  const stopped = needsRoom(stuck) ? stuck : null
  const from = level.wall[end]
  const fits = (to: WallPlanPoint) => endFits(level, end, to, detached)
  const to = !stopped
    ? point
    : fits(from)
      ? lastThatFits(
          (t): WallPlanPoint => [
            from[0] + (point[0] - from[0]) * t,
            from[1] + (point[1] - from[1]) * t,
          ],
          fits,
        )
      : from
  return samePoint(to, from)
    ? wordedWallEdit(noWallEdit(stopped))
    : planWallEndMove(level, end, to, { detached, stopped })
}

/**
 * One edit that puts a whole wall somewhere on its own: the walls it met, and those that ended on
 * it, stay where they are and let go of it, and it joins nothing where it lands.
 */
export function planDetachedWallMove(
  nodes: Nodes,
  wallId: AnyNodeId,
  data: Pick<WallNode, 'start' | 'end'> & Partial<WallNode>,
): Changes {
  const wall = nodes[wallId]
  if (!isNativeWall(wall)) return { create: [], update: [], delete: [] }
  const moved = { ...wall, ...data } as WallNode
  const walls = queryNodes(nodes, { parentId: wall.parentId }).filter(isNativeWall)
  const { forward } = planWallJoinEdit(
    readWallJoins(walls, new Map(walls.map((entry) => [entry.id, entry.links]))),
    walls.map((entry) => (entry.id === wallId ? moved : entry)),
    {
      release: [
        [wallId, 'start'],
        [wallId, 'end'],
        ...wall.links.flatMap(({ port, target, targetPort }): (readonly [string, WallEnd])[] =>
          port === 'through' && (targetPort === 'start' || targetPort === 'end')
            ? [[target, targetPort]]
            : [],
        ),
      ],
    },
  )
  const rows = new Map(forward.links as Iterable<readonly [string, WallNode['links']]>)
  const links = rows.get(wallId)
  rows.delete(wallId)
  return {
    create: [],
    delete: [],
    update: [
      {
        id: wallId,
        data: {
          ...data,
          ...(links && { links: [...links] }),
          ...resolveMovedWallSupportSlabPatch(moved, nodes),
        } as Partial<AnyNode>,
      },
      ...[...rows].map(([id, row]) => ({
        id: id as AnyNodeId,
        data: { links: [...row] } as Partial<AnyNode>,
      })),
    ],
  }
}
