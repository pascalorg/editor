import { resolveMovedWallSupportSlabPatch } from '../../hooks/spatial-grid/support-host-patch'
import { roomSettings, surfaceSettings } from '../../lib/authored-surface'
import { cornerPair } from '../../lib/corner-pair'
import { isFloorPlacedIntent } from '../../lib/floor-placed-intent'
import { area, intersection } from '../../lib/polygon-boolean'
import { porchPartOf } from '../../lib/porch-framing-sync'
import type { NodePatch } from '../../lib/structure-kernel'
import { createStructurePreview } from '../../lib/structure-preview'
import { heldFinishFrom } from '../../lib/wall-face-script'
import { evaluateRecipe, isProceduralItem, proceduralLocalPose } from '../../procedural-items'
import type { HandleEditPlan } from '../../registry/handles'
import { queryNodes } from '../../runtime/node-queries'
import { editRecord } from '../../runtime/record-edits'
import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  type LevelNode,
  type SeparatorNode,
  type SlabNode,
  type WallNode,
  WallNode as WallSchema,
  type ZoneNode,
} from '../../schema'
import type { Collection } from '../../schema/collections'
import { isNativeSlab, isNativeWall, isNativeWindow } from '../../schema/element-base-kinds'
import useScene from '../../store/use-scene'
import { getWallCurveLength, isCurvedWall } from '../../systems/wall/wall-curve'
import { tapOnMovedWall } from '../../systems/wall/wall-follow'
import { getWallThickness } from '../../systems/wall/wall-footprint'
import {
  getPlannedLinkedWallUpdates,
  planAttachedWallUpdates,
  planWallMoveJunctions,
  type WallMoveBridgePlan,
  type WallPlanPoint,
} from '../../systems/wall/wall-move'
import {
  planWallEndRejoins,
  WALL_MIN_LENGTH,
  type WallTopologyChanges,
  wallAttachmentSpan,
} from '../../systems/wall/wall-topology'
import { areSemanticValuesEqual } from '../../utils/semantic-equal'
import { planZoneRemoval } from './delete-zone'
import { planAttachedSeparatorUpdates } from './move-separators'
import { planWallDeletion } from './plan-wall-deletion'
import { plannedIds } from './planned-ids'
import { structureChangeBatch } from './shared'
import { finishWallEdit, wallsDoubled } from './wall-overlap'

// What moving walls, or one end of a wall, makes of the scene: one edit, planned once for each
// place they are carried to. A drag shows that edit and the release writes it. One wall or many,
// by a grip, an arrow, a key or a command: the same rules. No wall is ever merged, and only one
// pressed to no length, which nothing needs, is ever removed.

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
export type WallLine = Pick<WallNode, 'start' | 'end'>
type Write = readonly [AnyNodeId, Partial<AnyNode>]
type Carried = AnyNode & {
  position?: [number, number, number]
  surfaceBinding?: { u: number }
  wallT?: number
  corner?: { end: 'start' | 'end' }
}
/** A moved end closer than this to another wall joins it. */
const JOIN_REACH = 0.05
const NO_CHANGES = (): WallTopologyChanges => ({ create: [], update: [], delete: [] })

/**
 * What needs the space; a wall that cannot close, for something without a name; one that would be
 * all but gone; one that is there.
 */
export type WallReason =
  | { needs: AnyNode | Collection }
  | { shut: WallNode }
  | { short: WallNode }
  | { there: WallNode }
export const needsRoom = (reason: WallReason | null): reason is { needs: AnyNode | Collection } =>
  !!reason && 'needs' in reason

const isSame = (a: WallPlanPoint, b: WallPlanPoint) => a[0] === b[0] && a[1] === b[1]
export const sameWallPoint = (a: WallPlanPoint, b: WallPlanPoint) =>
  Math.abs(a[0] - b[0]) <= 1e-6 && Math.abs(a[1] - b[1]) <= 1e-6
const isLong = ({ start, end }: WallLine) =>
  Math.hypot(end[0] - start[0], end[1] - start[1]) >= WALL_MIN_LENGTH

const levelNodes = (nodes: Nodes, levelId: string | null) =>
  queryNodes(nodes, { parentId: levelId })

export type WallLevel = {
  nodes: Nodes
  levelId: string | null
  walls: WallNode[]
  /** Copies still in hand: they stand nowhere yet. */
  fresh: ReadonlySet<string>
  mintId?: () => string
  /** What refers to a wall, but for what is worked out again from the walls. */
  userOf: (wall: WallNode) => AnyNode | Collection | undefined
  /** The rooms, floors and ceilings an edit reshapes, on every storey its walls reach. */
  rooms: (changes: WallTopologyChanges) => NodePatch[]
}

/** What an edit reads of the level: gathered at its first step, and again if the scene is written. */
export function readWallLevel(
  nodes: Nodes,
  levelId: string | null,
  {
    fresh = new Set(),
    mintId,
    collections,
  }: {
    fresh?: ReadonlySet<string>
    mintId?: () => string
    /** Those of a scene that is not the open one. */
    collections?: Readonly<Record<string, Collection>>
  } = {},
): WallLevel {
  let rooms: WallLevel['rooms'] | null = null
  const users = new Map<string, AnyNode | Collection | undefined>()
  return {
    nodes,
    levelId,
    walls: levelNodes(nodes, levelId).filter(isNativeWall),
    fresh,
    mintId,
    userOf: ({ id }) => {
      if (!users.has(id))
        users.set(
          id,
          Object.values(nodes).find(
            (node) => node.id !== id && names(authoredOf(node, levelId), id),
          ) ??
            Object.values(collections ?? useScene.getState().collections).find((one) =>
              names(one, id),
            ),
        )
      return users.get(id)
    },
    rooms: (changes) => {
      rooms ??= createStructurePreview(nodes)
      return rooms(changes)
    },
  }
}

/** Whether a record holds an id, as a value or a key. */
const names = (value: unknown, id: string): boolean =>
  value === id ||
  (!!value &&
    typeof value === 'object' &&
    Object.entries(value).some(([key, one]) => key === id || names(one, id)))

/** A record without what follows the walls: their joins, those of the level or round a room. */
const authoredOf = (node: AnyNode, levelId: string | null): object =>
  node.id === levelId
    ? { ...node, children: [] }
    : isNativeWall(node)
      ? { ...node, links: [] }
      : (node as ZoneNode).autoFromWalls
        ? { ...node, boundaryWallIds: [] }
        : node

/** The wall that carries on in line where this one ends: turned over, it would stand in that one. */
const onwardOf = (wall: WallNode, walls: readonly WallNode[]) =>
  wall.links
    .filter(({ port, targetPort }) => port !== 'through' && targetPort !== 'through')
    .flatMap(({ port, target, targetPort }) => {
      const peer = walls.find(({ id }) => id === target)
      if (!peer) return []
      const [[ux, uz], [vx, vz]] = [direction(wall), direction(peer)]
      const away = (ux * vx + uz * vz) * (port === targetPort ? 1 : -1) < 0
      return away && Math.abs(ux * vz - uz * vx) < CORNER_SINE ? [peer.id] : []
    })

/**
 * What needs a wall pressed to no length, or `turned` through it to the other side of the corner it
 * stands on: what hangs on it, is joined to it or refers to it. Any other wall closes, whoever made it.
 */
function neededBy(
  wall: WallNode,
  own: ReadonlySet<string>,
  turned: boolean,
  { nodes, walls, userOf }: WallLevel,
): AnyNode | Collection | undefined {
  const at = (end: string) =>
    wall.links.flatMap(({ port, target }) => (port === end ? [target as AnyNodeId] : []))
  // Only the walls that moved let go of it: another one there would be left with nothing.
  const kept = [at('start'), at('end')].map((there) => there.filter((id) => !own.has(id)))
  const left = kept.every((there) => there.length)
    ? kept[at('start').some((id) => own.has(id)) ? 0 : 1]!
    : []
  const [first] = [
    ...(wall.children as AnyNodeId[]),
    ...at('through'),
    ...left,
    ...(turned ? onwardOf(wall, walls) : []),
  ].flatMap((id) => nodes[id] ?? [])
  return first ?? userOf(wall)
}

/** Why a wall cannot close: what needs it, or itself where that has no name. */
const whyShut = (wall: WallNode, needs: AnyNode | Collection): WallReason =>
  needs.name ? { needs } : { shut: wall }

const mountedSpans = new WeakMap<AnyNode, { min: number; max: number }>()
/** What a wall-hung design covers along its wall, from its own shape. */
function mountedSpan(node: AnyNode, nodes: Nodes) {
  if (!isProceduralItem(node) || node.recipe.mounting?.attachTo !== 'wall-side') return null
  const known = mountedSpans.get(node)
  if (known) return known
  const { position } = proceduralLocalPose(node, nodes)
  const { min, max } = evaluateRecipe(node.recipe, node.parameters)
  const span =
    node.side === 'back'
      ? { min: position[0] - max[0], max: position[0] - min[0] }
      : { min: position[0] + min[0], max: position[0] + max[0] }
  mountedSpans.set(node, span)
  return span
}
const spanOn = (node: AnyNode, nodes: Nodes) => wallAttachmentSpan(node) ?? mountedSpan(node, nodes)

/** Neighbours on a wall closer than this touched already. */
const TOUCHING = 1e-6

/**
 * What a stretched wall carries is stored by its distance from the wall's start: when the start
 * moves it stays where it was in the room, while a corner window stays at its corner. What the
 * wall no longer reaches slides along it, and slides its neighbours. Without room, what needs it.
 */
function carriedStations(wall: WallNode, to: WallLine, nodes: Nodes): Write[] | { needs: AnyNode } {
  const length = getWallCurveLength({ ...wall, ...to })
  const grown = length - getWallCurveLength(wall)
  // An opening that already ran past the end may only stay so on a wall that is exactly as long.
  const overruns = () =>
    wall.children.some((id) => {
      const child = nodes[id as AnyNodeId]
      const span = child && wallAttachmentSpan(child)
      return !!span && (span.min < -1e-9 || span.max > length + 1e-9)
    })
  if (Math.abs(grown) < 1e-9 && !(grown && overruns())) return []
  // Turned or carried off, a wall that also grew keeps the end that went the shorter way.
  const went = (end: 'start' | 'end') =>
    Math.hypot(to[end][0] - wall[end][0], to[end][1] - wall[end][1])
  const keepsEnd =
    sameWallPoint(wall.end, to.end) ||
    (!sameWallPoint(wall.start, to.start) && went('end') < went('start') - 1e-9)
  const carried = wall.children.flatMap((id) => {
    const child = nodes[id as AnyNodeId] as Carried | undefined
    if (!child) return []
    const span = spanOn(child, nodes)
    const by = (child.corner ? child.corner.end === 'end' : keepsEnd) ? grown : 0
    return [{ child, span, by, corner: child.corner }]
  })
  const spans = carried
    .flatMap((entry) => (entry.span ? [{ ...entry, span: entry.span, entry }] : []))
    .sort((a, b) => a.span.min - b.span.min)
  // What the wall's end reaches first, before it slides.
  const passed = spans.find(
    ({ span, by }) => span.min + by < -1e-9 || span.max + by > length + 1e-9,
  )
  for (const [i, { span, entry }] of spans.entries()) {
    const from = spans
      .slice(0, i)
      .flatMap((one) => (one.span.max <= span.min + TOUCHING ? [one.span.max + one.entry.by] : []))
    entry.by += Math.max(0, Math.max(0, ...from) - span.min - entry.by)
  }
  for (const [i, { span, entry }] of [...spans.entries()].reverse()) {
    const until = spans
      .slice(i + 1)
      .flatMap((one) => (span.max <= one.span.min + TOUCHING ? [one.span.min + one.entry.by] : []))
    entry.by -= Math.max(0, span.max + entry.by - Math.min(length, ...until))
  }
  const blocked = spans.find(
    ({ span, by, corner, entry }) =>
      span.min + entry.by < -1e-9 || (corner && Math.abs(entry.by - by) > TOUCHING),
  )
  if (blocked) return { needs: (passed ?? blocked).child }
  return carried.flatMap(({ child, by }): Write[] => {
    if (Math.abs(by) < 1e-9 && !('wallT' in child)) return []
    const id = child.id as AnyNodeId
    const [x, y, z] = child.position ?? []
    const at = x === undefined ? undefined : [x + by, y, z]
    if (child.surfaceBinding) {
      const { surfaceBinding } = child
      return [
        [
          id,
          {
            surfaceBinding: { ...surfaceBinding, u: surfaceBinding.u + by },
            ...(at && { position: at }),
          } as Partial<AnyNode>,
        ],
      ]
    }
    if (!at) return []
    return [
      [
        id,
        {
          position: at,
          ...('wallT' in child && length > 0 && { wallT: (x! + by) / length }),
        } as Partial<AnyNode>,
      ],
    ]
  })
}

/** Where a moved end is, while one joined to it is still within the millimetre a join spans. */
const meets = (moved: WallPlanPoint, end: WallPlanPoint) =>
  Math.abs(moved[0] - end[0]) <= 0.001 && Math.abs(moved[1] - end[1]) <= 0.001 ? moved : null

/**
 * What saving a moved wall does to those joined to it, taken in beforehand: a wall that ends along
 * it goes where it went, an end it still meets stands exactly where its own does.
 */
export function followJoins(
  nodes: Nodes,
  lines: Map<string, WallLine>,
  except: ReadonlySet<string>,
): void {
  // A wall both of whose hosts move is given its ends one at a time: what ends along it is worked
  // out again from the final line. Walls that end on each other could go round, so it stops.
  const given = new Set<string>()
  const queue = [...lines.keys()]
  for (let i = 0; i < queue.length && i < 16 * lines.size; i++) {
    const id = queue[i]!
    const line = lines.get(id)!
    const was = nodes[id as AnyNodeId] as WallNode
    for (const { port, target, targetPort } of was.links) {
      if (except.has(target)) continue
      if (targetPort !== 'start' && targetPort !== 'end') continue
      const peer = nodes[target as AnyNodeId]
      if (!isNativeWall(peer)) continue
      const now = lines.get(target) ?? { start: peer.start, end: peer.end }
      const end = `${target}.${targetPort}`
      if (!given.has(end) && !sameWallPoint(now[targetPort], peer[targetPort])) continue
      const to =
        port === 'through'
          ? tapOnMovedWall(was, { ...was, ...line }, peer[targetPort])
          : meets(line[port as 'start' | 'end'], peer[targetPort])
      if (!to || sameWallPoint(to, now[targetPort])) continue
      lines.set(target, { ...now, [targetPort]: to })
      given.add(end)
      queue.push(target)
    }
  }
}

/**
 * What the moved walls carry, or why they cannot be there. `detached` walls let go of the corners
 * they were at.
 */
export function carriedBy(
  nodes: Nodes,
  lines: ReadonlyMap<string, WallLine>,
  detached = false,
): { carried: Write[]; stuck: WallReason | null } {
  const carried: Write[] = []
  let stuck: WallReason | null = null
  for (const [id, line] of lines) {
    if (!isLong(line)) stuck ??= { short: nodes[id as AnyNodeId] as WallNode }
    const writes = carriedStations(nodes[id as AnyNodeId] as WallNode, line, nodes)
    if (!('needs' in writes)) carried.push(...writes)
    else if (!needsRoom(stuck)) stuck = writes
  }
  const corner = detached ? null : cornerLost(nodes, lines.keys(), [...lines, ...carried])
  return { carried, stuck: corner ?? stuck }
}

/** Each moved wall elects its floor from its final line, keeping its own while that carries it. */
export function seatedWall(wall: WallNode, nodes: Nodes): Partial<WallNode> {
  const patch = resolveMovedWallSupportSlabPatch(wall, nodes)
  return patch.supportSlabId === wall.supportSlabId ? {} : patch
}

/** The invisible walls that end along the moved walls stay on them, so what they close off stays closed. */
export function separatorsAlong(
  { nodes, levelId }: WallLevel,
  lines: ReadonlyMap<string, WallLine>,
  except: ReadonlySet<string> = new Set(),
): WallTopologyChanges['update'] {
  const separators = new Map(
    levelNodes(nodes, levelId).flatMap((node) =>
      node.type === 'separator' && !except.has(node.id) ? [[node.id as string, node]] : [],
    ) as [string, SeparatorNode][],
  )
  const updates = new Map<string, WallTopologyChanges['update'][number]>()
  for (const [id, { start, end }] of lines) {
    const wall = nodes[id as AnyNodeId] as WallNode
    for (const { id: separator, ...line } of planAttachedSeparatorUpdates(
      [...separators.values()],
      wall.start,
      wall.end,
      start,
      end,
    )) {
      separators.set(separator, { ...separators.get(separator)!, ...line })
      updates.set(separator, { id: separator as AnyNodeId, data: line as Partial<AnyNode> })
    }
  }
  return [...updates.values()]
}

/**
 * The walls joined to the moving wall's ends, and those joined to them in turn: the junction
 * planner reads the corner beyond a wall the move runs along.
 */
export function linkedWallsOf(owner: WallNode, nodes: Nodes): WallNode[] {
  const ids = new Set<string>()
  for (const link of owner.links) {
    if (link.port === 'through' || link.targetPort === 'through') continue
    ids.add(link.target)
    const peer = nodes[link.target as AnyNodeId]
    if (isNativeWall(peer))
      for (const next of peer.links)
        if (
          next.port !== link.targetPort &&
          next.port !== 'through' &&
          next.targetPort !== 'through'
        )
          ids.add(next.target)
  }
  const joined = new Map<string, WallNode>()
  for (const id of ids) {
    const node = nodes[id as AnyNodeId]
    if (isNativeWall(node) && node.id !== owner.id && node.parentId === owner.parentId)
      joined.set(id, node)
  }
  // Joined ends may stand up to a millimetre apart: here they meet, at the moving wall's end first.
  const met = new Set<string>()
  const meet = (wall: WallNode) => {
    for (const { port, target, targetPort } of wall.links) {
      if ((port !== 'start' && port !== 'end') || targetPort === 'through') continue
      const peer = joined.get(target)
      const at = `${target}:${targetPort}`
      if (!peer || met.has(at)) continue
      met.add(at)
      joined.set(target, { ...peer, [targetPort]: wall[port] })
    }
  }
  meet(owner)
  for (const { target } of owner.links) {
    const peer = joined.get(target)
    if (peer) meet(peer)
  }
  const walls = [...joined.values()]
  const corners = [owner.start, owner.end]
  const near = ({ start, end }: WallLine, points: readonly WallPlanPoint[]) =>
    points.some((point) => sameWallPoint(point, start) || sameWallPoint(point, end))
  const context = [
    ...corners,
    ...walls.filter((wall) => near(wall, corners)).flatMap(({ start, end }) => [start, end]),
  ]
  return walls.filter((wall) => near(wall, context))
}

/** The walls a move puts in where a corner stays behind: from the old corner to the new one. */
export function bridgeWalls(
  plans: readonly WallMoveBridgePlan<WallNode>[],
  { start, end }: WallLine,
  existing: readonly WallNode[],
  mintId?: () => string,
): WallNode[] {
  const bridges: WallNode[] = []
  for (const { wall, movedEndpoint, originalPoint } of plans) {
    const line = { start: originalPoint, end: movedEndpoint === 'start' ? start : end }
    const stands = ({ start, end, parentId }: WallNode) =>
      parentId === wall.parentId &&
      ((sameWallPoint(start, line.start) && sameWallPoint(end, line.end)) ||
        (sameWallPoint(start, line.end) && sameWallPoint(end, line.start)))
    if (!isLong(line) || [...existing, ...bridges].some(stands)) continue
    const { id: _id, children: _children, connector: _connector, metadata, ...source } = wall
    const { isNew: _new, ...kept } = (metadata ?? {}) as Record<string, unknown>
    const id = mintId && { id: mintId() }
    bridges.push(
      WallSchema.parse({ ...source, ...id, links: [], children: [], ...line, metadata: kept }),
    )
  }
  return bridges
}

const isIn = (ids: ReadonlySet<string>) => (entry: { id: string }) => ids.has(entry.id)

/** How the walls joined to a moved one go with it. */
type Following = {
  /** Carried as they are with other things: a corner goes along instead of making a jog. */
  rigid?: boolean
}

/** Whether a wall is carried square to itself, as it is by its own grip. */
const goesSquare = (wall: WallLine, line: WallLine) => {
  const [ux, uz] = direction(wall)
  return (['start', 'end'] as const).every(
    (end) =>
      Math.abs((line[end][0] - wall[end][0]) * ux + (line[end][1] - wall[end][1]) * uz) <= 1e-6,
  )
}

/** The walls that end along a curved wall, carried the way it went. */
function alongCurve(wall: WallNode, line: WallLine, attached: readonly WallNode[]) {
  const [dx, dz] = [line.start[0] - wall.start[0], line.start[1] - wall.start[1]]
  const whole = sameWallPoint([wall.end[0] + dx, wall.end[1] + dz], line.end)
  if (!whole) return []
  return attached.map((entry) => {
    const on = new Set(
      wall.links.flatMap(({ port, target, targetPort }) =>
        port === 'through' && target === entry.id ? [targetPort] : [],
      ),
    )
    const at = (end: 'start' | 'end'): WallPlanPoint =>
      on.has(end) ? [entry[end][0] + dx, entry[end][1] + dz] : entry[end]
    return { id: entry.id, start: at('start'), end: at('end') }
  })
}

/** Where two lines meet, unless they run alongside. */
function meeting(a: WallLine, b: WallLine): WallPlanPoint | null {
  const [ux, uz] = direction(a)
  const [vx, vz] = direction(b)
  const cross = ux * vz - uz * vx
  if (Math.abs(cross) < CORNER_SINE) return null
  const along = ((b.start[0] - a.start[0]) * vz - (b.start[1] - a.start[1]) * vx) / cross
  return [a.start[0] + ux * along, a.start[1] + uz * along]
}

/** The corner windows of a wall that are whole, each with the wall and the end it goes on at. */
function cornersOf(wall: WallNode, nodes: Nodes) {
  return wall.children.flatMap((id) => {
    const window = nodes[id as AnyNodeId]
    const pair = isNativeWindow(window) && window.corner ? cornerPair(nodes, window) : null
    return pair ? [{ window: window as AnyNode, pair }] : []
  })
}

/**
 * Two walls with a window round their corner stay joined there: the one that moves ends where the
 * other's own line meets it, so that one only grows or shrinks and no wall comes between them.
 */
function cornersKept(nodes: Nodes, targets: ReadonlyMap<string, WallLine>, rigid: boolean) {
  const kept = new Map(targets)
  for (const [id, line] of targets) {
    const wall = nodes[id as AnyNodeId] as WallNode
    if (!wall.children.length || isCurvedWall(wall) || (rigid && !goesSquare(wall, line))) continue
    for (const { pair } of cornersOf(wall, nodes)) {
      const { end, partnerWall } = pair
      if (targets.has(partnerWall.id) || isCurvedWall(partnerWall)) continue
      if (sameWallPoint(wall[end], line[end])) continue
      const at = meeting(partnerWall, line)
      const now = kept.get(id)!
      if (at && !sameWallPoint(at, now[end])) kept.set(id, { ...now, [end]: at })
    }
  }
  return kept
}

const lengthOf = ({ start, end }: WallLine) => Math.hypot(end[0] - start[0], end[1] - start[1])
/** No length at all: what is left of a connecting wall between two walls in one line again. */
const NOTHING = 1e-6

/** The joined walls as the moved ones leave them: stretched, or bridged by a new jog. */
function follow(level: WallLevel, given: ReadonlyMap<string, WallLine>, { rigid }: Following) {
  const { nodes, walls, mintId } = level
  const own = new Set(given.keys())
  const targets = cornersKept(nodes, given, !!rigid)
  // One moved wall after the other, each reading its neighbours as the last one left them.
  const now = editRecord(nodes) as Record<AnyNodeId, AnyNode>
  const touched = new Set<string>()
  // Walls pressed to nothing, or through it to the other side, by one of the moved ones. Another
  // may draw them out again: what becomes of them is only read from where all of them end up.
  const pressed = new Set<string>()
  const jogs = new Map<string, string>()
  const bridges: WallNode[] = []
  const put = (id: string, line: Partial<WallLine>) => {
    touched.add(id)
    now[id as AnyNodeId] = { ...(now[id as AnyNodeId] as WallNode), ...line }
  }
  for (const [id, line] of targets) {
    const wall = nodes[id as AnyNodeId] as WallNode
    const { start, end } = wall
    const square = goesSquare(wall, given.get(id)!)
    if (rigid && !square) {
      for (const { port, target, targetPort } of wall.links) {
        if ((port !== 'start' && port !== 'end') || own.has(target)) continue
        if (targetPort !== 'start' && targetPort !== 'end') continue
        if (isNativeWall(now[target as AnyNodeId])) put(target, { [targetPort]: line[port] })
      }
    }
    const beside = (!rigid || square ? linkedWallsOf(wall, now) : []).filter(
      (entry) => !own.has(entry.id),
    )
    // One already pressed to nothing here runs no way: it goes on from this corner to the new one.
    const idle = beside.filter((entry) => lengthOf(entry) <= NOTHING)
    const linked = beside.filter((entry) => !idle.includes(entry))
    const linkedIds = new Set<string>(beside.map((entry) => entry.id))
    const through = new Set<string>(
      wall.links.flatMap(({ port, target }) =>
        port === 'through' && !own.has(target) && !linkedIds.has(target) ? [target] : [],
      ),
    )
    const plan = planWallMoveJunctions(linked, start, end, line.start, line.end)
    const stretched = getPlannedLinkedWallUpdates(plan, start, end, line.start, line.end)
    const attached = walls.filter(isIn(through)).map((entry) => now[entry.id] as WallNode)
    for (const entry of [
      // A corner this wall leaves keeps its walls, met where they were joined.
      ...linked.filter((entry) =>
        [entry.start, entry.end].some((point) => isSame(point, start) || isSame(point, end)),
      ),
      ...stretched,
      // Walls that end along it stay on it, stretched along their own line.
      ...(isCurvedWall(wall)
        ? alongCurve(wall, line, attached)
        : planAttachedWallUpdates(attached, start, end, line.start, line.end)),
    ])
      put(entry.id, { start: entry.start, end: entry.end })
    // The walls that already lead from a corner that stays to where this one's end is now: they
    // make the jog there.
    const leading: WallPlanPoint[] = []
    const lead = (
      entry: WallNode,
      port: 'start' | 'end',
      from: WallPlanPoint,
      to: WallPlanPoint,
    ) => {
      leading.push(from)
      pressed.add(entry.id)
      put(entry.id, { [port]: to })
    }
    for (const entry of plan.wallsToDelete) {
      const at = [start, end].findIndex((point) =>
        [entry.start, entry.end].some((one) => sameWallPoint(one, point)),
      )
      const port = sameWallPoint(entry.start, at === 0 ? start : end) ? 'start' : 'end'
      const stays = port === 'start' ? entry.end : entry.start
      lead(entry, port, stays, at === 0 ? line.start : line.end)
    }
    for (const entry of idle)
      for (const { port, target, targetPort } of entry.links)
        if (target === id && (port === 'start' || port === 'end') && targetPort !== 'through')
          lead(entry, port, entry[port], line[targetPort as 'start' | 'end'])
    put(id, line)
    const standing = walls.map((entry) => now[entry.id] as WallNode)
    const wanted = plan.bridgePlans.filter(
      ({ originalPoint }) => !leading.some((point) => sameWallPoint(point, originalPoint)),
    )
    for (const bridge of bridgeWalls(wanted, line, [...standing, ...bridges], mintId)) {
      jogs.set(bridge.id, id)
      bridges.push(bridge)
    }
  }
  const closed: AnyNodeId[] = []
  /** The first that closes or turns over: only if no room is lost by it. */
  let shut: WallNode | null = null
  const lost: { id: string; why: WallReason }[] = []
  const moved = new Map<string, WallLine>()
  for (const id of touched) {
    const was = nodes[id as AnyNodeId] as WallNode
    const { start, end } = now[id as AnyNodeId] as WallNode
    if (own.has(id)) continue
    const line = { start, end }
    const length = lengthOf(line)
    const [ux, uz] = direction(was)
    const none = length <= NOTHING
    const turned =
      !none && pressed.has(id) && (end[0] - start[0]) * ux + (end[1] - start[1]) * uz < 0
    const needs = none || turned ? neededBy(was, own, turned, level) : undefined
    if (needs) lost.push({ id, why: whyShut(was, needs) })
    else if (none) closed.push(id as AnyNodeId)
    else if (!(isSame(was.start, start) && isSame(was.end, end))) moved.set(id, line)
    if (none || turned) shut ??= was
  }
  for (const [id, line] of targets) moved.set(id, line)
  const gone = new Set<string>([...closed, ...lost.map(({ id }) => id)])
  followJoins(nodes, moved, new Set([...own, ...gone]))
  const { carried, stuck } = carriedBy(nodes, moved)
  return {
    targets,
    moved,
    bridges,
    jogs,
    closed,
    shut,
    carried,
    stuck: needsRoom(stuck) || !lost.length ? stuck : lost[0]!.why,
  }
}

/**
 * The corner window at one of these walls that could not go round its corner any more, were the
 * records so.
 */
function cornerLost(
  nodes: Nodes,
  walls: Iterable<string>,
  writes: Iterable<readonly [string, object | null]>,
): WallReason | null {
  const corners = [...walls].flatMap((id) => {
    const wall = nodes[id as AnyNodeId]
    return isNativeWall(wall) ? cornersOf(wall, nodes) : []
  })
  if (!corners.length) return null
  const after = editRecord(nodes) as Record<string, AnyNode>
  for (const [id, data] of writes)
    if (data) after[id] = { ...after[id], ...data } as AnyNode
    else delete after[id]
  // Also where the records given have let go of the corner already, as settling them does.
  const lost = corners.find(({ window }) => {
    const left = after[window.id]
    if (!isNativeWindow(left)) return false
    // One whose other half is deleted has nothing left to go round the corner with.
    const half = isNativeWindow(window) && window.corner?.partnerId
    if (!left.corner) return !!half && !!after[half]
    return !cornerPair(after, left)
  })
  return lost ? { needs: lost.window } : null
}

type Followed = ReturnType<typeof follow>
/**
 * The last edit asked about, by level. Whether a place fits and what it makes of the scene are
 * asked one after the other, and again while the hand rests: each place is worked out once.
 */
const asked = new WeakMap<
  WallLevel,
  {
    key: string
    /** Its ids go on from the followed walls' to the rest of the edit. */
    plan: ReturnType<typeof plannedIds>
    followed: Followed
    except?: ReadonlySet<string>
    also?: string
    lines?: PlannedLines
  }
>()

function askedOf(level: WallLevel, targets: ReadonlyMap<string, WallLine>, following: Following) {
  const key = JSON.stringify([
    !!following.rigid,
    [...targets].map(([id, { start, end }]) => [id, start, end]),
  ])
  const last = asked.get(level)
  if (last?.key === key) return last
  const plan = level.mintId ? <T>(run: () => T) => run() : plannedIds(level.nodes)
  const next: NonNullable<ReturnType<typeof asked.get>> = {
    key,
    plan,
    followed: plan(() => follow(level, targets, following)),
  }
  asked.set(level, next)
  return next
}

/** Why the walls cannot all be there, before anything is planned for it. */
export const wallsStuck = (
  level: WallLevel,
  targets: ReadonlyMap<string, WallLine>,
  following: Following = {},
) => askedOf(level, targets, following).followed.stuck

/**
 * The walls put where `targets` says. The walls they meet and those that end on them follow, a
 * corner that stays behind is bridged, and the moved ends join what they were put down against.
 * `except` are other nodes the same edit moves, and `also` where it puts them.
 */
export function planWallLines(
  level: WallLevel,
  targets: ReadonlyMap<string, WallLine>,
  {
    except,
    also = [],
    ...following
  }: Following & { except?: ReadonlySet<string>; also?: WallTopologyChanges['update'] } = {},
): PlannedLines {
  const own = askedOf(level, targets, following)
  const beside = JSON.stringify(also)
  if (!own.lines || own.except !== except || own.also !== beside) {
    own.except = except
    own.also = beside
    own.lines = own.plan(() => linesPlanned(level, own.followed, also, except))
  }
  return own.lines
}

type PlannedLines = { changes: WallTopologyChanges; stuck: WallReason | null }

function linesPlanned(
  level: WallLevel,
  { targets, moved, bridges, jogs, closed, shut, carried, stuck }: Followed,
  also: WallTopologyChanges['update'],
  except?: ReadonlySet<string>,
): PlannedLines {
  const { nodes, walls, levelId } = level
  const changes: WallTopologyChanges = {
    create: bridges.map((node, index) => ({
      node: {
        ...node,
        ...seatedWall(node, nodes),
        name: `Wall ${walls.length + index + 1}`,
      } as WallNode,
      parentId: levelId as AnyNodeId,
    })),
    update: [
      ...[...moved].map(([id, line]) => ({
        id: id as AnyNodeId,
        data: {
          ...line,
          ...seatedWall({ ...(nodes[id as AnyNodeId] as WallNode), ...line }, nodes),
        } as Partial<AnyNode>,
      })),
      ...separatorsAlong(level, targets, except),
      ...carried.map(([id, data]) => ({ id, data })),
    ],
    delete: closed,
  }
  const joined = planWallEndRejoins(nodes, [...moved.keys()], JOIN_REACH, changes)
  // The walls of the level and what the edit changes, before it.
  const near = Object.fromEntries(
    [...walls, ...joined.update].map(({ id }) => [id, nodes[id as AnyNodeId]]),
  ) as Record<AnyNodeId, AnyNode>
  const finished = {
    ...finishWallEdit(near, joined, { levelId, jogs }),
    divided: joined.divided,
  }
  const whole = { ...finished, update: [...also, ...finished.update] }
  const needs = shut && !stuck ? lostOf(level, whole) : undefined
  return { changes: finished, stuck: needs ? whyShut(shut!, needs) : stuck }
}

/** The level's walls after an edit, and which of them it draws anew. */
function wallsAfter({ walls }: WallLevel, changes: WallTopologyChanges) {
  const after = new Map<string, WallNode>(walls.map((entry) => [entry.id, entry]))
  for (const id of changes.delete) after.delete(id)
  const touched = new Set<string>()
  for (const { node } of changes.create)
    if (isNativeWall(node)) {
      after.set(node.id, node)
      touched.add(node.id)
    }
  for (const { id, data } of changes.update) {
    const node = after.get(id)
    if (!node) continue
    after.set(id, { ...node, ...data } as WallNode)
    if ('start' in data || 'end' in data) touched.add(id)
  }
  return { after, touched }
}

/** The wall the edit would stand another one in; walls that already did may go on doing so. */
function wallInTheWay(
  { nodes, fresh }: WallLevel,
  { after, touched }: ReturnType<typeof wallsAfter>,
  divided: WallTopologyChanges['divided'],
): WallNode | null {
  const before = (id: string) =>
    fresh.has(id)
      ? undefined
      : (nodes[(divided?.get(id) ?? id) as AnyNodeId] as WallNode | undefined)
  // What stands nowhere yet is asked about wherever it is, its own original's place included.
  for (const id of new Set([...touched, ...fresh])) {
    const own = after.get(id)
    if (!own) continue
    const was = before(id)
    const there = [...after.values()].find((other) => {
      if (other.id === id || (fresh.has(id) && fresh.has(other.id))) return false
      if (!wallsDoubled(own, other)) return false
      const beside = before(other.id)
      return !(was && beside && (was === beside || wallsDoubled(was, beside)))
    })
    // Of two moved ones, the one that stood there is named.
    if (there) return before(there.id) ?? there
  }
  return null
}

/** Whether an edit would stand a wall in another one that it did not stand in before. */
export const wallDoubledBy = (level: WallLevel, changes: WallTopologyChanges): WallNode | null =>
  wallInTheWay(level, wallsAfter(level, changes), changes.divided)

/** Only what an update changes: someone else's edit of the same node stands. */
const differing = (nodes: Nodes, updates: WallTopologyChanges['update']) => {
  const merged = new Map<AnyNodeId, Partial<AnyNode>>()
  for (const { id, data } of updates) merged.set(id, { ...merged.get(id), ...data } as never)
  return [...merged].flatMap(([id, data]) => {
    const was = nodes[id] as Record<string, unknown> | undefined
    const entries = Object.entries(data).filter(
      ([key, value]) => !areSemanticValuesEqual(was?.[key], value),
    )
    return entries.length ? [{ id, data: Object.fromEntries(entries) as Partial<AnyNode> }] : []
  })
}

const SHOWN = ['start', 'end', 'position', 'wallT', 'surfaceBinding'] as const
const ROOM_SHOWN = ['polygon', 'holes', 'boundaryWallIds']

/**
 * What an edit takes away that a person may not see go: a room, which goes, joins another (`into`)
 * or is deleted with what is in it, once none of its walls is left; a room on another storey that is left open; the settings of a floor or ceiling that
 * becomes part of a larger one. `settings` are the fields of a room that no other has after it, and
 * its `floor` or `ceiling` where that had some of its own.
 */
export type LostRoom = { room: ZoneNode; into: ZoneNode | null } & (
  | { kind: 'goes'; settings: string[] }
  | { kind: 'deleted'; objects: number }
  | { kind: 'joins'; into: ZoneNode; settings: string[] }
  | { kind: 'opens'; level: LevelNode }
  | { kind: 'settings'; surface: SlabNode | CeilingNode }
)

/** Less of a floor or ceiling than this (m²) is what the joints of walls cut off, not a piece. */
const PIECE = 0.5

/** What deleting walls takes with it: a room that has none left goes with everything in it. */
function deletion({ nodes }: WallLevel, walls: readonly AnyNodeId[]) {
  let count = 0
  const plan = planWallDeletion(nodes, {
    nodeIds: walls,
    mintId: (kind) => `${kind}_deletion_${count++}`,
  })
  const gone = plan.changes.flatMap((change) =>
    change.op === 'delete' && nodes[change.id] ? [nodes[change.id]!] : [],
  )
  const rooms = gone.filter((node) => node.type === 'zone')
  const deleted = new Map<string, number>(rooms.map(({ id }) => [id, 0]))
  const objects = new Set(
    gone
      // The posts of a porch are of the room, like its floor.
      .filter((node) => (node.type === 'item' || isFloorPlacedIntent(node)) && !porchPartOf(node))
      .map(({ id }) => id),
  )
  // Every object that goes is told of once: with its room, or else with that of the wall it was on.
  const inside = rooms.map(({ id }) => ({
    id,
    items: new Set(
      planZoneRemoval(nodes, { zoneId: id, contents: 'delete' }).payload.itemIds as string[],
    ),
  }))
  for (const id of objects) {
    const { parentId } = nodes[id]!
    // What stands on another object is part of that.
    if (objects.has(parentId as AnyNodeId)) continue
    const room =
      inside.find(({ items }) => items.has(id)) ??
      rooms.find(({ boundaryWallIds }) => boundaryWallIds.includes(parentId!)) ??
      rooms[0]
    if (room) deleted.set(room.id, deleted.get(room.id)! + 1)
  }
  return { changes: structureChangeBatch(plan.changes), deleted }
}

const roomsOf = (surface: SlabNode | CeilingNode): string[] =>
  surface.type === 'ceiling' ? [surface.zoneId ?? ''] : (surface.zoneIds ?? [])
/** The settings one has and the other has not. */
const differs = (own: Record<string, unknown>, kept: Record<string, unknown>) =>
  Object.keys(own).filter((key) => !areSemanticValuesEqual(kept[key], own[key]))
/** Paint and the finishes of single walls and steps go over to the room there afterwards. */
const unpainted = (room: ZoneNode): ZoneNode => ({
  ...room,
  floor: { ...room.floor, regions: undefined },
  ceiling: undefined,
  wallOverrides: undefined,
  floorStepOverrides: undefined,
})

/** The fields of a room that ends which the one it went into has not, but for its name. */
export const lostSettings = (room: ZoneNode, into: ZoneNode | null): string[] =>
  differs(roomSettings(unpainted(room)), into ? roomSettings(unpainted(into)) : {}).filter(
    (key) => key !== 'name',
  )

const isOpened = (node: AnyNode | undefined, data: Partial<AnyNode>) =>
  !!node &&
  (node as ZoneNode).enclosureStatus !== 'open' &&
  (data as Partial<ZoneNode>).enclosureStatus === 'open'

const isRoom = (node: AnyNode | undefined): node is ZoneNode =>
  node?.type === 'zone' && node.spaceRole === 'room'
const isSurface = (node: AnyNode | undefined): node is SlabNode | CeilingNode =>
  (isNativeSlab(node) || node?.type === 'ceiling') && node.boundary === 'auto'

/** The rooms, and the floors and ceilings of rooms, that go. What else is made anew is no loss. */
function goneOf(nodes: Nodes, patches: readonly NodePatch[]) {
  const deleted = patches.flatMap((patch) => (patch.op === 'delete' && nodes[patch.id]) || [])
  return { rooms: deleted.filter(isRoom), surfaces: deleted.filter(isSurface) }
}

/** What the rooms lose by an edit: one that opens, or else what goes, a room, a floor, a ceiling. */
function lostOf({ nodes, rooms }: WallLevel, changes: WallTopologyChanges) {
  const patches = rooms(changes)
  const opened = patches.find(
    (patch) => patch.op === 'update' && isOpened(nodes[patch.id], patch.data),
  )
  const gone = goneOf(nodes, patches)
  return opened ? nodes[(opened as { id: AnyNodeId }).id] : (gone.rooms[0] ?? gone.surfaces[0])
}

function lostRooms(
  { nodes, levelId }: WallLevel,
  patches: readonly NodePatch[],
  deleted: ReadonlyMap<string, number>,
): LostRoom[] {
  const shape = ({ polygon, holes }: ZoneNode | SlabNode | CeilingNode) => ({
    outer: polygon,
    holes: holes ?? [],
  })
  const { rooms: ended, surfaces } = goneOf(nodes, patches)
  const gone = [...[...deleted.keys()].map((id) => nodes[id as AnyNodeId] as ZoneNode), ...ended]
  /** Those that stay, but may have taken the settings of another. */
  const changed: (SlabNode | CeilingNode)[] = []
  const lost: LostRoom[] = []
  const after = new Map<string, AnyNode>()
  for (const patch of patches) {
    if (patch.op === 'create') {
      after.set(patch.node.id, patch.node)
      continue
    }
    const node = nodes[patch.id]
    if (!node || patch.op === 'delete') continue
    after.set(node.id, { ...node, ...patch.data } as AnyNode)
    if (isSurface(node)) changed.push(node)
    const level = nodes[node.parentId as AnyNodeId]
    if (
      isRoom(node) &&
      isOpened(node, patch.data) &&
      level?.type === 'level' &&
      level.id !== levelId
    )
      lost.push({ kind: 'opens', room: node, into: null, level })
  }
  /** What is there after the edit, and how much of its place that takes. */
  const most = <T extends ZoneNode | SlabNode | CeilingNode>(of: T): { node: T; share: number } => {
    let best = { node: of, share: 0 }
    const { type, parentId } = of
    const taken = new Set<string>([...gone, ...surfaces].map(({ id }) => id))
    const there = new Map(
      [...queryNodes(nodes, { type, parentId }), ...after.values()].map((node) => [node.id, node]),
    )
    for (const node of there.values()) {
      if (node.type !== type || node.parentId !== parentId || taken.has(node.id)) continue
      if (type === 'zone' && !isRoom(node)) continue
      const share = area(intersection(shape(of), shape(node as T)))
      if (share > best.share) best = { node: node as T, share }
    }
    return best
  }
  for (const [id, objects] of deleted)
    lost.push({ kind: 'deleted', room: nodes[id as AnyNodeId] as ZoneNode, into: null, objects })
  const goneIds = new Set<string>(gone.map(({ id }) => id))
  for (const room of gone) {
    if (deleted.has(room.id)) continue
    const { node: into, share } = most(room)
    const joins = share > area([shape(room)]) / 2
    const settings = new Set(lostSettings(room, joins ? into : null))
    for (const surface of [...surfaces, ...changed]) {
      const rooms = roomsOf(surface)
      if (!rooms.includes(room.id) || !rooms.every((id) => goneIds.has(id))) continue
      const { node: now, share: over } = most(surface)
      if (differs(surfaceSettings(surface, room.name), over > 0 ? surfaceSettings(now) : {}).length)
        settings.add(surface.type === 'ceiling' ? 'ceiling' : 'floor')
    }
    lost.push(
      joins
        ? { kind: 'joins', room, into, settings: [...settings] }
        : { kind: 'goes', room, into: null, settings: [...settings] },
    )
  }
  for (const surface of [...surfaces, ...changed]) {
    if (area([shape(surface)]) < PIECE) continue
    const rooms = roomsOf(surface).map((id) => nodes[id as AnyNodeId])
    const room = rooms.find(isRoom)
    // A room that goes is told of by itself, and one turned off takes its own with it.
    if (!room || rooms.every((one) => gone.includes(one as ZoneNode))) continue
    const { node: into, share } = most(surface)
    const kept = share > 0 ? surfaceSettings(into, room.name) : {}
    if (differs(surfaceSettings(surface, room.name), kept).length)
      lost.push({ kind: 'settings', room, into: null, surface })
  }
  return lost
}

/** The edit, with what a person is told of it still to be worded. */
export type WallEdit = Omit<HandleEditPlan, 'reason' | 'notice'> & {
  reason: WallReason | null
  lost: LostRoom[]
}

/**
 * The edit as it is shown, and refused where a wall would stand in another one or has no room, or
 * where a window would lose the corner it goes round. Every edit of walls ends here. `detached`
 * walls let go of their corners. `held` is the wall in hand: where it comes out as it was it is
 * drawn there, not where the hand is.
 */
export function wallEdit(
  level: WallLevel,
  planned: WallTopologyChanges,
  {
    stuck: needed = null,
    stopped = null,
    detached = false,
    held,
  }: {
    stuck?: WallReason | null
    stopped?: WallReason | null
    detached?: boolean
    held?: string
  },
): WallEdit {
  const { nodes } = level
  const { divided } = planned
  const { create, delete: closed } = planned
  const update = differing(nodes, planned.update)
  const stuck =
    needed ??
    (detached
      ? null
      : cornerLost(nodes, new Set([...update.map(({ id }) => id), ...closed]), [
          ...create.map(({ node }) => [node.id, node] as const),
          ...update.map(({ id, data }) => [id, data] as const),
          ...closed.map((id) => [id, null] as const),
        ]))
  const result = wallsAfter(level, { create, update, delete: closed })
  const there = wallInTheWay(level, result, divided)
  const { after } = result
  // Where an end meets a wall that wall is divided: it still looks whole.
  const lines = new Map(after)
  const shift = new Map<string, number>()
  if (divided?.size) {
    const pieces = [...divided]
    for (const host of new Set(divided.values())) {
      let whole = after.get(host)
      if (!whole) continue
      let along = getWallCurveLength(whole)
      const rest = pieces.flatMap(([piece, of]) => (of === host ? [after.get(piece)!] : []))
      while (rest.length) {
        const next = rest.findIndex(({ start }) => sameWallPoint(start, whole!.end))
        if (next < 0) break
        const [piece] = rest.splice(next, 1)
        shift.set(piece!.id, along)
        along += getWallCurveLength(piece!)
        whole = { ...whole, end: piece!.end }
      }
      const { curveOffset } = (nodes[host] as WallNode | undefined) ?? whole
      lines.set(host, { ...whole, curveOffset })
    }
    for (const id of divided.keys()) lines.delete(id)
  }
  // Where a wall closes, its neighbours meet each other, and where one is added they meet that one:
  // drawn so, no seam is left between them.
  const writes: Write[] = closed.map((id) => [id, { visible: false, links: [] }] as const)
  const joins = new Map<string, object>()
  const added = create.filter(({ node }) => isNativeWall(node) && !divided?.has(node.id))
  const drawn = new Set<string>(added.map(({ node }) => node.id))
  if (closed.length || drawn.size)
    for (const { id, data } of update) {
      const { links } = data as Partial<WallNode>
      if (links?.every(({ target }) => nodes[target as AnyNodeId] || drawn.has(target)))
        joins.set(id, { links })
    }
  for (const [id, { start, end }] of lines) {
    const was = nodes[id as AnyNodeId] as WallNode | undefined
    if (!was) continue
    const stays = sameWallPoint(was.start, start) && sameWallPoint(was.end, end)
    const line = stays && id !== held ? {} : { start, end }
    const shown = { ...line, ...joins.get(id), ...heldFinishFrom({ ...was, start, end }, [was]) }
    if (Object.keys(shown).length) writes.push([id as AnyNodeId, shown as Partial<AnyNode>])
  }
  for (const { id, data } of update) {
    if (after.has(id)) continue
    const from = data as Record<string, unknown>
    const by = shift.get(String(from.parentId ?? from.wallId ?? '')) ?? 0
    const shown = Object.fromEntries(
      SHOWN.flatMap((key) => (key in from ? [[key, from[key]]] : [])),
    )
    if (by) {
      const { position, surfaceBinding } = shown as Carried
      if (position) shown.position = [position[0] + by, position[1], position[2]]
      if (surfaceBinding) shown.surfaceBinding = { ...surfaceBinding, u: surfaceBinding.u + by }
      delete shown.wallT
    }
    if (Object.keys(shown).length) writes.push([id, shown as Partial<AnyNode>])
  }
  const drafts = added.map(({ node }) => lines.get(node.id)!)
  const touched = new Set<string>([...update.map(({ id }) => id), ...closed])
  const changed = added.length ? level.walls.filter(isIn(touched)) : []
  const taken =
    closed.length && !create.length && !update.length ? deletion(level, closed) : undefined
  const rooms = taken
    ? [
        ...taken.changes.create.map(({ node }) => ({ op: 'create' as const, node })),
        ...taken.changes.update.map((change) => ({ op: 'update' as const, ...change })),
        ...taken.changes.delete
          .filter((id) => !closed.includes(id))
          .map((id) => ({ op: 'delete' as const, id })),
        ...level.rooms(taken.changes),
      ]
    : level.rooms({ create, update, delete: closed })
  // The rooms say which side of an added wall is outdoors, and by that its corners close.
  const sides = new Map<string, object>()
  for (const patch of rooms) {
    if (patch.op !== 'update') continue
    if (drawn.has(patch.id)) sides.set(patch.id, patch.data)
    else if (ROOM_SHOWN.some((field) => field in patch.data)) writes.push([patch.id, patch.data])
  }
  return {
    changes: { create, update, delete: closed },
    rooms,
    lost: lostRooms(level, rooms, taken?.deleted ?? new Map()),
    writes,
    drafts: drafts.map((node) => ({
      ...node,
      ...sides.get(node.id),
      ...heldFinishFrom(node, changed),
      thickness: getWallThickness(node),
    })),
    reason: there ? { there } : (stopped ?? stuck),
    refused: there !== null || stuck !== null,
  }
}

/** The walls are where they stood: nothing to show or write. */
export const noWallEdit = (stopped: WallReason | null): WallEdit => ({
  changes: NO_CHANGES(),
  rooms: [],
  lost: [],
  writes: [],
  drafts: [],
  reason: stopped,
})

/** Walls whose directions cross by less than this (sine) run in line, never meet at a corner. */
const IN_LINE = 1e-4
/** A corner a window goes round is no flatter than this. */
const CORNER_SINE = Math.sin(Math.PI / 180)

const direction = ({ start, end }: WallLine): WallPlanPoint => {
  const [dx, dz] = [end[0] - start[0], end[1] - start[1]]
  const length = Math.hypot(dx, dz) || 1
  return [dx / length, dz / length]
}

/**
 * Where walls carried together by `drag` go, each square to itself as it moves alone. An end on
 * another of them that it is not in line with (their corner, or a T) goes the whole way, so it is
 * on both where they land.
 */
export function pushedWallLines(
  walls: readonly WallNode[],
  drag: WallPlanPoint,
): Map<string, WallLine> {
  const ids = new Set<string>(walls.map(({ id }) => id))
  const byId = new Map(walls.map((wall) => [wall.id as string, wall]))
  return new Map(
    walls.map((wall) => {
      const [ux, uz] = direction(wall)
      const by = drag[1] * ux - drag[0] * uz
      const move = (end: 'start' | 'end'): WallPlanPoint => {
        const whole = wall.links.some(({ port, target }) => {
          if (port !== end || !ids.has(target)) return false
          const [vx, vz] = direction(byId.get(target)!)
          return Math.abs(ux * vz - uz * vx) > IN_LINE
        })
        const [x, z] = wall[end]
        return whole ? [x + drag[0], z + drag[1]] : [x - uz * by, z + ux * by]
      }
      return [wall.id, { start: move('start'), end: move('end') }]
    }),
  )
}
