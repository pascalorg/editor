import {
  type AnyNode,
  type AnyNodeId,
  groupPortMoves,
  type HandleEditPlan,
  isNativeWall,
  linksOf,
  nodeRegistry,
  noWallEdit,
  planWallLines,
  pushedWallLines,
  queryNodes,
  readWallLevel,
  sameWallPoint,
  seatedWall,
  supportsPortLinks,
  type WallLevel,
  type WallLine,
  type WallNode,
  type WallReason,
  type WallTopologyChanges,
  wallEdit,
  withPortTopologyLinks,
} from '@pascal-app/core'
import { patchWith } from '../../lib/node-with'
import { wordedWallEdit } from '../../lib/wall-edit'
import {
  collectParticipants,
  type GroupPatch,
  groupUpdates,
  type ParticipantStart,
  type Vec2,
  type Vec3,
} from './group-transform-shared'

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
type Update = { id: AnyNodeId; data: Partial<AnyNode> }

/** Where a group is taken: turned about its pivot (atan2 x→z), then carried by. */
export type GroupPlace = { turn: number; by: Vec2 }

const isLine = (node: AnyNode): node is AnyNode & { start: Vec2; end: Vec2 } =>
  'start' in node && 'end' in node && Array.isArray(node.start) && Array.isArray(node.end)

/** A node as the group carries it whole. Yaw turns against the bearing. */
function carriedStart(
  start: ParticipantStart,
  carry: (point: Vec2) => Vec2,
  turn: number,
): Record<string, unknown> {
  if (start.kind === 'endpoint') return { start: carry(start.start), end: carry(start.end) }
  if (start.kind === 'polygon')
    return {
      polygon: start.polygon.map(carry),
      ...(start.holes && { holes: start.holes.map((hole) => hole.map(carry)) }),
    }
  const [x, z] = carry([start.position[0], start.position[2]])
  return {
    position: [x, start.position[1], z],
    rotation:
      start.kind === 'vec3'
        ? [start.rotation[0], start.rotation[1] - turn, start.rotation[2]]
        : start.rotation - turn,
  }
}

/** A pipe, duct or fitting that hangs between carried nodes, carried with them. */
function carriedPort(node: AnyNode, carry: (point: Vec2) => Vec2, turn: number): Partial<AnyNode> {
  const at = ([x, y, z]: Vec3): Vec3 => {
    const [nx, nz] = carry([x, z])
    return [nx, y, nz]
  }
  if ('path' in node) return { path: (node.path as Vec3[]).map(at) } as Partial<AnyNode>
  const { position, rotation } = node as AnyNode & { position: Vec3; rotation: Vec3 }
  return patchWith(
    { position: at(position) },
    Array.isArray(rotation) && { rotation: [rotation[0], rotation[1] - turn, rotation[2]] },
  )
}

type Read = {
  nodes: Nodes
  level: WallLevel
  starts: ParticipantStart[]
  walls: WallNode[]
  own: ReadonlySet<string>
  /** Fences and invisible walls that end at a corner of the group. */
  neighbours: (AnyNode & { start: Vec2; end: Vec2 })[]
  ports: ReturnType<typeof groupPortMoves>
}

/**
 * What carrying or turning a group makes of the scene, for each place it is taken to: one edit,
 * the same as for one wall where it has walls. Always read from the scene as it stands.
 */
export function groupPlanner({
  ids,
  levelId,
  pivot,
  copies = false,
}: {
  ids: readonly string[]
  levelId: string | null
  pivot: Vec2
  /** Copies still in hand stand nowhere yet: nothing is joined to them. */
  copies?: boolean
}): (nodes: Nodes, place: GroupPlace) => HandleEditPlan {
  let last: Read | null = null
  const read = (nodes: Nodes): Read => {
    if (last?.nodes === nodes) return last
    const starts = collectParticipants(ids, nodes, levelId)
    const own = new Set<string>(starts.map(({ id }) => id))
    const members = starts.flatMap(({ id }) => (nodes[id] ? [nodes[id]] : []))
    const fresh = copies ? own : new Set<string>()
    last = {
      nodes,
      level: readWallLevel(nodes, levelId, { fresh }),
      starts,
      own,
      walls: members.filter(isNativeWall),
      neighbours: copies
        ? []
        : queryNodes(nodes, { parentId: levelId }).filter(
            (node): node is Read['neighbours'][number] =>
              isLine(node) && !isNativeWall(node) && !own.has(node.id),
          ),
      ports: groupPortMoves(copies ? [] : members, nodes as Record<string, AnyNode>),
    }
    return last
  }

  return (nodes, { turn, by }) => {
    const { level, starts, walls, own, neighbours, ports } = read(nodes)
    if (!copies && Math.abs(turn) < 1e-9 && Math.hypot(...by) < 1e-9)
      return wordedWallEdit(noWallEdit(null))
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)]
    const carry = ([x, z]: Vec2): Vec2 => {
      const [dx, dz] = [x - pivot[0], z - pivot[1]]
      return [pivot[0] + dx * cos - dz * sin + by[0], pivot[1] + dx * sin + dz * cos + by[1]]
    }
    // Walls alone each move square to themselves, as one does by its own grip.
    const pushed = !copies && walls.length === starts.length && Math.abs(turn) < 1e-9
    const lines: Map<string, WallLine> = pushed
      ? pushedWallLines(walls, by)
      : new Map(walls.map((wall) => [wall.id, { start: carry(wall.start), end: carry(wall.end) }]))

    let planned: WallTopologyChanges = { create: [], update: [], delete: [] }
    let stuck: WallReason | null = null
    if (copies)
      planned.update = walls.map((wall) => {
        const line = lines.get(wall.id)!
        return { id: wall.id, data: { ...line, ...seatedWall({ ...wall, ...line }, nodes) } }
      })
    else if (walls.length)
      ({ changes: planned, stuck } = planWallLines(level, lines, { rigid: !pushed, except: own }))

    const patches: GroupPatch[] = starts.flatMap((start) =>
      lines.has(start.id) ? [] : [[start.id, carriedStart(start, carry, turn)] as const],
    )
    const ends = starts.flatMap((start) => {
      if (start.kind !== 'endpoint') return []
      const line =
        lines.get(start.id) ?? ({ start: carry(start.start), end: carry(start.end) } as WallLine)
      return (['start', 'end'] as const).map((end) => ({ from: start[end], to: line[end] }))
    })
    if (ends.length)
      for (const node of neighbours) {
        const at = (point: Vec2) => ends.find(({ from }) => sameCorner(from, point))?.to ?? point
        const line = { start: at(node.start), end: at(node.end) }
        if (!(sameWallPoint(line.start, node.start) && sameWallPoint(line.end, node.end)))
          patches.push([node.id as AnyNodeId, line])
      }

    const wallPatches = planned.update.flatMap(({ id, data }): GroupPatch[] =>
      isNativeWall(nodes[id]) ? [[id, data as Record<string, unknown>]] : [],
    )
    const moved = groupUpdates([...wallPatches, ...patches], nodes as Record<string, AnyNode>)
    const others = moved.filter(({ id }) => !isNativeWall(nodes[id]))
    const carried = new Map(others.map(({ id, data }) => [id as string, data]))
    const followed = ports(carried, (node) => carriedPort(node, carry, turn))
    const rest = withOpenedJoints(nodes, [...others, ...followed])

    if (
      !starts.some(({ id }) => {
        const node = nodes[id]
        return node && nodeRegistry.forNode(node)?.capabilities.boundsRooms
      })
    )
      return {
        changes: { create: [], update: rest, delete: [] },
        writes: rest.map(({ id, data }) => [id, data]),
        drafts: [],
      }
    const edit = wordedWallEdit(
      wallEdit(level, { ...planned, update: [...rest, ...planned.update] }, { stuck }),
    )
    const writes = new Map(rest.map(({ id, data }) => [id, data]))
    for (const [id, data] of edit.writes) writes.set(id, patchWith(writes.get(id), data))
    return { ...edit, writes: [...writes] }
  }
}

/** Ends this close are at the same corner: looser than the store's own tolerance. */
const JUNCTION_EPS = 1e-4
const sameCorner = (a: Vec2, b: Vec2) =>
  Math.abs(a[0] - b[0]) <= JUNCTION_EPS && Math.abs(a[1] - b[1]) <= JUNCTION_EPS

/** Joints of pipes and ducts the edit pulls apart are stored open, never as linked. */
function withOpenedJoints(nodes: Nodes, updates: readonly Update[]): Update[] {
  const near = updates.flatMap(({ id }) => {
    const node = nodes[id]
    return node && supportsPortLinks(node) ? [node] : []
  })
  if (!near.length) return [...updates]
  const known: Record<string, AnyNode> = {}
  const know = (id: string) => {
    const node = nodes[id as AnyNodeId]
    if (node) known[id] = node
  }
  for (const { id } of updates) know(id)
  for (const node of near) for (const { target } of linksOf(node)) know(target)
  const changes: { update: Update[] } = { update: [...updates] }
  return withPortTopologyLinks(known, changes).update
}
