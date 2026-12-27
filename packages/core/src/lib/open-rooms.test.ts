import { expect, test } from 'bun:test'
import { deleteZone } from '../commands/structure'
import { applyToScratch, structureChangeBatch } from '../commands/structure/shared'
import { planWallLines, readWallLevel, wallEdit } from '../commands/structure/wall-edit'
import {
  type AnyNode,
  BuildingNode,
  type CeilingNode,
  DoorNode,
  ElevatorNode,
  FloorOpeningNode,
  ItemNode,
  LevelNode,
  type SlabNode,
  StairNode,
  WallNode,
  type ZoneNode,
} from '../schema'
import { initializeWallLayout } from '../systems/wall/wall-authoring'
import { type Nodes, settle, settleAll } from './__fixtures__/random-plan'
import { area, containsPoint, difference, intersection, union } from './polygon-boolean'
import { paintRegions } from './surface-paint'

// A room that stands open has its own floor and ceiling and nothing else; what a stair or a lift
// passes through is open whatever became of the room.

type Point = [number, number]
const list = <T extends AnyNode['type']>(nodes: Nodes, type: T, level?: string) =>
  Object.values(nodes).filter(
    (node) => node.type === type && (!level || node.parentId === level),
  ) as Extract<AnyNode, { type: T }>[]
const shape = ({ polygon, holes }: Pick<ZoneNode, 'polygon' | 'holes'>) => ({
  outer: polygon,
  holes: holes ?? [],
})
const levels = ['level_lower', 'level_upper'] as const

/** A finished room `width` by `depth` on each storey, or on the one asked for. */
function house(width: number, depth: number, on: readonly string[] = levels) {
  const building = BuildingNode.parse({ id: 'building_open', children: [...levels] })
  let nodes: Nodes = { [building.id]: building }
  for (const [i, id] of levels.entries())
    nodes[id] = LevelNode.parse({ id, parentId: building.id, level: i, height: 2.5 })
  for (const level of on) nodes = withWalls(nodes, level, around(width, depth))
  return finished(settleAll(nodes))
}
const around = (width: number, depth: number): Record<string, [Point, Point]> => ({
  south: [
    [0, 0],
    [width, 0],
  ],
  east: [
    [width, 0],
    [width, depth],
  ],
  north: [
    [width, depth],
    [0, depth],
  ],
  west: [
    [0, depth],
    [0, 0],
  ],
})
function withWalls(nodes: Nodes, level: string, lines: Record<string, [Point, Point]>): Nodes {
  const next = { ...nodes }
  for (const [name, [start, end]] of Object.entries(lines)) {
    const id = `wall_${level.slice(6)}${name}`
    next[id] = { ...WallNode.parse({ id, parentId: level, start, end, thickness: 0.1 }) }
  }
  const walls = list(next, 'wall', level).map((wall) => ({ ...wall, links: [] }))
  initializeWallLayout(walls)
  for (const wall of walls) next[wall.id] = wall
  return children(next)
}
function without(nodes: Nodes, ids: readonly string[]): Nodes {
  const next = Object.fromEntries(Object.entries(nodes).filter(([id]) => !ids.includes(id)))
  for (const wall of list(next, 'wall'))
    next[wall.id] = { ...wall, links: wall.links.filter(({ target }) => next[target]) }
  return children(next)
}
function children(nodes: Nodes): Nodes {
  const next = { ...nodes }
  for (const level of list(next, 'level'))
    next[level.id] = {
      ...level,
      children: Object.values(next).flatMap(({ id, parentId }) =>
        parentId === level.id ? [id] : [],
      ),
    } as AnyNode
  return next
}
/** Its floor and ceiling are a person's. */
function finished(nodes: Nodes): Nodes {
  const next = { ...nodes }
  for (const surface of [...list(next, 'slab'), ...list(next, 'ceiling')])
    if (surface.boundary === 'auto')
      next[surface.id] = { ...surface, slots: { surface: 'library:own' } } as AnyNode
  return settleAll(next, nodes)
}
const edit = (nodes: Nodes, next: Nodes) => settleAll(children(next), nodes)

const rooms = (nodes: Nodes, status: ZoneNode['enclosureStatus']) =>
  list(nodes, 'zone').filter((zone) => zone.enclosureStatus === status)
const overlap = (nodes: Nodes) => {
  const zones = list(nodes, 'zone')
  return Math.max(
    0,
    ...zones.flatMap((a, i) =>
      zones
        .slice(i + 1)
        .map((b) => (a.parentId === b.parentId ? area(intersection([shape(a)], [shape(b)])) : 0)),
    ),
  )
}

/** The left-over part of a room whose west wall was put 1 m out, and a partition drawn and moved in it. */
function leftOver() {
  let nodes = house(4, 4, ['level_lower'])
  const study = list(nodes, 'zone')[0]!
  nodes = edit(nodes, { ...nodes, [study.id]: { ...study, name: 'Study' } })
  const door = DoorNode.parse({
    id: 'door_study',
    parentId: 'wall_lowereast',
    wallId: 'wall_lowereast',
    position: [2, 1, 0],
  })
  const lamp = ItemNode.parse({
    id: 'item_lamp',
    parentId: 'level_lower',
    position: [3, 0, 2],
    asset: { id: 'lamp', category: 'x', name: 'Lamp', thumbnail: '', src: '/items/lamp.glb' },
  })
  nodes = edit(nodes, { ...nodes, [door.id]: door, [lamp.id]: lamp })
  const wall = (from: Nodes, name: string, line: [Point, Point]) =>
    edit(from, withWalls(from, 'level_lower', { [name]: line }))
  const west = nodes.wall_lowerwest as WallNode
  nodes = edit(nodes, {
    ...nodes,
    [west.id]: { ...west, start: [-1, 4], end: [-1, 0], links: [] } as AnyNode,
  })
  expect(rooms(nodes, 'open')).toHaveLength(1)
  const at = (x: number): [Point, Point] => [
    [x, 0],
    [x, 4],
  ]
  nodes = wall(nodes, 'partition', at(1.5))
  const first = rooms(nodes, 'open')
  nodes = wall(nodes, 'partition', at(0.75))
  return { nodes, study: study.id, first }
}

test('what is left of a room as an open one lies in no other, and has the outline of its floor', () => {
  const { nodes, first } = leftOver()
  expect(first).toHaveLength(1)
  expect(overlap(nodes)).toBeLessThan(1e-3)
  const [open] = rooms(nodes, 'open')
  const own = [...list(nodes, 'slab'), ...list(nodes, 'ceiling')].filter((surface) =>
    surface.type === 'slab' ? surface.zoneIds?.includes(open!.id) : surface.zoneId === open!.id,
  )
  expect(own.map(({ type }) => type).sort()).toEqual(['ceiling', 'slab'])
  expect(area(difference([shape(open!)], union(own.map(shape))))).toBeLessThan(1e-3)
  expect(open!.boundaryWallIds).toEqual([])
})

test.each(['keep', 'delete'] as const)(
  'deleting an open room (%s its contents) takes its own floor and ceiling and nothing of the room beside it',
  (contents) => {
    const { nodes, study } = leftOver()
    const [open] = rooms(nodes, 'open')
    const plan = deleteZone(nodes, { zoneId: open!.id, contents })
    expect(plan.payload.wallIds).toEqual([])
    expect(plan.payload.openingIds).toEqual([])
    const next = edit(nodes, applyToScratch(nodes, structureChangeBatch(plan.changes)))
    for (const type of ['wall', 'door', 'item'] as const)
      expect(list(next, type)).toHaveLength(list(nodes, type).length)
    expect(rooms(next, 'open')).toEqual([])
    expect(next[study]).toEqual(nodes[study])
    expect(list(next, 'slab')).toHaveLength(1)
    expect(list(next, 'ceiling')).toHaveLength(1)
  },
)

const stairs = () =>
  StairNode.parse({
    id: 'stair_one',
    parentId: 'level_lower',
    position: [1.5, 0, 3],
    stairType: 'spiral',
    totalRise: 2.5,
    fromLevelId: 'level_lower',
    toLevelId: 'level_upper',
    slabOpeningMode: 'destination',
  })
const lift = () =>
  ElevatorNode.parse({
    id: 'elevator_one',
    parentId: 'building_open',
    position: [1.5, 0, 3],
    fromLevelId: 'level_lower',
    toLevelId: 'level_upper',
  })
/** Beside the post of the stair, in its well. */
const OVER: Point = [2, 3.2]
/** What lies over the stair or the lift upstairs, and whether it is open there. */
const landing = (nodes: Nodes, [x, z]: Point = OVER) =>
  list(nodes, 'slab', 'level_upper')
    .filter(({ polygon }) => containsPoint([{ outer: polygon, holes: [] }], [x, z]))
    .map((slab: SlabNode) => containsPoint([shape(slab)], [x, z]))
const below = (nodes: Nodes) =>
  list(nodes, 'ceiling', 'level_lower')
    .filter(({ polygon }) => containsPoint([{ outer: polygon, holes: [] }], OVER))
    .map((ceiling: CeilingNode) => containsPoint([shape(ceiling)], OVER))
const drawnByHand = (nodes: Nodes) =>
  list(nodes, 'floor-opening').filter((one: FloorOpeningNode) => one.metadata.ownerPose)

test.each([
  ['stairs', stairs],
  ['a lift', lift],
])('a room walled off again over %s has its floor open there', (_, owner) => {
  let nodes = house(8, 6)
  nodes = edit(nodes, { ...nodes, [owner().id]: owner() })
  expect([landing(nodes), below(nodes)]).toEqual([[false], [false]])
  const upper = list(nodes, 'wall', 'level_upper').map(({ id }) => id as string)
  const plan = deleteZone(nodes, {
    zoneId: list(nodes, 'zone', 'level_upper')[0]!.id,
    contents: 'keep',
  })
  nodes = edit(
    nodes,
    without(applyToScratch(nodes, structureChangeBatch(plan.changes)) as Nodes, upper),
  )
  expect([landing(nodes), below(nodes)]).toEqual([[], [false]])
  nodes = edit(nodes, withWalls(nodes, 'level_upper', around(8, 6)))
  expect([landing(nodes), below(nodes)]).toEqual([[false], [false]])
  expect(drawnByHand(nodes)).toEqual([])
  const moved = { ...nodes[owner().id]!, position: [5, 0, 3] } as AnyNode
  nodes = edit(nodes, { ...nodes, [moved.id]: moved })
  expect([landing(nodes), landing(nodes, [5.5, 3.2])]).toEqual([[true], [false]])
})

test.each([
  ['stairs', stairs],
  ['a lift', lift],
])('the floor an open room left is cut by %s placed in it', (_, owner) => {
  let nodes = house(8, 6)
  const west = nodes.wall_upperwest as WallNode
  nodes = edit(nodes, without(nodes, [west.id]))
  nodes = edit(
    nodes,
    withWalls(nodes, 'level_upper', {
      partition: [
        [3, 0],
        [3, 6],
      ],
    }),
  )
  expect(rooms(nodes, 'open')).toHaveLength(1)
  nodes = edit(nodes, { ...nodes, [owner().id]: owner() })
  expect([landing(nodes), below(nodes)]).toEqual([[false], [false]])
  expect(settleAll(nodes, nodes)).toEqual(nodes)
  nodes = edit(nodes, without(nodes, [owner().id]))
  expect([landing(nodes), below(nodes)]).toEqual([[true], [true]])
})

test('the ceiling an open room left stays when stairs come up where its lamp hangs', () => {
  let nodes = house(8, 6)
  const ceiling = list(nodes, 'ceiling', 'level_lower')[0]!
  const lamp = ItemNode.parse({
    id: 'item_hung',
    parentId: ceiling.id,
    position: [OVER[0], 0, OVER[1]],
    asset: {
      ...{ id: 'hung', category: 'x', name: 'Lamp', thumbnail: '', src: '/items/lamp.glb' },
      attachTo: 'ceiling',
    },
  })
  const bare = { ...ceiling, slots: undefined, children: [lamp.id] } as AnyNode
  nodes = settleAll({ ...nodes, [ceiling.id]: bare, [lamp.id]: lamp })
  nodes = edit(nodes, without(nodes, ['wall_lowerwest']))
  expect(rooms(nodes, 'open')).toHaveLength(1)
  expect(below(nodes)).toEqual([true])
  nodes = edit(nodes, { ...nodes, stair_one: stairs() })
  expect(below(nodes)).toEqual([false])
})

test('stairs through a ceiling somebody drew do not make the room put up its own', () => {
  let nodes = house(8, 6)
  const [own] = list(nodes, 'ceiling', 'level_lower')
  const drawn = {
    ...own!,
    id: 'ceiling_drawn',
    boundary: 'manual',
    autoFromWalls: false,
    zoneId: undefined,
    polygon: [
      [0.1, 0.6],
      [5.6, 0.6],
      [5.6, 5.9],
      [0.1, 5.9],
    ],
    children: [],
  } as unknown as AnyNode
  const { [own!.id]: _, ...rest } = nodes
  nodes = settleAll({ ...rest, [drawn.id]: drawn } as typeof nodes)
  const before = list(nodes, 'ceiling', 'level_lower').map(({ id }) => id)
  expect(before).toEqual([drawn.id])
  nodes = settleAll(edit(nodes, { ...nodes, stair_one: stairs() }))
  expect(list(nodes, 'ceiling', 'level_lower').map(({ id }) => id)).toEqual(before)
})

test('a well that only touches the edge of a ceiling is no hole in it', () => {
  const nodes = house(4, 6, ['level_lower'])
  const [ceiling] = list(nodes, 'ceiling')
  const holes = (from: number) => {
    const well: Point[] = [
      [from, 1],
      [6, 1],
      [6, 5],
      [from, 5],
    ]
    const opening = FloorOpeningNode.parse({
      id: 'floor-opening_well',
      parentId: 'level_lower',
      drawnOn: 'ceiling',
      polygon: well,
      legacyCeilingCuts: { [ceiling!.id]: [well] },
    })
    return list(settle(children({ ...nodes, [opening.id]: opening })), 'ceiling')[0]!.holes.length
  }
  expect([holes(3), holes(3.95)]).toEqual([1, 0])
})

/** A room divided at 2 m, `done` to its western half, whose west wall is then put 1 m out. */
function westOpen(done: (room: ZoneNode) => Partial<ZoneNode>) {
  let nodes = house(6, 4, ['level_lower'])
  for (const surface of [...list(nodes, 'slab'), ...list(nodes, 'ceiling')])
    nodes[surface.id] = { ...surface, slots: undefined } as AnyNode
  const study = list(nodes, 'zone')[0]!
  nodes = settleAll({ ...nodes, [study.id]: { ...study, name: 'Study' } })
  nodes = parted(nodes, 2)
  const west = list(nodes, 'zone').find((zone) => zone.id !== study.id)!
  nodes = edit(nodes, { ...nodes, [west.id]: { ...west, ...done(west) } })
  const wall = nodes.wall_lowerwest as WallNode
  const off = { ...wall, start: [-1, 4], end: [-1, 0], links: [] } as AnyNode
  nodes = edit(nodes, { ...nodes, [wall.id]: off })
  expect(rooms(nodes, 'open').map(({ id }) => id)).toEqual([west.id])
  return { nodes, study: study.id, west: west.id }
}
const parted = (nodes: Nodes, x: number) =>
  edit(
    nodes,
    withWalls(nodes, 'level_lower', {
      partition: [
        [x, 0],
        [x, 4],
      ],
    }),
  )
const painted = (from: number, to: number) => {
  const polygon: Point[] = [
    [from, 0.5],
    [to, 0.5],
    [to, 3.5],
    [from, 3.5],
  ]
  return {
    floor: { regions: [{ id: 'region_floor', polygon, finish: 'library:floor' }] },
    ceiling: { regions: [{ id: 'region_ceiling', polygon, finish: 'library:ceiling' }] },
  }
}
/** The finish that shows at a place, on the floor and on the ceiling. */
const shown = (nodes: Nodes, at: Point) =>
  (['floor', 'ceiling'] as const).map((side) =>
    list(nodes, 'zone')
      .filter((zone) => containsPoint([shape(zone)], at))
      .map(
        (zone) =>
          zone[side]?.regions?.find(({ polygon }) =>
            containsPoint([{ outer: polygon, holes: [] }], at),
          )?.finish,
      ),
  )

test('paint of an open room is on the floor and ceiling of the room that takes its place', () => {
  const { nodes, study, west } = westOpen(() => painted(1, 1.8))
  const next = parted(nodes, 0.85)
  const regions = (next[study] as ZoneNode).floor!.regions!.map(({ polygon }) => ({
    outer: polygon,
    holes: [],
  }))
  expect(area(regions)).toBeCloseTo(2.4, 6)
  expect(shown(next, [1.4, 2])).toEqual([['library:floor'], ['library:ceiling']])
  expect(rooms(next, 'open').map(({ id }) => id)).toEqual([west as ZoneNode['id']])
  expect(settleAll(next, next)).toEqual(next)
})

/** A person paints over a place of a room, or takes the paint off that shows there. */
function repaint(
  nodes: Nodes,
  id: string,
  side: 'floor' | 'ceiling',
  polygon: Point[],
  finish: string,
) {
  const zone = nodes[id] as ZoneNode
  const regions = [...(zone[side]?.regions ?? []), { id: `region_${finish}`, polygon, finish }]
  const next = { ...nodes }
  for (const { id: key, data } of paintRegions(nodes, id, side, regions))
    next[key] = { ...next[key], ...data } as AnyNode
  return settleAll(next, nodes)
}
function erase(nodes: Nodes, id: string, side: 'floor' | 'ceiling', at: Point) {
  const zone = nodes[id] as ZoneNode
  const record = zone[side]!.regions!.find(({ polygon }) =>
    containsPoint([{ outer: polygon, holes: [] }], at),
  )!
  const regions = zone[side]!.regions!.filter((region) => region.id !== record.id)
  return settleAll({ ...nodes, [id]: { ...zone, [side]: { ...zone[side], regions } } }, nodes)
}
const box = (from: number, to: number): Point[] => [
  [from, 0],
  [to, 0],
  [to, 4],
  [from, 4],
]

test('paint a room took over is its own: painted over or taken off it stays so when the wall goes on', () => {
  const { nodes: start, study } = westOpen(() => painted(1, 1.8))
  let nodes = parted(start, 0.85)
  nodes = repaint(nodes, study, 'floor', box(0.85, 6), 'library:new')
  nodes = erase(nodes, study, 'ceiling', [1.4, 2])
  nodes = parted(nodes, 0.75)
  expect(shown(nodes, [1.4, 2])).toEqual([['library:new'], [undefined]])
  expect(JSON.stringify(list(nodes, 'zone'))).not.toContain('library:ceiling')
})

test('what a room takes over bit by bit are records of their own', () => {
  const { nodes: start, study } = westOpen(() => painted(1, 1.8))
  let nodes = parted(parted(start, 1.5), 1.2)
  for (const side of ['floor', 'ceiling'] as const) {
    const ids = list(nodes, 'zone').flatMap((zone) =>
      (zone[side]?.regions ?? []).map(({ id }) => id),
    )
    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(3)
  }
  nodes = repaint(nodes, study, 'floor', box(1.5, 6), 'library:new')
  nodes = erase(nodes, study, 'ceiling', [1.7, 2])
  expect(shown(nodes, [1.7, 2])).toEqual([['library:new'], [undefined]])
  expect(shown(nodes, [1.35, 2])).toEqual([['library:floor'], ['library:ceiling']])
})

/** The Pantry open, its floor in strips from west to east; a finished one is a person's. */
function inStrips(strips: readonly (readonly [from: number, to: number, finished: boolean])[]) {
  const { nodes: start, west } = westOpen(() => ({ name: 'Pantry', hasCeiling: false }))
  const plain = list(start, 'slab').find(({ zoneIds }) => zoneIds?.includes(west))!
  const floors = strips.map(([from, to, finished], i) => ({
    ...plain,
    id: i ? `slab_strip${i}` : plain.id,
    polygon: box(from, to),
    holes: [],
    ...(finished && { slots: { surface: 'library:oak' } }),
  }))
  const level = start.level_lower as LevelNode
  const nodes = edit(start, {
    ...start,
    ...Object.fromEntries(floors.map((floor) => [floor.id, floor])),
    level_lower: {
      ...level,
      children: [...new Set([...level.children, ...floors.map(({ id }) => id)])],
    },
  } as Nodes)
  return { nodes, west, ids: floors.map(({ id }) => id) }
}

test('floors of an open room that lie apart from each other are a room each', () => {
  const { nodes, ids } = inStrips([
    [0, 0.7, true],
    [1.3, 1.9, true],
  ])
  const under = ids.map((id) => (nodes[id] as SlabNode).zoneIds)
  expect(under.map((of) => of?.length)).toEqual([1, 1])
  expect(new Set(under.flat())).toEqual(new Set(rooms(nodes, 'open').map(({ id }) => id)))
  expect(new Set(under.flat()).size).toBe(2)
})

test.each([
  [true, false],
  [false, true],
])('of floors that lie apart the one nobody did anything to goes (%s, %s)', (near, far) => {
  const { nodes, west, ids } = inStrips([
    [0, 0.6, near],
    [1.1, 1.9, far],
  ])
  expect(rooms(nodes, 'open')).toMatchObject([{ id: west, name: 'Pantry' }])
  const under = list(nodes, 'slab').filter(({ zoneIds }) => zoneIds?.includes(west))
  expect(under.map(({ id }) => id as string)).toEqual([ids[near ? 0 : 1]!])
  expect(settleAll(nodes, nodes)).toEqual(nodes)
})

test.each([0.3, 0.15])('paint in the last %s m of an open room stays where it is', (left) => {
  const { nodes, west } = westOpen(() => painted(0.06, left - 0.06))
  const next = parted(nodes, left)
  expect(rooms(next, 'open').map(({ id }) => id)).toEqual([west as ZoneNode['id']])
  expect(shown(next, [0.075, 2])).toEqual([['library:floor'], ['library:ceiling']])
  for (const type of ['slab', 'ceiling'] as const)
    expect(list(next, type).some((one) => containsPoint([shape(one)], [0.075, 2]))).toBe(true)
})

test.each([
  [1.9, { name: 'Pantry', roomNumber: '101', wallFinish: 'PT-1', ceilingHeight: 2.4 }],
  [0.3, { name: 'Pantry', roomNumber: '101', wallFinish: 'PT-1', ceilingHeight: 2.4 }],
  [0.3, { name: 'Pantry' }],
  [0.1, { roomNumber: '101' }],
  [0.3, { wallMaterial: 'library:paint' }],
])('an open room is there while any of it is left (partition at %s m, with %j)', (x, said) => {
  const { nodes, west } = westOpen(() => said)
  const next = parted(nodes, x)
  expect(next[west]).toMatchObject({ ...said, enclosureStatus: 'open' })
  expect(overlap(next)).toBeLessThan(1e-3)
  // Between two walls 10 cm from each other there is no room.
  if (x < 0.2) return
  const wall = next.wall_lowerwest as WallNode
  const back = { ...wall, start: [0, 4], end: [0, 0] } as AnyNode
  const closed = edit(next, withWalls({ ...next, [wall.id]: back }, 'level_lower', {}))
  expect(closed[west]).toMatchObject({ ...said, enclosureStatus: 'enclosed' })
})

test('an open room nobody did anything to goes when a wall comes into it', () => {
  const { nodes, west } = westOpen(() => ({}))
  expect(parted(nodes, 1.9)[west]).toBeUndefined()
})

test('a room that ends says what of it is lost, and nothing that goes over', () => {
  const { nodes, study, west } = westOpen(() => ({
    ...painted(1, 1.8),
    name: 'Pantry',
    roomNumber: '101',
    wallFinish: 'PT-1',
  }))
  const line = { start: [0, 0] as Point, end: [0, 4] as Point }
  const { changes } = planWallLines(
    readWallLevel(nodes, 'level_lower'),
    new Map([['wall_lowerpartition', line]]),
  )
  const { lost } = wallEdit(readWallLevel(nodes, 'level_lower'), changes, {})
  expect(lost).toMatchObject([
    {
      kind: 'joins',
      room: { id: west },
      into: { id: study },
      settings: ['roomNumber', 'wallFinish'],
    },
  ])
})

test.each([
  ['Nursery', 'Room 1', 'Nursery'],
  ['Room 1', 'Nursery', 'Nursery'],
  // Both or neither named by a person: the one that has more of the place.
  ['Nursery', 'Study', 'Study'],
  ['Room 2', 'Room 1', 'Room 1'],
  ['Porch', 'Room 1', 'Room 1'],
])('%s, the smaller, and %s join as %s', (small, large, stays) => {
  let nodes = parted(house(6, 4, ['level_lower']), 2)
  const [less, more] = list(nodes, 'zone').sort((a, b) => area([shape(a)]) - area([shape(b)]))
  nodes = edit(nodes, {
    ...nodes,
    [less!.id]: { ...less!, name: small },
    [more!.id]: { ...more!, name: large },
  })
  const [kept, gone] = stays === small ? [less!, more!] : [more!, less!]
  const { lost } = wallEdit(
    readWallLevel(nodes, 'level_lower'),
    { create: [], update: [], delete: ['wall_lowerpartition'] },
    {},
  )
  expect(lost).toMatchObject([{ kind: 'joins', room: { id: gone.id }, into: { id: kept.id } }])
  const { wall_lowerpartition: _, ...open } = nodes
  const next = edit(nodes, open)
  expect(rooms(next, 'enclosed')).toMatchObject([{ id: kept.id, name: stays }])
  expect(settleAll(next, next)).toEqual(next)
})
