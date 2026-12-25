import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  getWallCurveFrameAt,
  getWallCurveLength,
  type HandleEditPlan,
  initSpaceDetectionSync,
  isConnectorAsMade,
  isNativeWall,
  nodeRegistry,
  polygonInteriorPoint,
  previewIntentOverrides,
  type SlabNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  type WallNode,
  type ZoneNode,
} from '@pascal-app/core'
import {
  getSavedSceneDocument,
  useDrawingFamilyPreview,
  useEditor,
  useFloorplanMode,
  useHandleReadout,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useRoomHandleDrag } from '../../../editor/src/lib/room-handle-drag'

type Nodes = Readonly<Record<string, AnyNode>>
type At = [number, number]
type Fields = Record<string, unknown>

let detecting = 0
/** Rooms, floors and ceilings follow the walls, as in the editor. */
export function detectRooms(): () => void {
  const stop = initSpaceDetectionSync(useScene, useEditor)
  detecting++
  let on = true
  return () => {
    if (on) detecting--
    on = false
    stop()
  }
}

/** The scene an edit leaves: its own changes, then what becomes of the rooms on every storey. */
export function sceneAfter(before: Nodes, { changes, rooms = [] }: HandleEditPlan): Nodes {
  const next: Record<string, AnyNode> = { ...before }
  const write = (id: string, data: Fields) => {
    if (next[id]) next[id] = { ...next[id], ...data } as AnyNode
  }
  for (const id of changes.delete ?? []) delete next[id]
  for (const { node, parentId } of changes.create ?? [])
    next[node.id] = { ...node, parentId: parentId ?? node.parentId } as AnyNode
  for (const { id, data } of changes.update ?? []) write(id, data as Fields)
  for (const patch of rooms)
    if (patch.op === 'create') next[patch.node.id] = patch.node
    else if (patch.op === 'delete') delete next[patch.id]
    else write(patch.id, patch.data as Fields)
  // A node is listed by the one it is on.
  const inside = Map.groupBy(Object.values(next), ({ parentId }) => parentId ?? '')
  for (const node of Object.values(next))
    if ('children' in node && Array.isArray(node.children)) {
      const children = (inside.get(node.id) ?? []).map(({ id }) => id as string)
      // Only where it changed: what stands on an untouched node is not worked out anew.
      if (!same([...children].sort(), [...node.children].sort())) write(node.id, { children })
    }
  // Stairs and what else spans storeys come out as tall as the views draw them over such an edit.
  const changed: Record<string, Fields> = {}
  for (const node of Object.values(next)) {
    const was = before[node.id] as Fields | undefined
    if (was !== node)
      changed[node.id] = Object.fromEntries(
        Object.entries(node).filter(([key, value]) => value !== was?.[key]),
      )
  }
  const ofKind = Map.groupBy(Object.values(next), ({ type }) => type as string)
  const spanning = Object.values(next).flatMap((node) =>
    'base' in node || 'top' in node ? [node.id] : [],
  )
  const reader = {
    get: (id: string) => next[id],
    byKind: (kind: string) => ofKind.get(kind) ?? [],
    ids: () => Object.keys(next),
    followers: () => spanning,
  }
  for (const [id, data] of Object.entries(previewIntentOverrides(reader, changed))) write(id, data)
  return next
}

/** Where a node is: what tells two new ones apart without an id. */
const placeOf = (node: AnyNode) => {
  const { polygon, start, end, position } = node as Record<string, unknown>
  const rounded = (value: unknown) =>
    JSON.stringify(value, (_key, v) => (typeof v === 'number' ? Math.round(v * 1e3) + 0 : v))
  const corners = (polygon as unknown[] | undefined)?.map(rounded).sort()
  return `${node.type} ${corners} ${rounded([start, end, position])}`
}

const same = (a: unknown, b: unknown): boolean => {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-6
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return (a ?? null) === (b ?? null)
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...keys].every((key) => same((a as Fields)[key], (b as Fields)[key]))
}

/** A node with what it leaves unsaid: a write fills in the defaults an older scene lacks. */
const spelledOut = (node: AnyNode) => {
  const parsed = nodeRegistry.forNode(node)?.schema.safeParse(node)
  return parsed?.success ? ({ ...node, ...(parsed.data as object) } as AnyNode) : node
}

/** A node as the shown scene calls everything in it, with its links in one order. */
const renamed = (node: AnyNode, called: ReadonlyMap<string, string>) => {
  const fields = JSON.parse(JSON.stringify(node), (_key, value) =>
    typeof value === 'string' ? (called.get(value) ?? value) : value,
  ) as Fields
  if (Array.isArray(fields.links))
    fields.links.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
  return fields
}

/**
 * All that may differ between what was shown and what was saved, field by field:
 * - the id of a new node, which is made anew by the release, wherever it is named;
 * - the order of a wall's joins and of a parent's children;
 * - the mark of a copy in hand, which goes as it is put down;
 * - the place of what a surface holds, which is read from its tie to that surface;
 * - the record of what a node stands on and in: written from the fields compared here;
 * - by no more than a floor is thick, how tall a wall tied to another storey is: worked out from
 *   that tie as it is saved, when the floor under it goes or comes.
 */
const APART = new Set(['id', 'containedIn', 'supportedBy', 'hostedBy'])
const FLOOR = 0.05 + 1e-6
const onOtherFloor = (key: string, a: Fields, b: Fields) =>
  key === 'height' &&
  a.type === 'wall' &&
  !!a.top &&
  same(a.top, b.top) &&
  Math.abs((a.height as number) - (b.height as number)) <= FLOOR
const compared = (node: AnyNode, called: ReadonlyMap<string, string>) => {
  const fields = renamed(spelledOut(node), called)
  if (Array.isArray(fields.children)) fields.children.sort()
  if (fields.metadata) {
    const { isNew: _, ...metadata } = fields.metadata as Fields
    fields.metadata = metadata
  }
  if (fields.surfaceBinding) delete fields.position
  return fields
}

/** Where two scenes are not exactly the same: no rounding, nothing left out. */
const differenceOf = (a: unknown, b: unknown, at = ''): string | null => {
  if (Object.is(a, b)) return null
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object')
    return `${at}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const wrong = differenceOf((a as Fields)[key], (b as Fields)[key], `${at}.${key}`)
    if (wrong) return wrong
  }
  return null
}

export type Checked = {
  /** Node, field, what was shown and what was saved. */
  differences: string[]
  /** Walls that went, and why each of them should not have. */
  closed: { id: string; wrong: string[] }[]
}

/** Every wall as the release that made it saved it, for as long as the test runs. */
const made = new Map<string, WallNode>()
/** Where a wall stands and what the scene works out for it; the rest is its record. */
const NOT_RECORD = new Set(
  'start end links children frontSide backSide supportSlabId supportedBy parentId containedIn'.split(
    ' ',
  ),
)

/**
 * Why a wall should not have gone. Read from the scene before and the scene after alone: a release
 * made it, it is all it was then, nothing was on it, and the walls it stood between now meet.
 */
function wronglyClosed(wall: WallNode, before: Nodes, after: Nodes, moved: ReadonlySet<string>) {
  const wrong: string[] = []
  const first = made.get(wall.id)
  if (!wall.connector) wrong.push('nothing says a move made it')
  if (first) {
    for (const key of new Set([...Object.keys(first), ...Object.keys(wall)]))
      if (
        !NOT_RECORD.has(key) &&
        JSON.stringify(first[key as 'id']) !== JSON.stringify(wall[key as 'id'])
      )
        wrong.push(`its ${key} was changed`)
  } else if (!isConnectorAsMade(wall)) wrong.push('it is not what it was made')
  for (const id of wall.children) wrong.push(`it carried ${id}`)
  for (const node of Object.values(before)) {
    if (isNativeWall(node) || node.id === wall.parentId) continue
    const { boundaryWallIds: _, ...rest } = node as AnyNode & { boundaryWallIds?: unknown }
    if (JSON.stringify(rest).includes(wall.id)) wrong.push(`${node.id} names it`)
  }
  const at = (port: string) => wall.links.filter((link) => link.port === port)
  for (const { target } of at('through')) wrong.push(`${target} ended on it`)
  const free = [at('start'), at('end')].some(
    (there) => there.length > 0 && there.every(({ target }) => moved.has(target)),
  )
  if (!free) wrong.push('no end of it was at moved walls only')
  // Where the walls it stood between end now. One divided by the same edit gave that end to a piece.
  const pieces = Object.values(after).flatMap((node) =>
    isNativeWall(node) && !before[node.id] ? [node.start, node.end] : [],
  )
  const [from, to] = [at('start'), at('end')].map((there) =>
    there.flatMap(({ target, targetPort }) => {
      const peer = after[target as AnyNodeId]
      return isNativeWall(peer) && targetPort !== 'through' ? [peer[targetPort as 'start']] : []
    }),
  )
  if (!from!.length || !to!.length) wrong.push('it did not stand between two walls')
  const met = (mine: At[], theirs: At[]) =>
    mine.some(([x, z]) => theirs.some((one) => Math.hypot(one[0] - x, one[1] - z) <= 1e-6))
  if (!met(from!, [...to!, ...pieces]) && !met(to!, pieces)) wrong.push('it still had a length')
  return [...new Set(wrong)]
}

/**
 * Compares the scene a release saved with the edit last shown: every node on every storey.
 * `stored` is the scene before it without what is only in hand.
 */
export function compareWithShown(
  before: Nodes,
  edit: HandleEditPlan,
  after: Nodes,
  stored: Nodes = before,
): Checked {
  // Without anything that follows the walls, the rooms of a test stay as they are.
  const follows =
    detecting > 0 ||
    [...Object.values(before), ...Object.values(after)].some(
      (node) =>
        ['zone', 'slab', 'ceiling'].includes(node.type) && before[node.id] !== after[node.id],
    )
  const expected = sceneAfter(before, follows ? edit : { ...edit, rooms: [] })
  // Ids minted twice, for the preview and for the release, name the same node.
  const called = new Map<string, string>()
  const unmatched = Object.values(expected).filter(({ id }) => !after[id] && !stored[id])
  for (const node of Object.values(after)) {
    if (expected[node.id] || stored[node.id]) continue
    const at = unmatched.findIndex((other) => placeOf(other) === placeOf(node))
    if (at >= 0) called.set(node.id, unmatched.splice(at, 1)[0]!.id)
  }
  const saved = new Map(Object.values(after).map((node) => [called.get(node.id) ?? node.id, node]))
  const differences: string[] = []
  for (const id of new Set([...Object.keys(expected), ...saved.keys()])) {
    const [seen, kept] = [expected[id as AnyNodeId], saved.get(id)]
    if (seen === kept) continue
    if (!seen || !kept) {
      differences.push(`${id}: ${seen ? 'shown, not saved' : 'saved, not shown'}`)
      continue
    }
    const [a, b] = [compared(seen, new Map()), compared(kept, called)]
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (!APART.has(key) && !same(a[key], b[key]) && !onOtherFloor(key, a, b))
        differences.push(
          `${id}.${key}: shown ${JSON.stringify(a[key])}, saved ${JSON.stringify(b[key])}`,
        )
  }
  return { differences: [...differences, ...remade(stored, after)], closed: gone(stored, after) }
}

/** The walls a release made, and those whose record is not of what it saved. */
function remade(before: Nodes, after: Nodes): string[] {
  const wrong: string[] = []
  // A new connecting wall has its own id in its record: made anew, it still is what it was made.
  for (const node of Object.values(after)) {
    if (!isNativeWall(node) || before[node.id]) continue
    made.set(node.id, structuredClone(node))
    if (node.connector && !isConnectorAsMade(node))
      wrong.push(`${node.id}: its record is not its own`)
  }
  return wrong
}

/** The walls that went, and why each of them should not have. */
function gone(before: Nodes, after: Nodes): Checked['closed'] {
  const moved = new Set(
    Object.values(before).flatMap((wall) => {
      const now = after[wall.id]
      return isNativeWall(wall) &&
        isNativeWall(now) &&
        !same([wall.start, wall.end], [now.start, now.end])
        ? [wall.id as string]
        : []
    }),
  )
  return Object.values(before).flatMap((wall) =>
    !isNativeWall(wall) || after[wall.id]
      ? []
      : [{ id: wall.id as string, wrong: wronglyClosed(wall, before, after, moved) }],
  )
}

type Piece = Pick<WallNode, 'start' | 'end' | 'curveOffset'>
const alongWall = (wall: Piece, t: number): At => {
  const { point } = getWallCurveFrameAt(wall as WallNode, t)
  return [point.x, point.y]
}
const near = (a: At, b: At) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= 2e-3
const runsThrough = (wall: Piece, point: At) => {
  const steps = wall.curveOffset ? 400 : 1
  let from = alongWall(wall, 0)
  for (let i = 1; i <= steps; i++) {
    const to = alongWall(wall, i / steps)
    const [dx, dz] = [to[0] - from[0], to[1] - from[1]]
    const t = ((point[0] - from[0]) * dx + (point[1] - from[1]) * dz) / (dx * dx + dz * dz || 1)
    const on = Math.min(1, Math.max(0, t))
    if (near([from[0] + dx * on, from[1] + dz * on], point)) return true
    from = to
  }
  return false
}
/** Where on the plan something a wall carries is. */
const placeOnWall = (node: AnyNode, wall: Piece): At | null => {
  const { position } = node as { position?: number[] }
  if (!position) return null
  const length = getWallCurveLength(wall as WallNode)
  const [from, to] = [alongWall(wall, 0), alongWall(wall, 1)]
  if (wall.curveOffset) return alongWall(wall, position[0]! / length)
  const t = position[0]! / (length || 1)
  return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]
}

/** A wall, or a room separator: drawn and moved as a wall is. */
const isLine = (node: AnyNode | undefined): node is WallNode =>
  isNativeWall(node) || node?.type === 'separator'

/** What the views draw now: every node as it is overridden, and the walls that are not there yet. */
function onScreen(nodes: Nodes) {
  const overrides = useLiveNodeOverrides.getState()
  const { transforms } = useLiveTransforms.getState()
  const touched = new Set<string>([...overrides.overrides.keys(), ...transforms.keys()])
  const drawn: Record<string, AnyNode> = {}
  for (const id of touched) {
    const node = nodes[id as AnyNodeId]
    if (!node) continue
    const live = transforms.get(id)
    drawn[id] = {
      ...node,
      ...overrides.get(id as AnyNodeId),
      ...(live && 'position' in node && { position: live.position }),
    } as AnyNode
  }
  // What the edit adds. An opening that goes to a new wall is drawn on that, not where it is stored.
  const { drafts } = useHandleReadout.getState()
  for (const draft of drafts) if (!isLine(draft)) drawn[draft.id] = draft
  const ghosts: Piece[] = [
    ...drafts.filter(isLine),
    ...(useDrawingFamilyPreview.getState().preview?.nodes ?? []).filter(isLine),
  ]
  const { drag } = useRoomHandleDrag.getState()
  const said = [
    usePlacementPreview.getState().reason,
    useHandleReadout.getState().stop?.reason,
    useFloorplanMode.getState().notice?.message,
    drag?.kind === 'push' ? drag.message : null,
  ]
  return { drawn, drafts, ghosts, said: said.filter(Boolean).join('\n') }
}

/** What was on screen as the button came up, against what it left there. */
function comparedOnScreen(
  before: Nodes,
  { drawn, drafts, ghosts }: ReturnType<typeof onScreen>,
  after: Nodes,
): string[] {
  const wrong: string[] = []
  const seen = (id: string) => drawn[id] ?? before[id as AnyNodeId]
  const walls = (nodes: readonly (AnyNode | undefined)[]) => nodes.filter(isLine)
  const shownWalls: Piece[] = [
    ...walls(Object.keys(before).map(seen)).filter(
      // One in hand that is still to be drawn, or that the edit closes, is not on screen.
      (wall) => wall.visible !== false || before[wall.id]?.visible === false,
    ),
    ...ghosts,
  ]
  const TICKS = [0, 0.25, 0.5, 0.75, 1]
  for (const wall of walls(Object.values(after))) {
    const was = before[wall.id] as WallNode | undefined
    if (was && same([was.start, was.end], [wall.start, wall.end])) continue
    if (!TICKS.every((t) => shownWalls.some((one) => runsThrough(one, alongWall(wall, t)))))
      wrong.push(`${wall.id}: saved where no wall was drawn`)
  }
  const saved = walls(Object.values(after))
  for (const wall of [...walls(Object.values(drawn)), ...ghosts]) {
    if ('visible' in wall && wall.visible === false) continue
    if (!TICKS.every((t) => saved.some((one) => runsThrough(one, alongWall(wall, t)))))
      wrong.push(`a wall was drawn where none was saved: ${JSON.stringify([wall.start, wall.end])}`)
  }
  for (const node of Object.values(after)) {
    const was = before[node.id]
    if (!was) continue
    const shown = seen(node.id)!
    const host = after[node.parentId as AnyNodeId]
    const hostWas = drafts.find(({ id }) => id === shown.parentId) ?? seen(shown.parentId ?? '')
    if (isNativeWall(host) && isNativeWall(hostWas)) {
      const [now, then] = [placeOnWall(node, host), placeOnWall(shown, hostWas)]
      if (was.visible !== false && shown.visible === false) wrong.push(`${node.id}: not drawn`)
      else if (now && then && !near(now, then))
        wrong.push(`${node.id}: drawn at ${then}, saved at ${now}`)
    } else if (drawn[node.id]) {
      for (const key of ['position', 'polygon', 'holes'] as const) {
        const [now, then] = [node, drawn[node.id]!].map((one) => (one as Fields)[key])
        if (!(node as Fields).surfaceBinding && !same(now, then))
          wrong.push(
            `${node.id}.${key}: drawn ${JSON.stringify(then)}, saved ${JSON.stringify(now)}`,
          )
      }
    }
  }
  return wrong
}

/** Of a room, a floor or a ceiling: what the walls make of it; the rest is what a person did. */
const FROM_WALLS = new Set(
  (
    'id type object parentId children polygon holes holeMetadata boundary boundaryWallIds boundarySeparatorIds zoneId openingIds ' +
    'zoneIds elevation enclosureStatus containedIn supportedBy autoFromWalls sourceSlabId ' +
    'seed foundation referenceFloorElevation derivedFloorElevation plateRole links'
  ).split(' '),
)
/** The names the structure gives by itself. */
const GIVEN = /^(Floor plate|((Room|Porch|Deck|Patio)( \d+)? )?Ceiling( \d+)?)$/
type Surface = SlabNode | CeilingNode | ZoneNode
const isSurface = (node: AnyNode | undefined): node is Surface =>
  node?.type === 'ceiling' ||
  (node?.type === 'zone' && node.spaceRole === 'room') ||
  (node?.type === 'slab' && node.boundary === 'auto')
/** What a person did to it, field by field: what is not as one just made has it. */
function authored(node: Surface, roomNames: readonly string[]): Fields {
  const { boundary, spaceRole, plateRole } = node as AnyNode & Fields
  const plain = spelledOut({
    type: node.type,
    id: node.id,
    polygon: node.polygon,
    boundary,
    spaceRole,
    plateRole,
  } as unknown as AnyNode) as AnyNode & Fields
  return Object.fromEntries(
    Object.entries(node).filter(([key, value]) => {
      if (FROM_WALLS.has(key) || value == null || same(value, plain[key])) return false
      if (key === 'metadata' || key === 'color') return false
      if (typeof value === 'object' && !Object.keys(value).length) return false
      if (key === 'thickness') return node.type === 'slab' && value !== 0.05
      if (key !== 'name' || node.type === 'zone') return true
      return !GIVEN.test(value as string) && !roomNames.some((name) => value === `${name} Ceiling`)
    }),
  )
}
const inside = ([x, z]: At, { polygon, holes }: Surface) => {
  const within = (ring: readonly At[]) =>
    ring.reduce((odd, [ax, az], i) => {
      const [bx, bz] = ring[(i + 1) % ring.length]!
      return az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax ? !odd : odd
    }, false)
  return within(polygon) && !(holes ?? []).some(within)
}
const areaOf = (ring: readonly At[]) =>
  Math.abs(
    ring.reduce((sum, [x, z], i) => {
      const [nx, nz] = ring[(i + 1) % ring.length]!
      return sum + x * nz - nx * z
    }, 0) / 2,
  )

/**
 * What a change of the walls took from the rooms, floors and ceilings of every storey without a
 * word: a room, a room of another storey that is left open, or anything a person did to any of
 * them. Read from the two scenes alone, whatever made the change.
 */
export function lostUnsaid(before: Nodes, after: Nodes, said: string): string[] {
  const outline = (node: AnyNode | undefined) =>
    isLine(node) &&
    JSON.stringify([node.start, node.end, node.curveOffset, node.thickness, node.parentId])
  const touched = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (id) => (isLine(before[id]) || isLine(after[id])) && outline(before[id]) !== outline(after[id]),
  )
  if (!touched.length) return []
  const storeys = new Set(touched.map((id) => (after[id] ?? before[id])!.parentId))
  const wrong: string[] = []
  const roomsOf = (node: Surface, nodes: Nodes): ZoneNode[] =>
    node.type === 'zone'
      ? [node]
      : (node.type === 'slab' ? (node.zoneIds ?? []) : [node.zoneId]).flatMap((id) => {
          const room = nodes[id ?? '']
          return room?.type === 'zone' ? [room] : []
        })
  for (const node of Object.values(before)) {
    if (!isSurface(node) || !after[node.parentId ?? '']) continue
    const rooms = roomsOf(node, before)
    const names = rooms.map(({ name }) => name)
    // One notice is enough for a room and all it had.
    const told = names.some((name) => said.includes(name))
    const now = after[node.id]
    if (node.type === 'zone') {
      if (!now) {
        if (!told) wrong.push(`nothing said that ${node.name} goes`)
        continue
      }
      const opened = node.enclosureStatus !== 'open' && (now as ZoneNode).enclosureStatus === 'open'
      if (opened && !storeys.has(node.parentId) && !told)
        wrong.push(`nothing said that ${node.name} is left open`)
    }
    const own = authored(node, names)
    const held = Object.values(before).filter(
      (one) =>
        (one as Fields & { surfaceBinding?: { target: string } }).surfaceBinding?.target ===
        node.id,
    )
    if (told || (!Object.keys(own).length && !held.length)) continue
    // What the joints of walls cut off is no piece of its own.
    if (!now && areaOf(node.polygon) < 0.5) continue
    const middle = polygonInteriorPoint(node as { polygon: At[]; holes: At[][] })
    const there =
      now ??
      Object.values(after).find(
        (one) =>
          one.type === node.type &&
          one.parentId === node.parentId &&
          inside(middle, one as Surface),
      )
    if (!there) {
      wrong.push(`${node.id} (${names}) went with what was done to it: ${Object.keys(own)}`)
      continue
    }
    for (const [key, value] of Object.entries(own))
      if (!same(value, (there as Fields)[key]))
        wrong.push(
          `${node.id}.${key} (${names}): ${JSON.stringify(value)} became ${JSON.stringify((there as Fields)[key])}`,
        )
    for (const one of held) {
      const [was, is] = [one, after[one.id]].map(
        (n) => (n as { surfaceBinding?: { target: string } } | undefined)?.surfaceBinding?.target,
      )
      if (after[one.id] && (!is || !after[is])) wrong.push(`${one.id} came off ${was}`)
    }
  }
  return wrong
}

/** The scenes a test left with each number of steps to undo. */
const scenes = new Map<number, Nodes>()
const past = () => useScene.temporal.getState().pastStates.length
/** The scene as a save writes it: what is only in hand is not in it. */
const inDocument = (): Nodes => getSavedSceneDocument().nodes
function remember(steps: number, nodes: Nodes) {
  for (const later of [...scenes.keys()]) if (later > steps) scenes.delete(later)
  scenes.set(steps, nodes)
}

/** Undone one step after the other and redone, every scene a release left is exactly there again. */
export function checkHistory() {
  settleOwed()
  const top = past()
  const upTo = Math.max(-1, ...scenes.keys())
  if (upTo > top) return scenes.clear()
  const go = (way: 'undo' | 'redo') => {
    const steps = past()
    useScene.temporal.getState()[way]()
    if (past() === steps) throw Error(`Nothing to ${way} at step ${steps}`)
    const known = scenes.get(past())
    const wrong = known && differenceOf(known, inDocument())
    if (wrong) throw Error(`${way} to step ${past()} leaves${wrong}`)
  }
  const known = [...scenes.keys()]
  if (known.length < 2) return scenes.clear()
  while (past() > Math.min(...known)) go('undo')
  while (past() < Math.max(...known)) go('redo')
  scenes.clear()
}

export function forgetEdits() {
  scenes.clear()
  made.clear()
  unseen = owed = null
  told = false
}

/**
 * What an input is to the edit in hand: a button let go or a whole click puts it down, an arrow key
 * moves things by itself, a cancel gives it up; another press may do any of these.
 */
export type InputKind = 'release' | 'click' | 'moves' | 'cancel' | 'press'

/** What a press or its release showed first: nobody saw it before pressing. */
let unseen: HandleEditPlan | null = null
/** Let go of and still in hand without a word: only the click that ends that press may follow. */
let owed: HandleEditPlan | null = null
/** Whether this press was told why nothing is put down: its click need not say it again. */
let told = false
function settleOwed() {
  const nothing = owed
  owed = null
  if (nothing) throw Error('Let go of, and nothing was saved or said')
}

/** The scene as it is before an input, and the check of what that saved. */
function watched(kind: InputKind) {
  if (kind === 'click') owed = null
  else settleOwed()
  const { nodes: before } = useScene.getState()
  const stored = inDocument()
  const { edit } = useHandleReadout.getState()
  if (kind === 'press') told = false
  const screen = onScreen(before)
  const steps = past()
  return () => {
    const after = inDocument()
    const changed = differenceOf(stored, after)
    const { edit: still } = useHandleReadout.getState()
    if (still !== edit) unseen = still
    else if (kind === 'press') unseen = null
    if (kind === 'cancel') {
      const left = changed || (!still && differenceOf(after, useScene.getState().nodes))
      if (edit && left) throw Error(`Given up, and yet it left${left}`)
      return
    }
    if (past() > steps + 1) throw Error(`One input, and ${past() - steps} steps to undo`)
    // A deletion is not asked about: what it took is said as it is done.
    if (changed && past() > steps) {
      const later = onScreen(useScene.getState().nodes).said
      const deleted = !edit && Object.keys(stored).some((id) => isLine(stored[id]) && !after[id])
      const unsaid = lostUnsaid(stored, after, deleted ? `${screen.said}\n${later}` : screen.said)
      if (unsaid.length) throw Error(`Taken without a word:\n${unsaid.join('\n')}`)
    }
    if (past() > steps) {
      remember(steps, stored)
      remember(past(), after)
    }
    if (!changed) {
      // Put down without a word, what was on screen is what is there now. A drag ends with its
      // button, what is carried with the click; either may first show what became of it since.
      if (!edit || edit.refused || (kind !== 'release' && kind !== 'click')) return
      told ||= onScreen(useScene.getState().nodes).said !== screen.said
      if (told) return
      if (still && (still !== edit || edit === unseen)) return
      if (still && kind === 'release') {
        owed = edit
        return
      }
    }
    // What is moved by a key is written without having been shown.
    if (!edit && kind !== 'moves') return
    const { differences, closed } = edit
      ? compareWithShown(before, edit, after, stored)
      : { differences: remade(stored, after), closed: gone(stored, after) }
    if (differences.length) throw Error(`Saved otherwise than shown:\n${differences.join('\n')}`)
    const drawn = edit ? comparedOnScreen(before, screen, after) : []
    if (drawn.length) throw Error(`Saved otherwise than drawn:\n${drawn.join('\n')}`)
    const lost = closed.filter(({ wrong }) => wrong.length)
    if (lost.length) throw Error(`A wall went that should stay: ${JSON.stringify(lost)}`)
  }
}

/** Runs an input; when it wrote the edit on screen, what it saved is what that showed. */
export async function checkRelease<T>(
  input: () => Promise<T>,
  kind: InputKind = 'release',
): Promise<T> {
  const check = watched(kind)
  const result = await input()
  check()
  return result
}

export function checkReleaseNow<T>(release: () => T): T {
  const check = watched('release')
  const result = release()
  check()
  return result
}
