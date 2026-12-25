import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type CeilingNode,
  ItemNode,
  LevelNode,
  type SlabNode,
  WallNode,
  type ZoneNode,
} from '../schema'
import { initializeWallLayout } from '../systems/wall/wall-authoring'
import { reconcileStructureWithStableIds } from '../utils/structure-id'
import { containsPoint } from './polygon-boolean'

type Nodes = Record<string, AnyNode>
type Point = [number, number]
const levelId = 'level_ties'

function plan(walls: Record<string, [Point, Point]>, others: AnyNode[] = []): Nodes {
  const drawn = Object.entries(walls).map(([id, [start, end]]) =>
    WallNode.parse({ id: `wall_${id}`, parentId: levelId, start, end, thickness: 0.2 }),
  )
  initializeWallLayout(drawn)
  const level = LevelNode.parse({ id: levelId, children: [...drawn, ...others].map((n) => n.id) })
  return Object.fromEntries([level, ...drawn, ...others].map((node) => [node.id, node]))
}

/** The same storey with other walls: what is not a wall stays. */
function withWalls(nodes: Nodes, walls: Record<string, [Point, Point]>): Nodes {
  const rest = Object.values(nodes).filter((node) => node.type !== 'wall' && node.type !== 'level')
  const next = plan(walls, [])
  const level = next[levelId] as LevelNode
  return {
    ...next,
    ...Object.fromEntries(rest.map((node) => [node.id, node])),
    [levelId]: {
      ...level,
      children: [
        ...level.children,
        ...rest.filter((node) => node.parentId === levelId).map((node) => node.id),
      ],
    } as AnyNode,
  }
}

const settle = (nodes: Nodes, previousNodes?: Nodes) =>
  reconcileStructureWithStableIds({ nodes, previousNodes }).nodes as Nodes
const all = <T extends AnyNode['type']>(nodes: Nodes, type: T) =>
  Object.values(nodes).filter((node) => node.type === type) as Extract<AnyNode, { type: T }>[]

const box = (name: string, x0: number, x1: number): Record<string, [Point, Point]> => ({
  [`${name}_n`]: [
    [x0, 0],
    [x1, 0],
  ],
  [`${name}_e`]: [
    [x1, 0],
    [x1, 4],
  ],
  [`${name}_s`]: [
    [x1, 4],
    [x0, 4],
  ],
  [`${name}_w`]: [
    [x0, 4],
    [x0, 0],
  ],
})

function item(
  id: string,
  target: string,
  feature: string,
  u: number,
  v: number,
  parentId = levelId,
) {
  return ItemNode.parse({
    id: `item_${id}`,
    parentId,
    position: [u, 0, Math.abs(v)],
    asset: {
      id: 'lamp',
      category: 'x',
      name: 'Lamp',
      thumbnail: '/items/lamp.webp',
      src: '/items/lamp.glb',
      dimensions: [0.4, 0.4, 0.4],
    },
    surfaceBinding: { target, feature, u, v, offset: 0, pose: 'normal' },
    surfaceRotation: 0.5,
  })
}

const within = (surface: SlabNode | CeilingNode, point: Point) =>
  containsPoint([{ outer: surface.polygon, holes: surface.holes }], point)

describe('what stands on a floor or hangs from a ceiling stays tied to one', () => {
  const apart = settle(plan({ ...box('a', 0, 4), ...box('b', 8, 11) }))
  const joined = {
    n: [
      [0, 0],
      [11, 0],
    ],
    e: [
      [11, 0],
      [11, 4],
    ],
    s: [
      [11, 4],
      [0, 4],
    ],
    w: [
      [0, 4],
      [0, 0],
    ],
  } satisfies Record<string, [Point, Point]>

  test('two floors that become one: the item of the one that goes takes the one that stays', () => {
    const slabs = all(apart, 'slab')
    expect(slabs).toHaveLength(2)
    const nodes = { ...apart }
    for (const [i, slab] of slabs.entries()) {
      const x = within(slab, [2, 2]) ? 2 : 9
      nodes[`item_${i}`] = item(`${i}`, slab.id, 'top', x, 2)
    }
    const next = settle(withWalls(nodes, joined), nodes)
    const [floor, ...others] = all(next, 'slab')
    expect(others).toEqual([])
    for (const lamp of all(next, 'item')) {
      const before = nodes[lamp.id] as ItemNode
      expect(lamp).toEqual({
        ...before,
        surfaceBinding: { ...before.surfaceBinding!, target: floor!.id },
      })
    }
  })

  test('an item beside every new floor keeps to the one that took over from its own', () => {
    const away = all(apart, 'slab').find((slab) => within(slab, [9, 2]))!
    const nodes = { ...apart, item_out: item('out', away.id, 'top', 30, 0) }
    const next = settle(withWalls(nodes, joined), nodes)
    const target = (next.item_out as ItemNode).surfaceBinding!.target
    expect(next[target]?.type).toBe('slab')
  })

  test('a ceiling that is cut in two: each lamp is tied to the half that it hangs from', () => {
    const one = settle(plan(joined))
    const ceiling = all(one, 'ceiling')[0]!
    const lamps = [2, 9].map((x) => item(`${x}`, ceiling.id, 'underside', x, -2, ceiling.id))
    const nodes: Nodes = {
      ...one,
      ...Object.fromEntries(lamps.map((lamp) => [lamp.id, lamp])),
      [ceiling.id]: { ...ceiling, children: lamps.map((lamp) => lamp.id) } as AnyNode,
    }
    const divided = settle(
      withWalls(nodes, {
        ...joined,
        middle: [
          [6, 0],
          [6, 4],
        ],
      }),
      nodes,
    )
    expect(all(divided, 'ceiling')).toHaveLength(2)
    for (const lamp of all(divided, 'item')) {
      const host = divided[lamp.parentId!] as CeilingNode
      expect(within(host, [lamp.surfaceBinding!.u, -lamp.surfaceBinding!.v])).toBe(true)
      expect(lamp.surfaceBinding!.target).toBe(host.id)
    }
    // And back again: the half that goes hands its lamp over.
    const whole = settle(withWalls(divided, joined), divided)
    const [left] = all(whole, 'ceiling')
    expect(all(whole, 'item').map((lamp) => lamp.surfaceBinding!.target)).toEqual([
      left!.id,
      left!.id,
    ])
  })

  test('a room opened and closed again has its ceiling, in a house of two storeys as in one', () => {
    const upper = LevelNode.parse({ id: 'level_upper', level: 1 })
    const start = settle(plan(box('a', 0, 4)))
    const second = Object.fromEntries(
      Object.values(plan(box('u', 0, 4))).flatMap((node) =>
        node.type === 'wall' ? [[node.id, { ...node, parentId: upper.id } as AnyNode]] : [],
      ),
    )
    const house = settle({
      ...start,
      ...second,
      [upper.id]: { ...upper, children: Object.keys(second) } as AnyNode,
    } as Nodes)
    const { wall_a_n: _, ...open } = house
    const opened = settle(open as Nodes, house)
    const closed = settle({ ...opened, wall_a_n: house.wall_a_n! }, opened)
    const room = all(closed, 'zone').find((zone: ZoneNode) => zone.parentId === levelId)!
    expect(room.hasCeiling).not.toBe(false)
    expect(all(closed, 'ceiling').some((ceiling) => ceiling.zoneId === room.id)).toBe(true)
  })
})

describe('a new room and the rooms round it', () => {
  test('the room it is drawn across lends it its finishes, whether that room is looked at or not', () => {
    const start = settle(plan(box('a', 0, 4)))
    const room = all(start, 'zone')[0]!
    const finished: Nodes = {
      ...start,
      [room.id]: { ...room, floor: { finish: 'oak' }, wallMaterial: 'white' } as AnyNode,
    }
    const across: Record<string, [Point, Point]> = {
      n: [
        [3, 1],
        [7, 1],
      ],
      e: [
        [7, 1],
        [7, 3],
      ],
      s: [
        [7, 3],
        [3, 3],
      ],
      w: [
        [3, 3],
        [3, 1],
      ],
    }
    const drawn = Object.values(plan(across)).filter((node) => node.type === 'wall')
    const level = finished[levelId] as LevelNode
    const edited: Nodes = {
      ...finished,
      ...Object.fromEntries(drawn.map((wall) => [wall.id, wall])),
      [levelId]: { ...level, children: [...level.children, ...drawn.map((wall) => wall.id)] },
    } as Nodes
    // A browser says what was there before its edit; a server looks at the whole storey.
    const browser = settle(edited, finished)
    const server = settle(edited)
    const added = all(browser, 'zone').filter((zone) => zone.id !== room.id)
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ floor: { finish: 'oak' }, wallMaterial: 'white' })
    expect(browser).toEqual(server)
  })
})
