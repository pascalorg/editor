import { sceneRegistry } from '../../hooks/scene-registry/scene-registry'
import { resolveSupportSlabPatch } from '../../hooks/spatial-grid/support-host-patch'
import { surfaceCoordinates } from '../../intent/surface-charts'
import {
  placementSurface,
  resolveNodeSurfacePose,
  surfacePlanContains,
} from '../../intent/surface-placement'
import { relativeSurfaceFrame } from '../../intent/surfaces'
import { resolveBuildingForLevel } from '../../lib/node-ancestry'
import { frame, transformPoint } from '../../procedural-items/spatial'
import { worldPoses } from '../../procedural-items/world-pose'
import { carriedPlace, placeHolders, placeOf } from '../../registry/node-place'
import { capabilityOf, nodeRegistry } from '../../registry/registry'
import { queryNodes } from '../../runtime/node-queries'
import { editRecord } from '../../runtime/record-edits'
import type { AnyNode, AnyNodeId, WallNode } from '../../schema'
import { isNativeWall } from '../../schema/element-base-kinds'
import { isMoveLocked } from '../../services/movement'
import { groupPortMoves } from '../../services/port-connectivity'
import { linksOf, supportsPortLinks, withPortTopologyLinks } from '../../services/port-links'
import { isDerivedNode } from '../../store/derived-node-guard'
import useScene from '../../store/use-scene'
import type { WallTopologyChanges } from '../../systems/wall/wall-topology'
import {
  noWallEdit,
  planWallLines,
  pushedWallLines,
  readWallLevel,
  sameWallPoint,
  seatedWall,
  type WallEdit,
  type WallLevel,
  type WallLine,
  type WallReason,
  wallEdit,
} from './wall-edit'

type Vec2 = [number, number]
type Vec3 = [number, number, number]

const isVec3 = (v: unknown): v is Vec3 =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number')

// A selected node qualifies when it belongs to the active level's horizontal
// frame: either parented to that level, or declared building-scoped and parented
// to the active level's building. Doors/windows parent to their wall, so they're
// excluded here and ride their wall.
function isInGroupTransformScope(
  node: AnyNode | undefined,
  levelId: string | null,
  sceneNodes: Readonly<Record<string, AnyNode | undefined>>,
): boolean {
  if (!node || !levelId) return false
  if (node.parentId === levelId) return true

  if (nodeRegistry.forNode(node)?.floorplanScope !== 'building') {
    return false
  }

  const buildingId = resolveBuildingForLevel(
    levelId as AnyNodeId,
    sceneNodes as Record<AnyNodeId, AnyNode>,
  )
  return Boolean(buildingId && node.parentId === buildingId)
}

/** An elevator saved before it had a position or a turn has those it is shown at. */
function standing(node: AnyNode): AnyNode {
  const { position, rotation } = node as { position?: unknown; rotation?: unknown }
  if (node.type !== 'elevator' || (isVec3(position) && typeof rotation === 'number')) return node
  const object = sceneRegistry.nodes.get(node.id)
  return {
    ...node,
    position: isVec3(position) ? position : (object?.position.toArray() ?? [0, 0, 0]),
    rotation: typeof rotation === 'number' ? rotation : (object?.rotation.y ?? 0),
  } as AnyNode
}

/** Whether a group carries the node: one on its level that says where it stands there. */
export function isCarried(
  node: AnyNode | undefined,
  levelId: string | null,
  sceneNodes: Readonly<Record<string, AnyNode | undefined>>,
): node is AnyNode {
  if (!node || !isInGroupTransformScope(node, levelId, sceneNodes) || isMoveLocked(node))
    return false
  // The floor and the ceiling of a room are where its walls put them.
  return !isDerivedNode(node) && placeOf(standing(node)) !== undefined
}

/**
 * The selected nodes a group carries: doors and windows ride their wall, and one with a point
 * bound to something that stays (a measurement from a wall) stays with it.
 */
export function groupParticipants(
  ids: readonly string[],
  levelId: string | null,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): string[] {
  const carried = ids.filter((id) => isCarried(nodes[id], levelId, nodes))
  const stays = (id: string) => {
    const seen = new Set<string>()
    for (let at = nodes[id]; at && !seen.has(at.id); at = nodes[at.parentId ?? '']) {
      if (carried.includes(at.id)) return false
      seen.add(at.id)
    }
    return !!nodes[id]
  }
  return carried.filter((id) => !placeHolders(nodes[id]!).some(stays))
}

// The selected participants as they stand, with what rides them in the same frame.
export function collectParticipants(
  ids: readonly string[],
  sceneNodes: Readonly<Record<string, AnyNode | undefined>>,
  levelId: string | null,
): AnyNode[] {
  return withRiders(
    groupParticipants(ids, levelId, sceneNodes).map((id) => sceneNodes[id]!),
    sceneNodes,
  )
}

function withRiders(
  nodes: readonly AnyNode[],
  sceneNodes: Readonly<Record<string, AnyNode | undefined>>,
): AnyNode[] {
  const carried = new Map<string, AnyNode>(nodes.map((node) => [node.id, standing(node)]))
  // An outline (a slab, a ceiling) has no frame of its own, so what hangs from it is stored on the
  // level too. What hangs from a wall rides the wall.
  for (const host of [...carried.values()]) {
    if (isVec3((host as { position?: unknown }).position) || !('polygon' in host)) continue
    for (const id of (host as { children?: string[] }).children ?? []) {
      const child = sceneNodes[id]
      if (child && !carried.has(id) && isVec3((child as { position?: unknown }).position))
        carried.set(id, standing(child))
    }
  }
  return [...carried.values()]
}

/** One node taken elsewhere on its level by itself: what a group writes of it and what rides it. */
export function carriedNode(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  carry: (point: Vec2) => Vec2,
  turn?: (yaw: number) => number,
): Update[] {
  return groupUpdates(
    withRiders([node], nodes).map(
      (start) => [start.id, carriedPlace(start, carry, turn) as Record<string, unknown>] as const,
    ),
    nodes,
  )
}

// Per-node field patch: where the group takes one node.
type GroupPatch = readonly [AnyNodeId, Record<string, unknown>]

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
type Update = { id: AnyNodeId; data: Partial<AnyNode> }

/** Where a group is taken: turned about its pivot (atan2 x→z), then carried by. */
export type GroupPlace = { turn: number; by: Vec2 }

const isLine = (node: AnyNode): node is AnyNode & { start: Vec2; end: Vec2 } =>
  'start' in node && 'end' in node && Array.isArray(node.start) && Array.isArray(node.end)

type Read = {
  nodes: Nodes
  level: WallLevel
  starts: AnyNode[]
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
}): (nodes: Nodes, place: GroupPlace) => WallEdit {
  let last: Read | null = null
  let listed: object | null = null
  const read = (nodes: Nodes): Read => {
    // A collection that takes a wall in leaves the nodes as they are.
    const { collections } = useScene.getState()
    if (last?.nodes === nodes && listed === collections) return last
    listed = collections
    const starts = collectParticipants(ids, nodes, levelId)
    const own = new Set<string>(starts.map(({ id }) => id))
    const fresh = copies ? own : new Set<string>()
    const level = readWallLevel(nodes, levelId, { fresh })
    const walls = new Set<AnyNode>(level.walls)
    last = {
      nodes,
      level,
      starts,
      own,
      walls: starts.filter(isNativeWall),
      neighbours: copies
        ? []
        : queryNodes(nodes, { parentId: levelId }).filter(
            (node): node is Read['neighbours'][number] =>
              isLine(node) && !walls.has(node) && !own.has(node.id),
          ),
      ports: groupPortMoves(copies ? [] : starts, nodes as Record<string, AnyNode>),
    }
    return last
  }

  return (nodes, { turn, by }) => {
    const { level, starts, walls, own, neighbours, ports } = read(nodes)
    if (!copies && Math.abs(turn) < 1e-9 && Math.hypot(...by) < 1e-9) return noWallEdit(null)
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)]
    const carry = ([x, z]: Vec2): Vec2 => {
      const [dx, dz] = [x - pivot[0], z - pivot[1]]
      return [pivot[0] + dx * cos - dz * sin + by[0], pivot[1] + dx * sin + dz * cos + by[1]]
    }
    const bearing = (yaw: number) => yaw - turn
    // Walls alone each move square to themselves, as one does by its own grip.
    const pushed = !copies && walls.length === starts.length && Math.abs(turn) < 1e-9
    const lines: Map<string, WallLine> = pushed
      ? pushedWallLines(walls, by)
      : new Map(walls.map((wall) => [wall.id, { start: carry(wall.start), end: carry(wall.end) }]))

    const patches: GroupPatch[] = starts.flatMap((start) =>
      lines.has(start.id)
        ? []
        : [[start.id, carriedPlace(start, carry, bearing) as Record<string, unknown>] as const],
    )
    const ends = starts.flatMap((start) => {
      if (!isLine(start)) return []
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

    let planned: WallTopologyChanges = { create: [], update: [], delete: [] }
    let stuck: WallReason | null = null
    if (copies)
      planned.update = walls.map((wall) => {
        const line = lines.get(wall.id)!
        return { id: wall.id, data: { ...line, ...seatedWall({ ...wall, ...line }, nodes) } }
      })
    else if (walls.length)
      ({ changes: planned, stuck } = planWallLines(level, lines, {
        rigid: !pushed,
        except: own,
        also: patches.map(([id, data]) => ({ id, data })),
      }))

    const wallPatches = planned.update.flatMap(({ id, data }): GroupPatch[] =>
      isNativeWall(nodes[id]) ? [[id, data as Record<string, unknown>]] : [],
    )
    const moved = groupUpdates([...wallPatches, ...patches], nodes as Record<string, AnyNode>)
    const wallIds = new Set(wallPatches.map(([id]) => id))
    const others = moved.filter(({ id }) => !wallIds.has(id))
    const carried = new Map(others.map(({ id, data }) => [id as string, data]))
    const followed = ports(carried, (node) => carriedPlace(node, carry, bearing))
    const rest = withOpenedJoints(nodes, [...others, ...followed])

    if (!starts.some((node) => capabilityOf(node, 'boundsRooms')))
      return {
        ...noWallEdit(null),
        changes: { create: [], update: rest, delete: [] },
        writes: rest.map(({ id, data }) => [id, data]),
      }
    const edit = wallEdit(level, { ...planned, update: [...rest, ...planned.update] }, { stuck })
    const writes = new Map(rest.map(({ id, data }) => [id, data]))
    for (const [id, data] of edit.writes)
      writes.set(id, { ...writes.get(id), ...data } as Partial<AnyNode>)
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

const yawOf = (rotation: unknown): number | null =>
  typeof rotation === 'number' ? rotation : isVec3(rotation) ? rotation[1] : null

/**
 * The stored edits for a carried group. A member resting on a surface or a grid line takes its
 * position from that link, so the link moves with it: its place on the surface is rewritten, or
 * the link is dropped once the group has carried it off.
 */
function groupUpdates(
  patches: readonly GroupPatch[],
  nodes: Readonly<Record<string, AnyNode>>,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const moved = new Set<string>(patches.map(([id]) => id))
  const after = editRecord(nodes as Record<string, AnyNode>)
  for (const [id, patch] of patches)
    if (nodes[id]) after[id] = { ...nodes[id], ...patch } as AnyNode
  const poses = worldPoses(after, { explicitParents: true })
  const updates: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  for (const [id, patch] of patches) {
    const node = after[id]
    if (!node) continue
    const data: Record<string, unknown> = { ...patch }
    updates.push({ id, data: data as Partial<AnyNode> })
    const position = patch.position as Vec3 | undefined
    if (!position) continue

    const plan = 'planBinding' in node ? node.planBinding : undefined
    if (plan && ![plan.primary, plan.secondary].every((axis) => !axis || moved.has(axis.target)))
      data.planBinding = undefined

    const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
    const host = binding ? after[binding.target] : undefined
    if (!(binding && host)) continue
    const get = (key: string) => after[key]
    const parent = node.parentId ? poses.pose(node.parentId) : null
    const local = relativeSurfaceFrame(
      frame(parent ? transformPoint(parent, position) : position),
      poses.pose(host.id) ?? frame([0, 0, 0]),
    ).position
    const at = surfaceCoordinates(host, binding.feature, local, get)
    const surfaceBinding = { ...binding, u: at.u, v: at.v }
    const pose = (turn: number) =>
      resolveNodeSurfacePose(node, surfaceBinding, node.parentId, after, turn)
    const turn = ('surfaceRotation' in node ? node.surfaceRotation : 0) ?? 0
    const rested = pose(turn)
    const stays =
      Math.hypot(rested.position[0] - position[0], rested.position[2] - position[2]) < 1e-3 &&
      (moved.has(host.id) || surfacePlanContains(host, local, get))
    if (!stays) {
      Object.assign(data, { surfaceBinding: undefined, surfaceRotation: undefined })
      if (placementSurface(host) === 'floor')
        data.position = [position[0], binding.offset, position[2]]
      Object.assign(
        data,
        resolveSupportSlabPatch({ ...node, ...data } as AnyNode, after as Record<string, AnyNode>),
      )
      continue
    }
    data.surfaceBinding = surfaceBinding
    const wanted = yawOf(patch.rotation)
    const shown = yawOf(rested.rotation)
    if (binding.pose === 'normal' && wanted !== null && shown !== null) {
      const surfaceRotation = turn + wanted - shown
      if (Math.abs(wanted - shown) > 1e-9) data.surfaceRotation = surfaceRotation
      Object.assign(data, pose(surfaceRotation))
    } else Object.assign(data, rested)
  }
  return updates
}
