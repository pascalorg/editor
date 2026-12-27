import { expect, test } from 'bun:test'
import { setZoneIntent } from '../commands/structure'
import { type AnyNode, LevelNode, ZoneNode } from '../schema'
import { area } from './polygon-boolean'
import { paintRegions } from './surface-paint'

type Point = [number, number]
type Nodes = Record<string, AnyNode>
const box = (x: number, z: number, w: number, d: number): Point[] => [
  [x, z],
  [x + w, z],
  [x + w, z + d],
  [x, z + d],
]
const paint = (id: string, polygon: Point[]) => ({ id, polygon, finish: `library:${id}` })
const level = LevelNode.parse({ id: 'level_a' })
const room = (id: string, polygon: Point[], extra: object = {}) =>
  ZoneNode.parse({
    id: `zone_${id}`,
    parentId: level.id,
    name: id,
    polygon,
    spaceRole: 'room',
    enclosureStatus: 'enclosed',
    ...extra,
  })
const scene = (...rooms: ZoneNode[]) =>
  Object.fromEntries([level, ...rooms].map((node) => [node.id, node])) as Nodes
const sizes = (regions: { id: string; polygon: Point[] }[] | undefined) =>
  regions?.map(({ id, polygon }) => [id, +area([{ outer: polygon, holes: [] }]).toFixed(3)])
function after(nodes: Nodes, updates: ReturnType<typeof paintRegions>) {
  const next = { ...nodes }
  for (const { id, data } of updates) next[id] = { ...next[id], ...data } as AnyNode
  return next
}
const floorOf = (nodes: Nodes, id: string) =>
  sizes((nodes[`zone_${id}`] as ZoneNode).floor?.regions)

test('paint takes what lies under it out of older paint, in its own room and hidden in others', () => {
  // The paint of the left room goes on, hidden, under the floor of the right one.
  const nodes = scene(
    room('left', box(0, 0, 4, 4), { floor: { regions: [paint('old', box(3, 1, 3, 2))] } }),
    room('right', box(4, 0, 4, 4), { floor: { regions: [paint('there', box(4, 0, 4, 1.5))] } }),
  )
  const right = (nodes.zone_right as ZoneNode).floor!.regions!
  const next = after(
    nodes,
    paintRegions(nodes, 'zone_right', 'floor', [...right, paint('new', box(4, 1, 1, 1))]),
  )
  expect(floorOf(next, 'right')).toEqual([
    ['there', 5.5],
    ['new', 1],
  ])
  expect(floorOf(next, 'left')).toEqual([['old', 5]])
})

test('what is painted over the edge of a room leaves the visible paint of the next one', () => {
  const nodes = scene(
    room('left', box(0, 0, 4, 4)),
    room('right', box(4, 0, 4, 4), { floor: { regions: [paint('there', box(4, 0, 2, 2))] } }),
  )
  const next = after(
    nodes,
    paintRegions(nodes, 'zone_left', 'floor', [paint('new', box(3, 0, 3, 2))]),
  )
  expect(floorOf(next, 'left')).toEqual([['new', 2]])
  expect(next.zone_right).toBe(nodes.zone_right!)
})

test('paint in the middle of older paint leaves a ring of it, and records with ids of their own', () => {
  const nodes = scene(
    room('a', box(0, 0, 8, 8), { floor: { regions: [paint('old', box(1, 1, 6, 6))] } }),
  )
  const next = after(
    nodes,
    paintRegions(nodes, 'zone_a', 'floor', [
      paint('old', box(1, 1, 6, 6)),
      paint('new', box(3, 3, 2, 2)),
    ]),
  )
  const regions = (next.zone_a as ZoneNode).floor!.regions!
  expect(new Set(regions.map(({ id }) => id)).size).toBe(regions.length)
  const old = regions.filter(({ finish }) => finish === 'library:old')
  expect(sizes(old)!.reduce((sum, [, size]) => sum + (size as number), 0)).toBeCloseTo(32)
})

test('a room told what is painted on it takes that out of the others as well', () => {
  const nodes = scene(
    room('left', box(0, 0, 4, 4), {
      floor: { regions: [paint('old', box(3, 1, 3, 2))] },
      ceiling: { regions: [paint('over', box(3, 1, 3, 2))] },
    }),
    room('right', box(4, 0, 4, 4)),
  )
  const { changes } = setZoneIntent(nodes, {
    zoneId: 'zone_right',
    patch: {
      floor: { regions: [paint('new', box(4, 1, 2, 2))] },
      ceiling: { regions: [paint('high', box(4, 1, 2, 2))] },
    },
  })
  const left = Object.assign(
    {},
    ...changes.flatMap((change) =>
      change.op === 'update' && change.id === 'zone_left' ? [change.data] : [],
    ),
  ) as Partial<ZoneNode>
  expect(sizes(left.floor?.regions)).toEqual([['old', 2]])
  expect(sizes(left.ceiling?.regions)).toEqual([['over', 2]])
})
