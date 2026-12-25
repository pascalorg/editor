import { expect, test } from 'bun:test'
import { buildLevelDuplicateCreateOps } from '../building/level-duplication'
import { deleteZone } from '../commands/structure/delete-zone'
import { planWallDeletion } from '../commands/structure/plan-wall-deletion'
import { applyToScratch, structureChangeBatch } from '../commands/structure/shared'
import {
  type LostRoom,
  planWallLines,
  readWallLevel,
  wallEdit,
} from '../commands/structure/wall-edit'
import { evaluateSurface, surfaceCoordinates } from '../intent/surface-charts'
import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  ElevatorNode,
  FloorOpeningNode,
  ItemNode,
  type LevelNode,
  type SlabNode,
  StairNode,
  type WallNode,
  type ZoneNode,
} from '../schema'
import { resolveCeilingHeight } from '../services/level-height'
import { getLevelElevations } from '../services/storey'
import { planWallJoinEdit } from '../systems/wall/wall-join-edit'
import { readWallJoins } from '../systems/wall/wall-joins'
import {
  planWallInsertion,
  uncoveredWallSegments,
  type WallTopologyChanges,
} from '../systems/wall/wall-topology'
import {
  applied,
  type Nodes,
  numbers,
  randomPlan,
  settle,
  settleAll,
} from './__fixtures__/random-plan'
import { isFloorPlacedIntent } from './floor-placed-intent'
import {
  area,
  containsPoint,
  difference,
  distanceToBoundary,
  intersection,
  parted,
  union,
} from './polygon-boolean'
import { polygonInteriorPoint } from './polygon-label'
import { porchPartOf } from './porch-framing-sync'
import { boundariesCross } from './room-graph'
import { paintRegions } from './surface-paint'

// Rooms, floors, ceilings, objects and paint through a run of edits, as a person makes them: what
// one edit leaves is what the next one starts from.

type Point = [number, number]
type Surface = SlabNode | CeilingNode
/** Plans that once lost something, or came out other the second time. */
const HARD = [
  45, 57, 138, 148, 195, 227, 236, 309, 365, 370, 380, 427, 461, 476, 623, 896, 1041, 1072, 1088,
  1099, 1168, 1334, 1371, 1432, 1470, 1530, 1589, 1596, 1802, 2863, 3208, 4173, 4183, 4599, 6356,
  8770, 8962, 2108, 2200, 2673, 3915, 5132, 5909, 6282, 7675, 8152, 8387, 20, 133, 286, 3663, 5160,
  5291, 700, 818, 3524,
]
const seeds = [
  ...Array.from(
    { length: Number(process.env.PLANS ?? 80) },
    (_, i) => i + Number(process.env.FROM ?? 1),
  ),
  ...(process.env.PLANS ? [] : HARD),
]

const list = <T extends AnyNode['type']>(nodes: Nodes, type: T, level?: string | null) =>
  Object.values(nodes).filter(
    (node) => node.type === type && (level === undefined || node.parentId === level),
  ) as Extract<AnyNode, { type: T }>[]
const shape = ({ polygon, holes }: { polygon: Point[]; holes?: Point[][] }) => ({
  outer: polygon,
  holes: holes ?? [],
})
const covers = (one: { polygon: Point[]; holes?: Point[][] }, point: Point) =>
  containsPoint([shape(one)], point)
/**
 * Walls that cross without a corner, or stand on one line. Rooms lie in each other there, or have the
 * face of either wall: that is for what finds the rooms to answer, not for what is in them.
 */
const unclear = (nodes: Nodes) => {
  const lines = [...list(nodes, 'wall'), ...list(nodes, 'separator')]
  const same = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6
  // Where walls all but meet, two closed rooms may both have the few cm² between them.
  const closed = list(nodes, 'zone').filter((zone) => zone.enclosureStatus === 'enclosed')
  const shared = closed.some((a, i) =>
    closed.slice(i + 1).some((b) => {
      const both = a.parentId === b.parentId ? area(intersection([shape(a)], [shape(b)])) : 0
      return both > 0.005 && both < 0.03
    }),
  )
  if (shared) return true
  return lines.some((a, i) =>
    lines
      .slice(i + 1)
      .some(
        (b) =>
          a.parentId === b.parentId &&
          (boundariesCross(a, b) ||
            (same(a.start, b.start) && same(a.end, b.end)) ||
            (same(a.start, b.end) && same(a.end, b.start))),
      ),
  )
}
const levelOf = (node: AnyNode, nodes: Nodes) =>
  nodes[node.parentId!]?.type === 'ceiling' ? nodes[node.parentId!]!.parentId! : node.parentId!

/** Every parent naming its own. */
function whole(nodes: Nodes): Nodes {
  const next = { ...nodes }
  for (const node of Object.values(next)) {
    if (node.type !== 'level' && node.type !== 'ceiling') continue
    const kept = (node.children as string[]).filter((id) => next[id]?.parentId === node.id)
    const come = Object.values(next).flatMap(({ id, parentId }) =>
      parentId === node.id && !kept.includes(id) ? [id] : [],
    )
    next[node.id] = { ...node, children: [...kept, ...come.sort()] } as AnyNode
  }
  return next
}

const isObject = (node: AnyNode) =>
  (node.type === 'item' || isFloorPlacedIntent(node)) && !porchPartOf(node)

/** Where an object is in its storey, in plan. */
function placeOf(item: ItemNode, nodes: Nodes): Point {
  const tie = item.surfaceBinding
  if (!tie) return [item.position[0], item.position[2]]
  const { position } = evaluateSurface(nodes[tie.target]!, tie.feature, tie.u, tie.v)
  return [position[0], position[2]]
}

/** `given`: the surface that has another finish now. */
type Made = { nodes: Nodes; lost: LostRoom[]; edit: string; given?: string }
type Side = 'floor' | 'ceiling'
type Paint = { level: string; side: Side; polygon: Point[]; finish: string }

function editor(seed: number) {
  const random = numbers(seed * 31 + 5)
  const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(random() * items.length)]
  let count = 0
  const id = (kind: string) => {
    count += 1
    return `${kind}_made${seed}x${count}`
  }

  /** Anywhere in it: what is in the middle alone is never in the smaller part of what is divided. */
  const spot = (surface: Surface): Point => {
    const [x, z] = polygonInteriorPoint(surface)
    const [cx, cz] = pick(surface.polygon)!
    const t = pick([0, 0.45, 0.7])!
    const at: Point = [x + (cx - x) * t, z + (cz - z) * t]
    return covers(surface, at) ? at : [x, z]
  }

  /** The walls as the tools change them: what the plan says it does to the rooms, and what it does. */
  function walls(
    nodes: Nodes,
    level: string,
    changes: WallTopologyChanges,
    edit: string,
    detached = false,
  ): Made | undefined {
    const { lost, refused } = wallEdit(readWallLevel(nodes, level), changes, { detached })
    if (refused) return
    const after = applied(nodes, [
      ...changes.create.map(({ node }) => ({
        op: 'create' as const,
        node: { ...node, parentId: node.parentId ?? level } as AnyNode,
      })),
      ...changes.update.map((update) => ({ op: 'update' as const, ...update })),
      ...changes.delete.map((id) => ({ op: 'delete' as const, id })),
    ])
    return { nodes: settleAll(whole(after), nodes), lost, edit }
  }

  function deletion(nodes: Nodes, ids: string[], edit: string): Made | undefined {
    const level = nodes[ids[0]!]!.parentId!
    const { lost, rooms } = wallEdit(
      readWallLevel(nodes, level),
      { create: [], update: [], delete: ids as AnyNodeId[] },
      {},
    )
    const plan = planWallDeletion(nodes, { nodeIds: ids, mintId: id })
    const after: Nodes = applyToScratch(nodes, structureChangeBatch(plan.changes))
    for (const wall of list(after, 'wall'))
      after[wall.id] = { ...wall, links: wall.links.filter(({ target }) => after[target]) }
    const next = settleAll(whole(after), nodes)
    // Which walls that nearly meet close a room may hang on their ids, and the plan has others for
    // the dividers it puts in.
    const found = (from: Nodes) =>
      `${list(from, 'zone', level)
        .map((zone) => `${zone.enclosureStatus} ${cornersOf(zone)}`)
        .sort()}`
    if (found(applied(nodes, rooms)) !== found(next)) return
    // The plan of a deletion is what it does, but for the openings of stairs and lifts and what they
    // do to the storeys above and below.
    const planned = (key: string) => {
      const node = nodes[key]!
      const surface = node.type === 'slab' || node.type === 'ceiling'
      return !(surface ? node.parentId !== level : 'ownerId' in node && node.ownerId)
    }
    const gone = rooms.flatMap((patch) => (patch.op === 'delete' ? [patch.id as string] : []))
    expect({ seed, edit, gone: [...new Set([...gone, ...ids])].filter(planned).sort() }).toEqual({
      seed,
      edit,
      gone: Object.keys(nodes)
        .filter((key) => !next[key])
        .filter(planned)
        .sort(),
    })
    return { nodes: next, lost, edit }
  }

  /** The wall that was moved off its room, and where it stood. */
  let razed: WallNode[] | undefined
  let off: Pick<WallNode, 'id' | 'start' | 'end'> | undefined
  const edits: Record<string, (nodes: Nodes, paint: Paint[]) => Made | undefined> = {
    'move off': (nodes) => {
      const walls = list(nodes, 'zone')
        .filter((zone) => zone.enclosureStatus === 'enclosed')
        .flatMap((zone) => zone.boundaryWallIds)
      const only = walls.filter((id) => walls.indexOf(id) === walls.lastIndexOf(id))
      const wall = nodes[pick(only) ?? ''] as WallNode | undefined
      if (!wall) return
      off = { id: wall.id, start: wall.start, end: wall.end }
      return edits.move!(nodes, [])
    },
    'put back': (nodes) => {
      const back = off
      off = undefined
      if (!back || !nodes[back.id]) return
      const { id: wall, ...line } = back
      const { parentId } = nodes[wall]!
      const { changes, stuck } = planWallLines(
        readWallLevel(nodes, parentId!),
        new Map([[wall, line]]),
      )
      return stuck ? undefined : walls(nodes, parentId!, changes, `put ${wall} back`)
    },
    move: (nodes) => {
      const wall = off ? (nodes[off.id] as WallNode) : pick(list(nodes, 'wall'))
      if (!wall) return
      const by = pick([0.4, -0.7, 2, -2])!
      const [dx, dz] = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
      const length = Math.hypot(dx, dz)
      const to = ([x, z]: Point): Point => [x - (dz / length) * by, z + (dx / length) * by]
      const line = { start: to(wall.start), end: to(wall.end) }
      const level = wall.parentId!
      // By itself it leaves the walls it met, and rooms open.
      if (off || random() < 0.4) {
        const beside = list(nodes, 'wall', level)
        const { links } = planWallJoinEdit(
          readWallJoins(beside, new Map(beside.map((one) => [one.id, one.links]))),
          beside.map((one) => (one.id === wall.id ? { ...one, ...line } : one)),
          {
            release: [
              [wall.id, 'start'],
              [wall.id, 'end'],
              ...wall.links.flatMap(({ port, target, targetPort }) =>
                port === 'through' && targetPort !== 'through'
                  ? [[target, targetPort] as const]
                  : [],
              ),
            ],
          },
        ).forward
        const update = new Map([[wall.id as string, { ...line } as Partial<WallNode>]])
        for (const [one, row] of links as Iterable<readonly [string, WallNode['links']]>)
          update.set(one, { ...update.get(one), links: row })
        return walls(
          nodes,
          level,
          {
            create: [],
            update: [...update].map(([one, data]) => ({ id: one as AnyNodeId, data })),
            delete: [],
          },
          `move ${wall.id} alone by ${by}`,
          true,
        )
      }
      const { changes, stuck } = planWallLines(
        readWallLevel(nodes, level),
        new Map([[wall.id, line]]),
      )
      return stuck ? undefined : walls(nodes, level, changes, `move ${wall.id} by ${by}`)
    },
    draw: (nodes) => {
      const room = pick(list(nodes, 'zone').filter((zone) => zone.spaceRole === 'room'))
      if (!room) return
      const [i, j] = [0, 1].map(() => Math.floor(random() * room.polygon.length))
      const on = (k: number): Point => {
        const [a, b] = [room.polygon[k]!, room.polygon[(k + 1) % room.polygon.length]!]
        const t = pick([0, 0.25, 0.5, 0.7])!
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
      }
      // As the tool does: nothing is built where a wall stands.
      const [side] = uncoveredWallSegments(on(i!), on(j!), list(nodes, 'wall', room.parentId))
      if (!side) return
      const [start, end] = side
      if (Math.hypot(end[0] - start[0], end[1] - start[1]) < 0.8) return
      const drawn = planWallInsertion(nodes as Record<AnyNodeId, AnyNode>, {
        levelId: room.parentId as AnyNodeId,
        start,
        end,
        joinRadius: 0.01,
        wallDefaults: { thickness: 0.1 },
        mintId: () => id('wall'),
        keepDivided: true,
      })
      return drawn.ok
        ? walls(nodes, room.parentId!, drawn.plan.changes, `draw ${start} ${end}`)
        : undefined
    },
    /** A partition across a room that stands open: what is on the side it does not close is there still. */
    'divide an open room': (nodes) => {
      const room = pick(list(nodes, 'zone').filter((zone) => zone.enclosureStatus === 'open'))
      if (!room) return
      const [xs, zs] = [0, 1].map((axis) => room.polygon.map((point) => point[axis]!))
      const along = pick([0, 1] as const)!
      const [from, to] = [Math.min(...[xs!, zs!][along]!), Math.max(...[xs!, zs!][along]!)]
      const at = from + (to - from) * pick([0.2, 0.35, 0.6, 0.75])!
      const across = [Math.min(...[xs!, zs!][1 - along]!), Math.max(...[xs!, zs!][1 - along]!)]
      const [start, end] = across.map((v): Point => (along ? [v, at] : [at, v])) as [Point, Point]
      if (Math.hypot(end[0] - start[0], end[1] - start[1]) < 0.8) return
      // The pen goes to a corner it passes this closely.
      const near = list(nodes, 'wall', room.parentId)
        .flatMap((wall) => [wall.start, wall.end])
        .some((point) => Math.abs(point[along]! - at) < 0.05)
      if (near) return
      const drawn = planWallInsertion(nodes as Record<AnyNodeId, AnyNode>, {
        levelId: room.parentId as AnyNodeId,
        start,
        end,
        joinRadius: 0.01,
        wallDefaults: { thickness: 0.1 },
        mintId: () => id('wall'),
        keepDivided: true,
      })
      return drawn.ok
        ? walls(nodes, room.parentId!, drawn.plan.changes, `divide ${room.id} at ${start} ${end}`)
        : undefined
    },
    delete: (nodes) => {
      const wall = pick(list(nodes, 'wall'))
      return wall && deletion(nodes, [wall.id], `delete ${wall.id}`)
    },
    'delete a room': (nodes) => {
      const room = pick(list(nodes, 'zone').filter((zone) => zone.enclosureStatus === 'enclosed'))
      const ids = room?.boundaryWallIds.filter((key) => nodes[key]) ?? []
      return ids.length ? deletion(nodes, ids, `delete the walls of ${room!.id}`) : undefined
    },
    /** A room taken away as a whole, with what is in it or without. */
    'remove a room': (nodes) => {
      const open = list(nodes, 'zone').filter((zone) => zone.enclosureStatus === 'open')
      const room = pick(
        open.length && random() < 0.7
          ? open
          : list(nodes, 'zone').filter((zone) => zone.enclosureStatus === 'enclosed'),
      )
      if (!room) return
      const contents = pick(['keep', 'delete'] as const)!
      const plan = deleteZone(nodes, { zoneId: room.id, contents })
      if (plan.conflicts?.length) return
      const after: Nodes = applyToScratch(nodes, structureChangeBatch(plan.changes))
      for (const wall of list(after, 'wall'))
        after[wall.id] = { ...wall, links: wall.links.filter(({ target }) => after[target]) }
      const next = settleAll(whole(after), nodes)
      if (room.enclosureStatus === 'open') {
        const built = (from: Nodes) =>
          ['wall', 'door', 'window'].map((type) => list(from, type as 'wall').length)
        expect({ seed, room: room.id, built: built(next) }).toEqual({
          seed,
          room: room.id,
          built: built(nodes),
        })
        expect(next[room.id]).toBeUndefined()
      }
      const objects = Object.values(nodes).filter((node) => isObject(node) && !next[node.id]).length
      if (contents === 'keep') expect({ seed, objects }).toEqual({ seed, objects: 0 })
      // What it takes of the rooms round it when its walls go is told of by the deletion of walls.
      const told = list(nodes, 'zone', room.parentId).filter(
        (zone) => zone.id === room.id || (plan.payload.wallIds.length > 0 && zone.id !== room.id),
      )
      return {
        nodes: next,
        lost: told.map((zone) => ({
          kind: 'deleted',
          room: zone,
          into: null,
          objects: zone.id === room.id ? objects : 0,
        })) as LostRoom[],
        edit: `remove ${room.id}, ${contents} what is in it`,
      }
    },
    'raze a storey': (nodes) => {
      const level = pick(list(nodes, 'level'))!
      const walls = list(nodes, 'wall', level.id)
      if (razed || !walls.length) return
      const made = deletion(
        nodes,
        walls.map(({ id }) => id),
        `raze ${level.id}`,
      )
      if (made) razed = walls
      return made
    },
    'build it again': (nodes) => {
      const again = razed?.filter((wall) => !nodes[wall.id])
      razed = undefined
      if (!again?.length || list(nodes, 'wall', again[0]!.parentId).length) return
      return walls(
        nodes,
        again[0]!.parentId!,
        {
          create: again.map((node) => ({ node: { ...node, children: [] } })),
          update: [],
          delete: [],
        },
        `build ${again[0]!.parentId} again`,
      )
    },
    /** A stair or a lift from the ground to the storey over it. */
    climb: (nodes) => {
      const [lower, upper] = list(nodes, 'level').sort((a, b) => a.level - b.level)
      const floor =
        upper && pick(list(nodes, 'slab', upper.id).filter((one) => area([shape(one)]) > 4))
      if (!(lower && floor)) return
      const [x, z] = polygonInteriorPoint(floor)
      const made =
        random() < 0.5
          ? StairNode.parse({
              id: id('stair'),
              parentId: lower.id,
              position: [x, 0, z],
              stairType: 'spiral',
              totalRise: 2.5,
              fromLevelId: lower.id,
              toLevelId: upper.id,
              slabOpeningMode: 'destination',
            })
          : ElevatorNode.parse({
              id: id('elevator'),
              parentId: lower.parentId,
              position: [x, 0, z],
              fromLevelId: lower.id,
              toLevelId: upper.id,
            })
      return {
        nodes: settleAll(whole({ ...nodes, [made.id]: made as AnyNode }), nodes),
        lost: [],
        edit: `climb by ${made.id}`,
      }
    },
    'move the climb': (nodes) => {
      const owner = pick([...list(nodes, 'stair'), ...list(nodes, 'elevator')])
      if (!owner) return
      const [x, y, z] = owner.position
      const position = [x + pick([0.6, -0.6])!, y, z + pick([0.6, 0, -0.6])!]
      return {
        nodes: settleAll({ ...nodes, [owner.id]: { ...owner, position } as AnyNode }, nodes),
        lost: [],
        edit: `move ${owner.id}`,
      }
    },
    paint: (nodes, paint) => {
      // Half the time over what is painted already, whatever room that is in by now.
      const again = random() < 0.5 ? pick(paint) : undefined
      const side = again?.side ?? pick(['floor', 'ceiling'] as const)!
      const under = again && polygonInteriorPoint({ polygon: again.polygon, holes: [] })
      const room = pick(
        list(nodes, 'zone', again?.level).filter(
          (zone) =>
            zone.enclosureStatus === 'enclosed' &&
            !zone.floor?.support &&
            (!under || covers(zone, under)),
        ),
      )
      if (!room || (side === 'ceiling' && room.hasCeiling === false)) return
      const [x, z] = under ?? polygonInteriorPoint(room)
      const size = pick([0.5, 1.5, 4])!
      const square: Point[] = [
        [x - size, z - size],
        [x + size, z - size],
        [x + size, z + size],
        [x - size, z + size],
      ]
      const [part] = intersection(square, [shape(room)])
      if (!part || part.holes.length) return
      const finish = `library:${id('paint')}`
      const regions = [
        ...(room[side]?.regions ?? []),
        { id: id('region'), polygon: part.outer as Point[], finish },
      ]
      const next = { ...nodes }
      for (const { id: key, data } of paintRegions(nodes, room.id, side, regions))
        next[key] = { ...next[key], ...data } as AnyNode
      paint.push({ level: room.parentId!, side, polygon: part.outer as Point[], finish })
      return { nodes: settleAll(next, nodes), lost: [], edit: `paint the ${side} of ${room.id}` }
    },
    /** The paint that shows somewhere taken off. */
    erase: (nodes, paint) => {
      const records = list(nodes, 'zone').flatMap((zone) =>
        (['floor', 'ceiling'] as const).flatMap((side) =>
          (zone[side]?.regions ?? []).map((region) => ({ zone, side, region })),
        ),
      )
      const one = pick(records.filter(({ zone }) => zone.enclosureStatus === 'enclosed'))
      if (!one) return
      const { zone, side, region } = one
      const regions = zone[side]!.regions!.filter(({ id: key }) => key !== region.id)
      const next = { ...nodes, [zone.id]: { ...zone, [side]: { ...zone[side], regions } } }
      paint.push({ level: zone.parentId!, side, polygon: region.polygon as Point[], finish: '' })
      return {
        nodes: settleAll(next as Nodes, nodes),
        lost: [],
        edit: `erase ${region.finish} of ${zone.id}`,
      }
    },
    place: (nodes) => {
      const surface = pick(
        [...list(nodes, 'slab'), ...list(nodes, 'ceiling')].filter(
          (one) => area([shape(one)]) > 0.5,
        ),
      )
      if (!surface) return
      const [x, z] = spot(surface)
      const under = surface.type === 'ceiling'
      const feature = under ? 'underside' : 'top'
      const tie = pick(['bound', 'named', 'stands'])!
      const item = ItemNode.parse({
        id: id('item'),
        name: id('thing'),
        parentId: under ? surface.id : surface.parentId,
        position: [x, 0, z],
        asset: {
          id: 'thing',
          category: 'x',
          name: 'Thing',
          thumbnail: '/items/thing.webp',
          src: '/items/thing.glb',
          dimensions: [0.2, 0.2, 0.2],
          ...(under ? { attachTo: 'ceiling' } : {}),
        },
        ...(tie === 'bound'
          ? {
              surfaceBinding: {
                target: surface.id,
                feature,
                ...surfaceCoordinates(surface, feature, [
                  x,
                  evaluateSurface(surface, feature, x, z).position[1],
                  z,
                ]),
                offset: 0,
                pose: 'normal',
              },
            }
          : {}),
        ...(tie === 'named' && !under ? { supportSlabId: surface.id } : {}),
      })
      return {
        nodes: settleAll(whole({ ...nodes, [item.id]: item }), nodes),
        lost: [],
        edit: `place ${tie} on ${surface.id}`,
      }
    },
    finish: (nodes) => {
      const surface = pick([
        ...list(nodes, 'slab').filter(({ plateRole }) => plateRole === 'base'),
        ...list(nodes, 'ceiling'),
      ])
      if (!surface) return
      const given = {
        slots: { surface: `library:${id('finish')}` },
        ...(surface.type === 'ceiling' && random() < 0.6 ? { height: pick([2.1, 2.4, 2.9]) } : {}),
      }
      const next = { ...nodes, [surface.id]: { ...surface, ...given } as AnyNode }
      return {
        nodes: settleAll(next, nodes),
        lost: [],
        edit: `finish ${surface.id}`,
        given: surface.id,
      }
    },
    /** Something written of most rooms, found again by its value. */
    describe: (nodes) => {
      const next = { ...nodes }
      for (const room of list(nodes, 'zone')) {
        if (room.spaceRole !== 'room' || random() < 0.3) continue
        const key = pick(['name', 'roomNumber', 'wallFinish', 'wallMaterial', 'ceilingHeight'])!
        count += 1
        const value = key === 'ceilingHeight' ? 3 + count / 1000 : id('said')
        next[room.id] = { ...room, [key]: value } as AnyNode
      }
      return { nodes: settleAll(next, nodes), lost: [], edit: 'describe' }
    },
    /** A wall between a room that stands open and one beside it, a little or a lot. */
    'push into an open room': (nodes) => {
      const open = list(nodes, 'zone').filter((zone) => zone.enclosureStatus === 'open')
      const wall = pick(
        list(nodes, 'wall').filter(({ parentId, start, end }) => {
          const at: Point = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2]
          return open.some(
            (room) => room.parentId === parentId && distanceToBoundary([shape(room)], at) < 0.2,
          )
        }),
      )
      if (!wall) return
      const by = pick([0.1, -0.1, 0.3, -0.3, 1, -1])!
      const [dx, dz] = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
      const length = Math.hypot(dx, dz)
      const to = ([x, z]: Point): Point => [x - (dz / length) * by, z + (dx / length) * by]
      const { changes, stuck } = planWallLines(
        readWallLevel(nodes, wall.parentId!),
        new Map([[wall.id, { start: to(wall.start), end: to(wall.end) }]]),
      )
      return stuck ? undefined : walls(nodes, wall.parentId!, changes, `push ${wall.id} by ${by}`)
    },
    /** The hole of a stair or a lift, reshaped as it may be, or one made by hand. */
    /** An opening drawn by hand, as a record of its own. */
    open: (nodes) => {
      const cut = edits.cut!(nodes, [])
      const surface = cut?.given && (cut.nodes[cut.given] as Surface)
      if (!surface) return
      const opening = FloorOpeningNode.parse({
        id: id('floor-opening'),
        parentId: surface.parentId,
        drawnOn: surface.type === 'ceiling' ? 'ceiling' : 'floor',
        surfaceId: surface.id,
        polygon: surface.holes.at(-1),
      })
      const level = nodes[surface.parentId!] as LevelNode
      const next = {
        ...nodes,
        [level.id]: { ...level, children: [...level.children, opening.id] },
        [opening.id]: opening,
      } as Nodes
      return {
        nodes: settleAll(next, nodes),
        lost: [],
        edit: `open ${opening.id} in ${surface.id}`,
      }
    },
    cut: (nodes) => {
      const surface = pick([
        ...list(nodes, 'slab').filter(({ plateRole }) => plateRole === 'base'),
        ...list(nodes, 'ceiling'),
      ])
      if (!surface || area([shape(surface)]) < 1) return
      const [x, z] = spot(surface)
      // Not from under what stands there.
      if (
        list(nodes, 'item').some(
          (item) => Math.hypot(...placeOf(item, nodes).map((v, i) => v - [x, z][i]!)) < 0.6,
        )
      )
        return
      const hole: Point[] = [
        [x - 0.3, z - 0.2],
        [x + 0.2, z - 0.3],
        [x + 0.3, z + 0.2],
        [x - 0.2, z + 0.3],
      ]
      if (
        area(intersection([shape(surface)], [{ outer: hole, holes: [] }])) <
        area([{ outer: hole, holes: [] }]) - 1e-6
      )
        return
      const metadata = pick([
        { source: 'manual' as const },
        { source: 'stair' as const, stairId: 'stair_gone' },
        { source: 'elevator' as const, elevatorId: 'elevator_gone' },
      ])!
      const next = {
        ...nodes,
        [surface.id]: {
          ...surface,
          holes: [...surface.holes, hole],
          holeMetadata: [...surface.holeMetadata, metadata],
        } as AnyNode,
      }
      return { nodes: settleAll(next, nodes), lost: [], edit: `cut ${surface.id} at ${x},${z}` }
    },
    'storey height': (nodes) => {
      const level = pick(list(nodes, 'level'))!
      const next = { ...nodes, [level.id]: { ...level, height: pick([2.2, 2.5, 3]) } as AnyNode }
      return { nodes: settleAll(next, nodes), lost: [], edit: `height of ${level.id}` }
    },
    'duplicate a storey': (nodes, paint) => {
      const levels = list(nodes, 'level')
      const level = pick(levels)!
      if (levels.length > 2) return
      const { createOps, updateOps, newLevelId } = buildLevelDuplicateCreateOps({
        nodes: nodes as Record<AnyNodeId, AnyNode>,
        level,
        levels,
        preset: 'everything',
      })
      const next: Nodes = { ...nodes }
      for (const { id: key, data } of updateOps) next[key] = { ...next[key], ...data } as AnyNode
      for (const { node } of createOps) next[node.id] = node
      const building = nodes[level.parentId!]!
      next[building.id] = {
        ...next[building.id],
        children: [
          ...new Set([...(next[building.id] as { children?: string[] }).children!, newLevelId]),
        ],
      } as AnyNode
      // Which walls that nearly meet close a room may hang on their ids, and the copy has others.
      const outlines = (from: Nodes, of: string) =>
        `${list(from, 'zone', of).map(cornersOf).sort()}`
      if (outlines(next, newLevelId) !== outlines(nodes, level.id)) return
      // The copy has the floors, the ceilings and the objects of its original, and their ties.
      const own = (from: Nodes, of: string) =>
        [...list(from, 'slab', of), ...list(from, 'ceiling', of)]
          .map((one) => [
            one.type,
            one.slots?.surface,
            one.type === 'ceiling' && one.height,
            one.holeMetadata
              .map(({ source }) => source)
              .filter((source) => source !== 'room')
              .sort(),
            objectsOn(one, from).length,
          ])
          // The new ids of a copy may join two walls the other way: a plain sliver more or less.
          .filter(
            ([, finish, height, holes, objects]) =>
              finish || height || (holes as string[]).length || objects,
          )
          .map((carried) => JSON.stringify(carried))
          .sort()
      expect({ seed, copy: own(next, newLevelId) }).toEqual({ seed, copy: own(nodes, level.id) })
      paint.push(
        ...paint
          .filter((one) => one.level === level.id)
          .map((one) => ({ ...one, level: newLevelId })),
      )
      return { nodes: settleAll(next, nodes), lost: [], edit: `duplicate ${level.id}` }
    },
  }
  return { random, pick, edits }
}

const objectsOn = (surface: Surface, nodes: Nodes) =>
  list(nodes, 'item').filter(
    (item) =>
      item.surfaceBinding?.target === surface.id ||
      item.supportSlabId === surface.id ||
      item.parentId === surface.id,
  )
const cornersOf = (one: { polygon: Point[]; holes?: Point[][] }) =>
  [one.polygon, ...(one.holes ?? [])]
    .map((ring) =>
      ring
        .map((point) => point.map((v) => (Math.round(v * 1e4) / 1e4 + 0).toFixed(4)).join())
        .sort()
        .join(' '),
    )
    .map((ring, i) => (i ? ring : `0 ${ring}`))
    .sort()
    .join(' without ')

/** Every floor and ceiling by its place, with what it carries: no ids. */
const drawing = (nodes: Nodes) =>
  Object.values(nodes)
    .flatMap((node) => {
      if (node.type === 'zone') return [`room ${cornersOf(node)} ${node.enclosureStatus}`]
      if (node.type !== 'slab' && node.type !== 'ceiling') return []
      const objects = objectsOn(node, nodes)
        .map(({ name }) => name)
        .sort()
      const height = node.type === 'ceiling' ? node.height : node.elevation.toFixed(4)
      return [
        `${node.type} ${cornersOf(node)} ${node.slots?.surface} ${height} ${objects.join(',')}`,
      ]
    })
    .sort()

/** The same scene, its rooms, surfaces and objects each having the id of another. The walls keep theirs. */
function renamed(nodes: Nodes): Nodes {
  const names = new Map<string, string>()
  for (const type of ['zone', 'slab', 'ceiling', 'item'] as const) {
    const ids = list(nodes, type)
      .map(({ id }) => id as string)
      .sort()
    for (const [i, id] of ids.entries()) names.set(id, ids[ids.length - 1 - i]!)
  }
  const text = JSON.stringify(Object.values(nodes).reverse()).replace(
    /(?:zone|slab|ceiling|item)_[A-Za-z0-9_-]+/g,
    (id) => names.get(id) ?? id,
  )
  return Object.fromEntries((JSON.parse(text) as AnyNode[]).map((node) => [node.id, node]))
}

/** What holds after every edit. */
function check(
  before: Nodes,
  { nodes, lost, given, edit }: Made,
  at: object,
  paint: readonly Paint[],
) {
  const wrong: string[] = []
  const say = (text: string) => wrong.push(text)
  const told = new Set(lost.map(({ room }) => room.id as string))
  /** Whether it is said that this of a room goes. */
  const tells = (room: string, setting: string) =>
    lost.some(
      (one) =>
        one.room.id === room &&
        ('settings' in one
          ? one.settings.includes(setting)
          : ['deleted', 'settings'].includes(one.kind)),
    )

  const bodies = list(nodes, 'wall').map(({ parentId, start, end, thickness, justification }) => {
    const length = Math.hypot(end[0] - start[0], end[1] - start[1]) || 1
    const half = (thickness ?? 0.1) / (justification ? 1 : 2) + 0.03
    const [x, z] = [
      ((end[0] - start[0]) / length) * half,
      ((end[1] - start[1]) / length) * half,
    ] as const
    const outer: Point[] = [
      [start[0] - x - z, start[1] - z + x],
      [end[0] + x - z, end[1] + z + x],
      [end[0] + x + z, end[1] + z - x],
      [start[0] - x + z, start[1] - z - x],
    ]
    return { level: parentId, outer, holes: [] }
  })
  /** Inside a wall there is no floor or ceiling to see. */
  const inWall = (level: string | null, point: Point) =>
    containsPoint(
      bodies.filter((body) => body.level === level),
      point,
    )

  // Every object is where it was, on a surface that is there, and on the one at its place.
  for (const item of list(nodes, 'item')) {
    const parent = nodes[item.parentId!]
    if (!parent) say(`${item.id} is nowhere`)
    else if (!(parent as LevelNode).children.includes(item.id as never))
      say(`${item.id} is not among what is on ${parent.id}`)
    const target = item.surfaceBinding?.target ?? item.supportSlabId
    const own = (target ? nodes[target] : parent?.type === 'ceiling' ? parent : undefined) as
      | Surface
      | undefined
    if (target && !own) {
      say(`${item.id} is tied to nothing`)
      continue
    }
    const place = placeOf(item, nodes)
    const was = before[item.id] as ItemNode | undefined
    if (was) {
      const old = placeOf(was, before)
      if (Math.hypot(old[0] - place[0], old[1] - place[1]) > 1e-6) say(`${item.id} moved`)
    }
    if (!own) {
      const floors = (from: Nodes) =>
        list(from, 'slab', item.parentId).filter((slab) => !slab.recessed && covers(slab, place))
      const lay = (from: Nodes) => floors(from).length > 0
      const rooms = floors(before).flatMap(({ zoneIds }) => zoneIds ?? []) as string[]
      // Outside where its room grew smaller, but never on bare ground in a room that opened.
      const inside = list(nodes, 'zone', item.parentId).some(
        (zone) => rooms.includes(zone.id) && covers(zone, place),
      )
      const well = list(nodes, 'floor-opening', item.parentId).some(
        (opening) => opening.ownerId && covers(opening, place),
      )
      if (was && inside && !well && lay(before) && !lay(nodes))
        say(`${item.id} has no floor any more`)
      continue
    }
    if (covers(own, place)) continue
    // By its edge it stands on its floor still.
    const foot: Point[] = [
      [place[0] - 0.1, place[1] - 0.1],
      [place[0] + 0.1, place[1] - 0.1],
      [place[0] + 0.1, place[1] + 0.1],
      [place[0] - 0.1, place[1] + 0.1],
    ]
    if (own.type === 'slab' && intersection([shape(own)], foot).length) continue
    if (inWall(levelOf(item, nodes), place)) continue
    const other = list(nodes, own.type, levelOf(item, nodes)).find((one) => covers(one, place))
    if (other) say(`${item.id} is on ${own.id} and not on ${other.id}`)
  }
  const objects = lost.reduce((sum, one) => sum + (one.kind === 'deleted' ? one.objects : 0), 0)
  const gone = Object.values(before).filter((node) => isObject(node) && !nodes[node.id]).length
  if (gone !== objects) say(`${gone} objects went, ${objects} told of`)

  // No surface lies in another, nor a ceiling in the floor above.
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  for (const type of ['slab', 'ceiling'] as const) {
    const own = list(nodes, type).filter(({ boundary }) => boundary === 'auto')
    for (const [i, a] of own.entries())
      for (const b of own.slice(i + 1)) {
        if (a.parentId !== b.parentId) continue
        if (a.type === 'slab' && a.plateRole !== (b as SlabNode).plateRole) continue
        const touch = intersection([shape(a)], [shape(b)]).length > 0
        const both = touch ? area(parted(shape(a), shape(b)).inside) : 0
        if (both > 0.01) say(`${a.id} lies ${both.toFixed(3)} in ${b.id}`)
      }
  }
  // Where a floor or a ceiling had a hole of its own, what lies there now has it.
  for (const type of ['slab', 'ceiling'] as const)
    for (const surface of list(before, type))
      for (const [i, hole] of surface.holes.entries()) {
        const source = surface.holeMetadata[i]?.source ?? 'manual'
        if (source === 'room' || source === 'floor-opening') continue
        const at = polygonInteriorPoint({ polygon: hole, holes: [] })
        if (inWall(surface.parentId, at) || area([{ outer: hole, holes: [] }]) < 0.01) continue
        // The rest of a cut-out may be left beside what it was in.
        if (!covers({ polygon: surface.polygon }, at)) continue
        const over = list(nodes, type, surface.parentId).find(
          (one) =>
            one.boundary === surface.boundary &&
            containsPoint([{ outer: one.polygon, holes: [] }], at),
        )
        if (over && covers(over, at)) say(`${over.id} closed a ${source} hole of ${surface.id}`)
      }
  for (const ceiling of list(nodes, 'ceiling')) {
    const own = elevations.get(ceiling.parentId!)!
    const height = own.baseY + resolveCeilingHeight(ceiling, nodes as Record<AnyNodeId, AnyNode>)
    for (const slab of list(nodes, 'slab')) {
      const level = elevations.get(slab.parentId!)!
      if (level.ordinal !== own.ordinal + 1 || slab.recessed) continue
      const under = level.baseY + slab.elevation - slab.thickness
      if (height <= under + 1e-6) continue
      if (area(intersection([shape(ceiling)], [shape(slab)])) > 0.01)
        say(`${ceiling.id} is built in ${slab.id}`)
    }
  }

  // No room lies in another, whether walls close it or not.
  const rooms = list(nodes, 'zone').filter(
    (zone) => zone.spaceRole === 'room' && zone.autoFromWalls,
  )
  for (const [i, a] of rooms.entries())
    for (const b of rooms.slice(i + 1)) {
      if (a.parentId !== b.parentId) continue
      const both = area(intersection([shape(a)], [shape(b)]))
      if (both > 0.01) say(`${a.id} and ${b.id} are both on ${both.toFixed(3)} m²`)
    }
  for (const room of rooms) {
    if (room.enclosureStatus !== 'open') continue
    if (room.boundaryWallIds.length) say(`${room.id} owns walls`)
    const own = [
      ...list(nodes, 'slab').filter(({ zoneIds }) => zoneIds?.includes(room.id)),
      ...list(nodes, 'ceiling').filter(({ zoneId }) => zoneId === room.id),
    ].map(({ polygon, holes, holeMetadata }) => ({
      outer: polygon,
      holes: holes.filter((_, at) => holeMetadata[at]?.source === 'room'),
    }))
    // What is left of its floor or ceiling may all lie under the wall beside it: it has its place still.
    const beside = own.length && !(area(intersection([shape(room)], union(own))) > 1e-3)
    const bare = own.length && !beside ? area(difference([shape(room)], union(own))) : 0
    if (bare > 0.01) say(`${room.id} has ${bare.toFixed(3)} m² of nothing`)
  }

  // What a stair or a lift goes through is open, and by an opening that is its own.
  for (const owner of [...list(nodes, 'stair'), ...list(nodes, 'elevator')]) {
    const at: Point = [owner.position[0] + 0.5, owner.position[2] + 0.2]
    for (const [type, level] of [
      ['ceiling', owner.fromLevelId],
      ['slab', owner.toLevelId],
    ] as const)
      for (const surface of list(nodes, type, level))
        if (surface.boundary === 'auto' && covers(surface, at) && !inWall(level!, at))
          say(`${surface.id} closes ${owner.id}`)
  }
  for (const opening of list(nodes, 'floor-opening'))
    if (opening.ownerId && opening.metadata.ownerPose) say(`${opening.id} is read as made by hand`)

  // What an opening was drawn in is there still, open where it is.
  for (const opening of list(nodes, 'floor-opening').filter(({ ownerId }) => !ownerId)) {
    if (opening.surfaceId && !nodes[opening.surfaceId]) say(`${opening.id} is tied to nothing`)
    const type = opening.drawnOn === 'ceiling' ? 'ceiling' : 'slab'
    const at = polygonInteriorPoint({ polygon: opening.polygon, holes: [] })
    const over = (from: Nodes) =>
      list(from, type, opening.parentId).filter(
        (one) => one.boundary === 'auto' && covers({ polygon: one.polygon }, at),
      )
    const was = before[opening.id] ? over(before) : []
    if (!was.length || inWall(opening.parentId, at)) continue
    const of = was.flatMap((one) =>
      one.type === 'slab' ? (one.zoneIds ?? []) : one.zoneId ? [one.zoneId] : [],
    )
    if (of.some((room) => told.has(room))) continue
    // A closed room made smaller leaves what is outside it.
    const closed = (from: Nodes, room: string) =>
      (from[room] as ZoneNode | undefined)?.enclosureStatus === 'enclosed'
    const smaller = of.some((room) => closed(before, room) && closed(nodes, room))
    // One over the edge is no hole but a bite out of it.
    const bites = list(nodes, type, opening.parentId).some(({ polygon }) =>
      opening.polygon.some(
        (point) => distanceToBoundary([{ outer: polygon, holes: [] }], point) < 0.02,
      ),
    )
    if (!over(nodes).length && !bites && !smaller) say(`what ${opening.id} was drawn in went`)
    // A wall over it keeps its strip of floor.
    const cut = over(nodes).every((one) =>
      one.holeMetadata.some(({ openingId }) => openingId === opening.id),
    )
    if (!cut) say(`${opening.id} is closed`)
  }

  // Nothing of a room that stood open drops out: each part is in a room, or stays as it was.
  const closed = list(nodes, 'zone').filter(({ enclosureStatus }) => enclosureStatus !== 'open')
  for (const room of list(before, 'zone')) {
    if (room.enclosureStatus !== 'open' || told.has(room.id)) continue
    for (const type of ['slab', 'ceiling'] as const)
      for (const surface of list(before, type, room.parentId)) {
        const rooms = surface.type === 'slab' ? (surface.zoneIds ?? []) : [surface.zoneId]
        if (rooms.length !== 1 || rooms[0] !== room.id) continue
        const now = list(nodes, type, room.parentId)
        for (const item of objectsOn(surface, before)) {
          if (!nodes[item.id] || !covers(surface, placeOf(item, before))) continue
          const at = placeOf(item, before)
          const well = list(nodes, 'floor-opening', room.parentId).some(
            (opening) => opening.ownerId && covers(opening, at),
          )
          if (!well && !inWall(room.parentId, at) && !now.some((one) => covers(one, at)))
            say(`${item.id} has no ${type} any more`)
        }
        for (const [i, hole] of surface.holes.entries()) {
          if ((surface.holeMetadata[i]?.source ?? 'manual') !== 'manual') continue
          const at = polygonInteriorPoint({ polygon: hole, holes: [] })
          if (
            !inWall(room.parentId, at) &&
            !now.some((one) => covers({ polygon: one.polygon }, at))
          )
            say(`the hole of ${surface.id} at ${at} is in nothing`)
        }
        const finish = surface.slots?.surface
        if (!finish || surface.id === given) continue
        const kept = [
          ...closed.filter(({ parentId }) => parentId === room.parentId),
          ...now.filter(({ slots }) => slots?.surface === finish),
        ].map((one) => ({ outer: one.polygon, holes: [] as Point[][] }))
        kept.push(...bodies.filter(({ level }) => level === room.parentId))
        const left = kept.reduce((rest, one) => (rest.length ? difference(rest, one) : rest), [
          { outer: surface.polygon, holes: [] as Point[][] },
        ] as ReturnType<typeof difference>)
        for (const part of left) {
          const size = area([part])
          const round = part.outer.reduce((sum, [x, z], i) => {
            const to = part.outer[(i + 1) % part.outer.length]!
            return sum + Math.hypot(to[0] - x, to[1] - z)
          }, 0)
          if (size > 0.6 && (2 * size) / round > 0.35)
            say(`${size.toFixed(2)} m² of ${surface.id} dropped out`)
        }
      }
  }

  // What a person did is there, or its going was told of.
  for (const node of [...list(before, 'slab'), ...list(before, 'ceiling')]) {
    const finish = node.slots?.surface
    if (!finish || node.id === given || area([shape(node)]) < 0.5) continue
    if (list(nodes, node.type).some(({ slots }) => slots?.surface === finish)) continue
    const rooms: string[] = node.type === 'slab' ? (node.zoneIds ?? []) : [node.zoneId!]
    // A floor of no room is what lies under a wall, and goes where that goes.
    if (!rooms.length) continue
    const side = node.type === 'slab' ? 'floor' : 'ceiling'
    if (!rooms.some((id) => tells(id, side))) say(`the finish of ${node.id} went`)
  }
  for (const room of list(before, 'zone')) {
    for (const key of ['roomNumber', 'wallFinish', 'wallMaterial', 'ceilingHeight'] as const) {
      const value = room[key]
      if (!value || value === 2.7 || edit === 'describe') continue
      if (!list(nodes, 'zone').some((zone) => zone[key] === value) && !tells(room.id, key))
        say(`the ${key} of ${room.id} went`)
    }
    const { name } = room
    // While any of its place is in no closed room, one that something is written of stands open there.
    const written = [name, room.roomNumber, room.wallFinish, room.wallMaterial].some((text) =>
      text?.startsWith('said'),
    )
    const deleted = lost.some((one) => one.room.id === room.id && one.kind === 'deleted')
    if (room.enclosureStatus === 'open' && written && !nodes[room.id] && !deleted) {
      const beside = closed.filter(({ parentId }) => parentId === room.parentId).map(shape)
      const left = area(difference([shape(room)], union(beside)))
      if (left > 0.01 + 0.02 * area([shape(room)]))
        say(`${room.id} went with ${left.toFixed(3)} m² left`)
    }
    if (/^said/.test(name) && edit !== 'describe' && !told.has(room.id))
      if (!list(nodes, 'zone').some((zone) => zone.name === name)) say(`${name} went`)
  }

  // Every painted place is on one record, and what was painted over or taken off stays away.
  const records = list(nodes, 'zone').flatMap(({ floor, ceiling, parentId: level }) => [
    ...(floor?.regions ?? []).map((region) => ({ ...region, level, side: 'floor' })),
    ...(ceiling?.regions ?? []).map((region) => ({ ...region, level, side: 'ceiling' })),
  ])
  for (const [i, a] of records.entries()) {
    for (const b of records.slice(i + 1)) {
      if (a.level !== b.level || a.side !== b.side) continue
      if (a.id === b.id) say(`${a.id} is there twice`)
      if (area(intersection(a.polygon, b.polygon)) > 0.01)
        say(`${a.finish} and ${b.finish} are both on one place`)
    }
    const from = paint.findIndex(
      (one) => one.finish === a.finish && one.level === a.level && one.side === a.side,
    )
    for (const later of paint.slice(from + 1))
      if (later.level === a.level && later.side === a.side && later.finish !== a.finish)
        if (area(intersection(a.polygon, later.polygon)) > 0.01) say(`${a.finish} is back`)
  }

  // Of what is painted on one place only the last shows.
  for (const { level, side, polygon } of paint) {
    const point = polygonInteriorPoint({ polygon, holes: [] })
    const last = paint.findLast(
      (one) => one.level === level && one.side === side && covers(one, point),
    )!
    if (!last.finish) continue
    for (const zone of list(nodes, 'zone', level)) {
      if (!covers(zone, point)) continue
      const shown = zone[side]?.regions?.findLast((region) => covers(region, point))?.finish
      if (shown && shown !== last.finish) say(`${zone.id} shows ${shown}, not ${last.finish}`)
    }
    // It may lie hidden while its place is in another room, and goes only with its own.
    const holders = (from: Nodes) =>
      list(from, 'zone', level).filter((zone) =>
        zone[side]?.regions?.some((one) => one.finish === last.finish && covers(one, point)),
      )
    const had = holders(before)
    // Where a room stood open it shows on in the room that has the place now.
    const stood = had.some((zone) => zone.enclosureStatus === 'open' && covers(zone, point))
    const there = list(nodes, 'zone', level).find(
      (zone) => zone.enclosureStatus === 'enclosed' && covers(zone, point),
    )
    if (stood && there && !holders(nodes).includes(there))
      say(`${there.id} does not show the paint ${last.finish}`)
    if (had.length && !holders(nodes).length && !had.every(({ id }) => told.has(id)))
      say(`the paint ${last.finish} went`)
  }
  expect({ ...at, wrong }).toEqual({ ...at, wrong: [] })
}

/** Things done to the rooms, one opened, divided where it stands open, and closed again. */
export const DIVIDED = [
  ...['finish', 'finish', 'place', 'cut', 'place', 'cut', 'paint', 'move off'],
  ...['divide an open room', 'put back', 'delete', 'undo', 'move', 'divide an open room'],
]

/** Done only where asked for: what the seeds are does not change with them. */
const ORDERED = new Set([
  ...[
    'describe',
    'erase',
    'push into an open room',
    'open',
    'remove a room',
    'raze a storey',
    'build it again',
    'climb',
    'move the climb',
  ],
])

/** Every object, surface and paint is where it belongs after these edits of each plan, or after its own. */
export function surfaceOwnerPlans(order?: readonly string[]) {
  const only = process.env.EDITS?.split(',')
  test.each(seeds)('plan %i', (seed) => {
    const { random, pick, edits } = editor(seed)
    let paint: Paint[] = []
    let nodes = settleAll(randomPlan(seed).nodes)
    const past: { nodes: Nodes; paint: Paint[] }[] = []
    const done: string[] = []
    const steps = order?.length ?? 5 + Math.floor(random() * 6)
    for (let step = 0; step < steps; step += 1) {
      const kind =
        order?.[step] ??
        pick([
          ...Object.keys(edits).filter((name) => !ORDERED.has(name)),
          'move',
          'draw',
          'place',
          'finish',
          'undo',
        ])!
      if (only && !only.includes(kind)) continue
      if (kind === 'undo') {
        const last = past.pop()
        if (last) ({ nodes, paint } = last)
        done.push('undo')
        continue
      }
      const next = [...paint]
      const made = edits[kind]!(nodes, next)
      if (!made || unclear(made.nodes)) continue
      done.push(made.edit)
      const at = { seed, step, done }
      check(nodes, made, at, next)
      expect({ ...at, again: settle(made.nodes) }).toEqual({ ...at, again: made.nodes })
      expect({ ...at, again: settleAll(made.nodes, made.nodes) }).toEqual({
        ...at,
        again: made.nodes,
      })
      expect({ ...at, renamed: drawing(settle(renamed(made.nodes))) }).toEqual({
        ...at,
        renamed: drawing(made.nodes),
      })
      past.push({ nodes, paint })
      nodes = made.nodes
      paint = next
    }
  })
}
