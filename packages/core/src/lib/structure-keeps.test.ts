import { describe, expect, test } from 'bun:test'
import { buildLevelDuplicateCreateOps } from '../building/level-duplication'
import { readWallLevel, wallEdit } from '../commands/structure/wall-edit'
import { evaluateSurface } from '../intent/surface-charts'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  FloorOpeningNode,
  ItemNode,
  LevelNode,
  type SeparatorNode,
  SlabNode,
  WallNode,
  type ZoneNode,
} from '../schema'
import { resolveCeilingHeight } from '../services/level-height'
import { initializeWallLayout } from '../systems/wall/wall-authoring'
import { type Nodes, randomEdit, randomPlan, settle } from './__fixtures__/random-plan'
import { floorRoomFaces } from './floor-room-faces'
import { area, containsPoint } from './polygon-boolean'
import { polygonInteriorPoint } from './polygon-label'
import { paintRegions } from './surface-paint'

// What a person did to a floor or a ceiling is theirs: an edit of the walls never takes it away,
// swaps it with another's or leaves what stands on it behind.

type Point = [number, number]
const seeds = Array.from(
  { length: Number(process.env.PLANS ?? 150) },
  (_, i) => i + Number(process.env.FROM ?? 1),
)
const lower = 'level_lower'
const upper = 'level_upper'

const wall = (id: string, start: Point, end: Point, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: upper, start, end, thickness: 0.1, ...extra })
const all = <T extends AnyNode['type']>(nodes: Nodes, type: T, level = upper) =>
  Object.values(nodes).filter((node) => node.type === type && node.parentId === level) as Extract<
    AnyNode,
    { type: T }
  >[]
const within = (surface: SlabNode | CeilingNode, point: Point) =>
  containsPoint([{ outer: surface.polygon, holes: surface.holes }], point)

/** Two storeys; the walls joined, then settled. */
function house(own: WallNode[], others: AnyNode[] = [], height = 3): Nodes {
  const levels = [lower, upper].map((id, level) =>
    LevelNode.parse({ id, level, height, parentId: 'building_a' }),
  )
  return settle(
    joined(
      Object.fromEntries(
        [
          BuildingNode.parse({ id: 'building_a', children: [lower, upper] as never }),
          ...levels,
          ...own,
          ...others,
        ].map((node) => [node.id, node]),
      ),
    ),
  )
}
/** The same nodes with their walls joined where they meet now, and each level naming its own. */
function joined(nodes: Nodes): Nodes {
  const next = { ...nodes }
  for (const id of [lower, upper]) {
    const own = all(next, 'wall', id).map((one) => ({ ...one, links: undefined }))
    initializeWallLayout(own as unknown as WallNode[])
    for (const one of own) next[one.id] = one as unknown as WallNode
    next[id] = {
      ...next[id],
      children: Object.values(next).flatMap((node) => (node.parentId === id ? [node.id] : [])),
    } as AnyNode
  }
  return next
}
const change = (nodes: Nodes, id: string, data: object): Nodes => ({
  ...nodes,
  [id]: { ...nodes[id], ...data } as AnyNode,
})
/** An edit of the walls and what it settles to. */
const edited = (nodes: Nodes, id: string, data: object) =>
  settle(joined(change(nodes, id, data)), nodes)

const item = (id: string, target: SlabNode | CeilingNode, u: number, v: number) =>
  ItemNode.parse({
    id: `item_${id}`,
    parentId: target.type === 'ceiling' ? target.id : upper,
    position: [u, 0, Math.abs(v)],
    asset: {
      id: 'lamp',
      category: 'x',
      name: 'Lamp',
      thumbnail: '/items/lamp.webp',
      src: '/items/lamp.glb',
      dimensions: [0.4, 0.4, 0.4],
    },
    surfaceBinding: {
      target: target.id,
      feature: target.type === 'ceiling' ? 'underside' : 'top',
      u,
      v,
      offset: 0,
      pose: 'normal',
    },
  })
/** Where a tied item is, in its storey. */
const placeOf = (nodes: Nodes, id: string) => {
  const { surfaceBinding: tie } = nodes[id] as ItemNode
  return evaluateSurface(nodes[tie!.target]!, tie!.feature, tie!.u, tie!.v).position
}

const square4 = (): Point[] => [
  [-0.5, -0.5],
  [4.5, -0.5],
  [4.5, 4.5],
  [-0.5, 4.5],
]
const upstairs = () => [
  wall('n', [0, 0], [4, 0]),
  wall('e', [4, 0], [4, 4]),
  wall('s', [4, 4], [0, 4]),
]
/** From the storey below, through both. */
const tall = wall('tall', [0, 4], [0, 0], {
  parentId: lower,
  top: { target: upper, feature: 'top', offset: 0, value: 6 },
})

describe('a room that opens and closes again', () => {
  const start = () => {
    let nodes = house([...upstairs(), tall])
    const [zone] = all(nodes, 'zone')
    const [ceiling] = all(nodes, 'ceiling')
    const [floor] = all(nodes, 'slab')
    nodes = change(nodes, zone!.id, { name: 'Study', floor: { finish: 'oak' } })
    nodes = change(nodes, ceiling!.id, {
      height: 2.3,
      slots: { surface: 'library:brick' },
      children: ['item_light'],
    })
    nodes = { ...nodes, item_light: item('light', ceiling!, 2, -2) }
    nodes = { ...nodes, item_chair: item('chair', floor!, 1, 2) }
    nodes = change(nodes, upper, {
      children: [...(nodes[upper] as LevelNode).children, 'item_chair'],
    })
    return settle(nodes)
  }

  test('keeps its floor, its ceiling and all on them as they were', () => {
    const before = start()
    const open = edited(before, 'wall_tall', { start: [-1, 4], end: [-1, 0] })
    expect(all(open, 'zone')[0]).toMatchObject({ name: 'Study', enclosureStatus: 'open' })
    expect(all(open, 'ceiling')).toEqual(all(before, 'ceiling'))
    expect(all(open, 'slab')).toEqual(all(before, 'slab'))
    expect(open.item_light).toEqual(before.item_light!)
    expect(open.item_chair).toEqual(before.item_chair!)
    const closed = edited(open, 'wall_tall', { start: [0, 4], end: [0, 0] })
    expect(closed).toEqual(before)
  })

  test('and stays so through other edits, and does not follow the walls that are left', () => {
    const before = start()
    let open = edited(before, 'wall_tall', { start: [-1, 4], end: [-1, 0] })
    open = edited(open, 'wall_e', { thickness: 0.3 })
    expect(all(open, 'ceiling')).toEqual(all(before, 'ceiling'))
    expect(all(open, 'slab')).toEqual(all(before, 'slab'))
  })

  test('what nobody touched comes and goes with the room', () => {
    const before = house([...upstairs(), tall])
    const open = edited(before, 'wall_tall', { start: [-1, 4], end: [-1, 0] })
    expect(all(open, 'ceiling')).toEqual([])
    expect(all(open, 'slab')).toEqual([])
    const closed = edited(open, 'wall_tall', { start: [0, 4], end: [0, 0] })
    expect(all(closed, 'ceiling')).toHaveLength(1)
    expect(all(closed, 'slab')).toHaveLength(1)
  })

  test('a room that stays for its name alone keeps its floor and its ceiling', () => {
    const plain = house([...upstairs(), tall])
    const before = settle(change(plain, all(plain, 'zone')[0]!.id, { name: 'Study' }))
    const open = edited(before, 'wall_tall', { start: [-1, 4], end: [-1, 0] })
    expect(all(open, 'zone')).toMatchObject([{ name: 'Study', enclosureStatus: 'open' }])
    expect(all(open, 'ceiling')).toEqual(all(before, 'ceiling'))
    expect(all(open, 'slab')).toEqual(all(before, 'slab'))
    expect(edited(open, 'wall_tall', { start: [0, 4], end: [0, 0] })).toEqual(before)
  })

  test('a named strip keeps its floor and ceiling when its last paint goes to the room beside it', () => {
    // The Study, painted from 2.2 m on, stands open; a wall then closes a room at its east side.
    let nodes = house([...upstairs(), tall])
    const paint: Point[] = [
      [2.2, 1],
      [3.5, 1],
      [3.5, 3],
      [2.2, 3],
    ]
    const regions = [{ id: 'paint', polygon: paint, finish: 'oak' }]
    nodes = settle(
      change(nodes, all(nodes, 'zone')[0]!.id, {
        name: 'Study',
        floor: { regions },
        ceiling: { regions },
      }),
    )
    nodes = edited(nodes, 'wall_tall', { start: [-1, 4], end: [-1, 0] })
    nodes = settle(joined({ ...nodes, wall_part: wall('part', [3, 0], [3, 4]) }), nodes)
    for (const at of [3, 0.85]) {
      if (at !== 3) nodes = edited(nodes, 'wall_part', { start: [at, 0], end: [at, 4] })
      expect(settle(nodes, nodes)).toEqual(nodes)
      const open = all(nodes, 'zone').filter(({ enclosureStatus }) => enclosureStatus === 'open')
      expect(open).toMatchObject([{ name: 'Study' }])
      const under = all(nodes, 'slab').filter(({ zoneIds }) => zoneIds?.includes(open[0]!.id))
      const over = all(nodes, 'ceiling').filter(({ zoneId }) => zoneId === open[0]!.id)
      for (const surfaces of [under, over]) {
        expect(surfaces).toHaveLength(1)
        expect(within(surfaces[0]!, [0.4, 2])).toBe(true)
      }
    }
  })

  test('beside a room that stays closed, on the floor they share', () => {
    let nodes = house([
      ...upstairs(),
      tall,
      wall('n2', [4, 0], [9, 0]),
      wall('e2', [9, 0], [9, 4]),
      wall('s2', [9, 4], [4, 4]),
    ])
    const floors = all(nodes, 'slab')
    expect(floors).toHaveLength(1)
    const study = all(nodes, 'zone').find((zone) => zone.boundaryWallIds.includes(tall.id))!
    nodes = change(nodes, study.id, { floor: { finish: 'oak' } })
    nodes = settle({ ...nodes, item_chair: item('chair', floors[0]!, 1, 2) })
    const place = placeOf(nodes, 'item_chair')
    const open = edited(nodes, 'wall_tall', { start: [-1, 4], end: [-1, 0] })
    const under = all(open, 'slab').find((slab) => within(slab, [1, 2]))
    expect(under).toBeDefined()
    expect(placeOf(open, 'item_chair')).toEqual(place)
    expect((open.item_chair as ItemNode).surfaceBinding!.target).toBe(under!.id)
    // Repeated, it is still there.
    expect(settle(open, open)).toEqual(open)
    expect(settle(open)).toEqual(open)
    const closed = edited(open, 'wall_tall', { start: [0, 4], end: [0, 0] })
    // An unmarked ceiling went and came back: only its turn among the storey's own may differ.
    const inTurn = ({ [upper]: storey, ...rest }: Nodes) => ({
      ...rest,
      storey: { ...storey, children: [...(storey as LevelNode).children].sort() },
    })
    expect(inTurn(closed)).toEqual(inTurn(nodes))
  })
})

describe('one answer to which room has which surface, and what is on it', () => {
  const at = (nodes: Nodes, type: 'slab' | 'ceiling' | 'zone', point: Point, level = upper) =>
    (all(nodes, type, level) as (SlabNode | CeilingNode)[]).filter((one) => within(one, point))
  const out = { start: [-1, 4], end: [-1, 0] }
  const home = { start: [0, 4], end: [0, 0] }
  /** The room upstairs with a finished ceiling 2.3 m up, and a lamp 1 m from the west wall. */
  const study = () => {
    let nodes = house([...upstairs(), tall])
    const [ceiling] = all(nodes, 'ceiling')
    nodes = change(nodes, all(nodes, 'zone')[0]!.id, { name: 'Study', floor: { finish: 'oak' } })
    nodes = change(nodes, ceiling!.id, {
      height: 2.3,
      slots: { surface: 'library:brick' },
      children: ['item_lamp'],
    })
    return settle({ ...nodes, item_lamp: item('lamp', ceiling!, 1, -2) })
  }

  test('a narrow room closed off an open one leaves it its name, its ceiling and its lamp', () => {
    const open = edited(study(), 'wall_tall', out)
    const parted = settle(joined({ ...open, wall_part: wall('part', [3, 0], [3, 4]) }), open)
    const closed = edited(parted, 'wall_tall', home)
    for (const nodes of [parted, closed]) {
      const [over] = at(nodes, 'ceiling', [1, 2]) as CeilingNode[]
      expect((nodes.item_lamp as ItemNode).surfaceBinding!.target).toBe(over!.id)
      expect(nodes.item_lamp!.parentId).toBe(over!.id)
      expect(over!.children).toEqual(['item_lamp'])
      // Each piece has the settings of the whole.
      for (const x of [1, 3.5])
        expect(at(nodes, 'ceiling', [x, 2])).toMatchObject([
          { height: 2.3, slots: { surface: 'library:brick' } },
        ])
      expect(at(nodes, 'zone', [1, 2])).toMatchObject([{ name: 'Study' }])
      expect(at(nodes, 'zone', [3.5, 2]).filter(({ name }) => name !== 'Study')).toHaveLength(1)
    }
    expect(all(closed, 'ceiling')).toHaveLength(2)
    expect(all(closed, 'zone').map(({ enclosureStatus }) => enclosureStatus)).toEqual([
      'enclosed',
      'enclosed',
    ])
  })

  for (const [side, x] of [
    ['west', (at: number) => at],
    ['east', (at: number) => 4 - at],
  ] as const)
    test(`the part an open room does not get when it closes keeps what was done to it, ${side}`, () => {
      const turned = side === 'east'
      const move = (at: number) => ({ start: [x(at), 4], end: [x(at), 0] })
      const run = turned ? ([x(0), x(4)] as const) : ([0, 4] as const)
      let nodes = house([
        wall('n', [Math.min(...run), 0], [Math.max(...run), 0]),
        wall('far', [x(4), 0], [x(4), 4]),
        wall('s', [4, 4], [0, 4]),
        { ...tall, start: [x(0), 4], end: [x(0), 0] } as WallNode,
      ])
      // 0.63 m².
      const hole = (
        [
          [0.4, 2.6],
          [1.1, 2.6],
          [1.1, 3.5],
          [0.4, 3.5],
        ] as Point[]
      ).map(([at, z]): Point => [x(at), z])
      const cut = { holes: [hole], holeMetadata: [{ source: 'manual' }] }
      nodes = change(nodes, all(nodes, 'zone')[0]!.id, { name: 'Study', floor: { finish: 'oak' } })
      const [ceiling] = all(nodes, 'ceiling')
      const [floor] = all(nodes, 'slab')
      nodes = change(nodes, ceiling!.id, {
        ...cut,
        height: 2.3,
        slots: { surface: 'library:brick' },
        children: ['item_lamp'],
      })
      nodes = change(nodes, floor!.id, cut)
      nodes = settle({
        ...nodes,
        item_lamp: item('lamp', ceiling!, x(1), -2),
        item_chair: item('chair', floor!, x(0.8), 1),
      })
      const open = edited(nodes, 'wall_tall', move(-1))
      const parted = settle(
        joined({ ...open, wall_part: wall('part', [x(1.5), 0], [x(1.5), 4]) }),
        open,
      )
      expect(settle(parted)).toEqual(parted)
      const closed = edited(parted, 'wall_tall', move(0))
      const { wall_part: _, ...rest } = closed
      const whole = settle(joined(rest as Nodes), closed)
      for (const [step, made] of Object.entries({ open, parted, closed, whole })) {
        const over = at(made, 'ceiling', [x(1), 2]) as CeilingNode[]
        const under = at(made, 'slab', [x(0.8), 1])
        expect({ step, over }).toMatchObject({
          step,
          over: [{ height: 2.3, slots: { surface: 'library:brick' } }],
        })
        expect(over[0]!.children).toEqual(['item_lamp'])
        expect((made.item_lamp as ItemNode).surfaceBinding!.target).toBe(over[0]!.id)
        expect(under).toHaveLength(1)
        expect((made.item_chair as ItemNode).surfaceBinding!.target).toBe(under[0]!.id)
        for (const type of ['slab', 'ceiling'] as const)
          expect({ step, type, open: at(made, type, [x(0.75), 3]) }).toEqual({
            step,
            type,
            open: [],
          })
        expect(settle(made)).toEqual(made)
      }
      expect(all(closed, 'zone').map(({ enclosureStatus }) => enclosureStatus)).toEqual([
        'enclosed',
        'enclosed',
      ])
      expect(all(whole, 'zone')).toMatchObject([{ name: 'Study' }])
      expect(all(whole, 'ceiling')).toHaveLength(1)
    })

  test.each(['floor', 'ceiling'] as const)(
    'an opening drawn by hand in a plain %s keeps it when the room opens, and stays tied to it',
    (drawnOn) => {
      const type = drawnOn === 'floor' ? 'slab' : 'ceiling'
      const other = drawnOn === 'floor' ? 'ceiling' : 'slab'
      const plain = house([...upstairs(), tall])
      const [surface] = all(plain, type)
      const opening = FloorOpeningNode.parse({
        id: 'floor-opening_a',
        parentId: upper,
        drawnOn,
        surfaceId: surface!.id,
        polygon: [
          [0.4, 2.6],
          [1.1, 2.6],
          [1.1, 3.5],
          [0.4, 3.5],
        ],
      })
      const level = plain[upper] as LevelNode
      const start = settle({
        ...plain,
        [upper]: { ...level, children: [...level.children, opening.id] },
        [opening.id]: opening,
      } as Nodes)
      const open = edited(start, 'wall_tall', out)
      expect(all(open, other)).toEqual(all(start, other))
      const parted = settle(joined({ ...open, wall_part: wall('part', [1.5, 0], [1.5, 4]) }), open)
      const closed = edited(parted, 'wall_tall', { start: [0, 4], end: [0, 0] })
      for (const [step, made] of Object.entries({ open, parted, closed })) {
        const { surfaceId } = made[opening.id] as FloorOpeningNode
        expect({ step, over: at(made, type, [0.2, 3]).map(({ id }) => id as string) }).toEqual({
          step,
          over: [surfaceId!],
        })
        expect({ step, cut: at(made, type, [0.75, 3]) }).toEqual({ step, cut: [] })
      }
      // Moved or taken away while the room stands open, it takes its hole along.
      const finished = change(open, all(open, type)[0]!.id, { slots: { surface: 'library:oak' } })
      const polygon = opening.polygon.map(([x, z]): Point => [x + 1.5, z])
      const moved = settle(change(finished, opening.id, { polygon }), finished)
      expect(at(moved, type, [0.75, 3])).toHaveLength(1)
      expect(at(moved, type, [2.25, 3])).toHaveLength(0)
      expect(settle(moved)).toEqual(moved)
      const { [opening.id]: _, ...rest } = finished
      const { children } = open[upper] as LevelNode
      const without = settle(
        {
          ...rest,
          [upper]: { ...level, children: children.filter((id) => id !== opening.id) },
        } as Nodes,
        finished,
      )
      expect(at(without, type, [0.75, 3])).toHaveLength(1)
    },
  )

  test('an object keeps the floor it stands on by its edge when the room opens', () => {
    const plain = house([...upstairs(), tall])
    const [floor] = all(plain, 'slab')
    const edge = Math.max(...floor!.polygon.map(([x]) => x))
    const { surfaceBinding: _, ...chair } = item('chair', floor!, edge + 0.03, 2)
    const before = settle(
      joined({ ...plain, item_chair: { ...chair, supportSlabId: floor!.id } as AnyNode }),
    )
    const open = edited(before, 'wall_tall', out)
    expect(all(open, 'slab')).toEqual(all(before, 'slab'))
    expect(open.item_chair).toEqual(before.item_chair!)
  })

  test('a wall put back a little further in leaves a strip outside where a person did something to it', () => {
    for (const [x, height] of [
      [1, 2.3],
      [0.15, 2.3],
      [0.15, undefined],
      [1, undefined],
    ] as const) {
      let nodes = house([...upstairs(), tall])
      const [ceiling] = all(nodes, 'ceiling')
      nodes = change(nodes, ceiling!.id, { height, children: ['item_lamp'] })
      nodes = settle({ ...nodes, item_lamp: item('lamp', ceiling!, x, -2) })
      const open = edited(nodes, 'wall_tall', out)
      const back = edited(open, 'wall_tall', { start: [0.3, 4], end: [0.3, 0] })
      const strip = height || x < 0.3 ? 1 : 0
      expect(
        all(back, 'zone').filter(({ enclosureStatus }) => enclosureStatus === 'open'),
      ).toHaveLength(strip)
      expect(at(back, 'ceiling', [x, 2])).toMatchObject([{ children: ['item_lamp'] }])
      expect(at(back, 'ceiling', [x, 2])[0]!.height).toBe(height)
      expect(at(back, 'ceiling', [0.1, 2])).toHaveLength(strip)
    }
  })

  test('lamps keep their order on a ceiling whose outline changes, and new ones come after them', () => {
    let nodes = house([...upstairs(), tall])
    const [ceiling] = all(nodes, 'ceiling')
    nodes = change(nodes, ceiling!.id, { children: ['item_b', 'item_a'] })
    const lamps = {
      item_a: item('a', ceiling!, 1, -2),
      item_b: item('b', ceiling!, 3, -2),
    }
    nodes = settle({ ...nodes, ...lamps })
    const wider = edited(nodes, 'wall_tall', { start: [-1, 4], end: [-1, 0] })
    expect(all(wider, 'ceiling')[0]!.children).toEqual(['item_b', 'item_a'])
    expect(all(edited(wider, 'wall_tall', out), 'ceiling')[0]!.children).toEqual([
      'item_b',
      'item_a',
    ])
  })

  test('an object by the edge of a floor is on the part it stands on and on no other', () => {
    const plain = house([...upstairs(), tall])
    const [floor] = all(plain, 'slab')
    const edge = Math.max(...floor!.polygon.map(([x]) => x))
    const { surfaceBinding: _, ...chair } = item('chair', floor!, edge + 0.03, 2)
    const before = settle(
      joined({ ...plain, item_chair: { ...chair, supportSlabId: floor!.id } as AnyNode }),
    )
    const open = edited(before, 'wall_tall', out)
    const parted = settle(joined({ ...open, wall_part: wall('part', [1.5, 0], [1.5, 4]) }), open)
    expect(at(parted, 'slab', [3, 2]).map(({ id }) => id)).toEqual([
      (parted.item_chair as ItemNode).supportSlabId as SlabNode['id'],
    ])
    expect(at(parted, 'slab', [0.7, 2])).toEqual([])
    expect(all(parted, 'zone')).toHaveLength(1)
  })

  test('a lamp whose ceiling does not reach over it hangs from the lowest one that does', () => {
    const nodes = study()
    const [ceiling] = all(nodes, 'ceiling')
    const square: Point[] = [
      [0.5, 0.5],
      [3, 0.5],
      [3, 3],
      [0.5, 3],
    ]
    const over = (id: string, height: number, polygon: Point[]) =>
      CeilingNode.parse({ id: `ceiling_${id}`, parentId: upper, polygon, height })
    const far = square.map(([x, z]): Point => [x + 10, z])
    for (const ids of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      const [high, low] = [over(ids[0]!, 2.9, square), over(ids[1]!, 2.1, square)]
      const more = { ...nodes, [high.id]: high, [low.id]: low, ceiling_far: over('far', 2, far) }
      // Under its own it is left alone, whatever hangs lower.
      expect((settle(joined(more)).item_lamp as ItemNode).parentId).toBe(ceiling!.id)
      const lost = change(more, 'item_lamp', {
        parentId: 'ceiling_far',
        surfaceBinding: { ...(nodes.item_lamp as ItemNode).surfaceBinding, target: 'ceiling_far' },
      })
      expect((settle(joined(lost)).item_lamp as ItemNode).parentId).toBe(low.id)
      expect((settle(joined(lost)).item_lamp as ItemNode).surfaceBinding!.target).toBe(low.id)
    }
  })

  test('a ceiling through two storeys stays under the floor above both', () => {
    const top = 'level_top'
    const start = house([
      wall('n', [0, 0], [4, 0], { parentId: lower }),
      wall('e', [4, 0], [4, 4], { parentId: lower }),
      wall('s', [4, 4], [0, 4], { parentId: lower }),
      wall('w', [0, 4], [0, 0], { parentId: lower }),
    ])
    const [own] = all(start, 'ceiling', lower)
    const roof = SlabNode.parse({
      id: 'slab_roof',
      parentId: top,
      polygon: [
        [-1, -1],
        [5, -1],
        [5, 5],
        [-1, 5],
      ],
      elevation: 0,
      thickness: 0.3,
    })
    const nodes = {
      ...change(start, own!.id, { height: 5.5 }),
      building_a: { ...start.building_a, children: [lower, upper, top] } as AnyNode,
      [top]: LevelNode.parse({
        id: top,
        level: 2,
        height: 3,
        parentId: 'building_a',
        children: [roof.id],
      }),
      [roof.id]: roof,
    }
    const built = (from: Nodes) => resolveCeilingHeight(from[own!.id] as CeilingNode, from)
    expect(built(settle(nodes))).toBe(5.5)
    const lowered = settle(change(nodes, upper, { height: 2.6 }), nodes)
    expect((lowered[own!.id] as CeilingNode).height).toBe(5.5)
    expect(built(lowered)).toBeCloseTo(5.29, 6)
    // Where the floor above has a hole it goes through.
    const holed = change(lowered, roof.id, {
      holes: [square4()],
      holeMetadata: [{ source: 'manual' }],
    })
    expect(built(holed)).toBe(5.5)
  })

  test('a lamp tied to a ceiling it is not under is under the one there', () => {
    const open = edited(study(), 'wall_tall', out)
    const parted = settle(joined({ ...open, wall_part: wall('part', [3, 0], [3, 4]) }), open)
    const closed = edited(parted, 'wall_tall', home)
    const [narrow] = at(closed, 'ceiling', [3.5, 2])
    const [wide] = at(closed, 'ceiling', [1, 2])
    let wrong = change(closed, 'item_lamp', {
      parentId: narrow!.id,
      surfaceBinding: { ...(closed.item_lamp as ItemNode).surfaceBinding, target: narrow!.id },
    })
    wrong = change(change(wrong, narrow!.id, { children: ['item_lamp'] }), wide!.id, {
      children: [],
    })
    const right = settle(change(wrong, 'wall_n', { name: 'North' }), wrong)
    expect(right.item_lamp).toEqual(closed.item_lamp!)
    expect((right[wide!.id] as CeilingNode).children).toEqual(['item_lamp'])
  })

  test('a chair put down on a plain floor keeps the floor and ceiling when its room opens', () => {
    const plain = house([...upstairs(), tall])
    const { surfaceBinding: _, ...chair } = item('chair', all(plain, 'slab')[0]!, 1, 2)
    const before = settle(joined({ ...plain, item_chair: chair as AnyNode }))
    const open = edited(before, 'wall_tall', out)
    expect(all(open, 'slab')).toEqual(all(before, 'slab'))
    expect(all(open, 'ceiling')).toEqual(all(before, 'ceiling'))
  })

  test('a ceiling keeps the height it was given, and is built under the floor above', () => {
    const roof = SlabNode.parse({
      id: 'slab_roof',
      parentId: upper,
      polygon: [
        [4.5, -1],
        [9, -1],
        [9, 5],
        [4.5, 5],
      ],
      elevation: 0,
      thickness: 0.3,
    })
    const box = (x: number) => [
      wall('n', [0, 0], [x, 0], { parentId: lower }),
      wall('e', [x, 0], [x, 4], { parentId: lower }),
      wall('s', [x, 4], [0, 4], { parentId: lower }),
      wall('w', [0, 4], [0, 0], { parentId: lower }),
    ]
    const start = house(box(4), [roof])
    const [own] = all(start, 'ceiling', lower)
    const nodes = settle(change(start, own!.id, { height: 2.9 }))
    const built = (from: Nodes) => resolveCeilingHeight(from[own!.id] as CeilingNode, from)
    const to = (x: number, from: Nodes) =>
      settle(joined({ ...from, ...Object.fromEntries(box(x).map((one) => [one.id, one])) }), from)
    const under = to(7, nodes)
    expect((under[own!.id] as CeilingNode).height).toBe(2.9)
    expect(built(under)).toBeCloseTo(2.69, 6)
    expect(settle(under)).toEqual(under)
    const back = to(4, under)
    expect([(back[own!.id] as CeilingNode).height, built(back)]).toEqual([2.9, 2.9])
  })

  test('a storey is copied with the floor and the ceiling of a room that stands open', () => {
    const start = study()
    const { item_lamp: _lamp, ...without } = start
    const ceiling = all(start, 'ceiling')[0]!.id
    const bare = settle(change(without, ceiling, { children: [] }))
    for (const nodes of [start, bare]) {
      const open = edited(nodes, 'wall_tall', out)
      const { createOps, newLevelId } = buildLevelDuplicateCreateOps({
        nodes: open as Record<AnyNodeId, AnyNode>,
        level: open[upper] as LevelNode,
        levels: [lower, upper].map((id) => open[id] as LevelNode),
        preset: 'everything',
      })
      const copy = Object.fromEntries(createOps.map(({ node }) => [node.id, node]))
      const [zone] = all(copy, 'zone', newLevelId)
      expect(zone).toMatchObject({ name: 'Study', enclosureStatus: 'open' })
      expect(all(copy, 'slab', newLevelId)).toMatchObject([
        { polygon: all(open, 'slab')[0]!.polygon, zoneIds: [zone!.id] },
      ])
      const [over] = all(copy, 'ceiling', newLevelId)
      expect(over).toMatchObject({
        polygon: all(open, 'ceiling')[0]!.polygon,
        zoneId: zone!.id,
        height: 2.3,
      })
      const lamps = Object.values(copy).filter((node) => node.type === 'item') as ItemNode[]
      expect(over!.children).toEqual(lamps.map(({ id }) => id))
      expect(lamps).toHaveLength(nodes === start ? 1 : 0)
      for (const lamp of lamps)
        expect(lamp).toMatchObject({ parentId: over!.id, surfaceBinding: { target: over!.id } })
    }
  })

  test('a storey is copied with all that was done to the floors and ceilings of its rooms', () => {
    const start = study()
    const ring: Point[] = [
      [2, 1],
      [3, 1],
      [3, 2],
      [2, 2],
    ]
    const done = {
      name: 'Cove',
      height: 2.2,
      holes: [ring],
      holeMetadata: [{ source: 'manual' as const }],
    }
    const nodes = settle(change(start, all(start, 'ceiling')[0]!.id, done))
    const { createOps, newLevelId } = buildLevelDuplicateCreateOps({
      nodes: nodes as Record<AnyNodeId, AnyNode>,
      level: nodes[upper] as LevelNode,
      levels: [lower, upper].map((id) => nodes[id] as LevelNode),
      preset: 'everything',
    })
    const copy = Object.fromEntries(createOps.map(({ node }) => [node.id, node]))
    expect(all(copy, 'ceiling', newLevelId)).toMatchObject([done])
  })

  describe('holes', () => {
    const ring: Point[] = [
      [1.6, 1],
      [2.6, 1.2],
      [2.4, 2.4],
      [1.5, 2.2],
    ]
    const cut = (nodes: Nodes, id: string, source: 'manual' | 'stair' | 'elevator') =>
      change(nodes, id, { holes: [ring], holeMetadata: [{ source }] })
    const open = (nodes: Nodes, type: 'slab' | 'ceiling', point: Point) =>
      all(nodes, type).every(
        (one) =>
          !within({ ...one, holes: [] } as SlabNode, point) || !within(one as SlabNode, point),
      )
    for (const source of ['manual', 'stair', 'elevator'] as const)
      test(`one of ${source} stays with its floor and ceiling, there and back and divided`, () => {
        let start = study()
        for (const type of ['slab', 'ceiling'] as const)
          start = cut(start, all(start, type)[0]!.id, source)
        start = settle(start)
        const holesOf = (nodes: Nodes) =>
          (['slab', 'ceiling'] as const).flatMap((type) =>
            all(nodes, type).flatMap(({ holes }) => (holes ?? []).map((hole) => [type, hole])),
          )
        const both = [
          ['slab', ring],
          ['ceiling', ring],
        ]
        expect(holesOf(start)).toEqual(both)
        const away = edited(start, 'wall_tall', out)
        expect(holesOf(away)).toEqual(both)
        expect(holesOf(edited(away, 'wall_tall', home))).toEqual(both)
        // A divider beside it, and one through it, that goes again.
        for (const x of [3, 2]) {
          const parted = settle(
            joined({ ...away, wall_part: wall('part', [x, 0], [x, 4]) } as Nodes),
            away,
          )
          const { wall_part: _, ...rest } = edited(parted, 'wall_tall', home)
          for (const nodes of [parted, settle(joined(rest as Nodes), parted)])
            for (const type of ['slab', 'ceiling'] as const)
              for (const point of [
                [1.7, 1.6],
                [2.35, 1.6],
              ] as Point[])
                expect({ x, type, point, open: open(nodes, type, point) }).toEqual({
                  x,
                  type,
                  point,
                  open: true,
                })
        }
      })

    test('one made by hand in a shared floor keeps only the part it is in', () => {
      let nodes = house([
        ...upstairs(),
        tall,
        wall('n2', [4, 0], [9, 0]),
        wall('e2', [9, 0], [9, 4]),
        wall('s2', [9, 4], [4, 4]),
      ])
      nodes = settle(
        change(nodes, all(nodes, 'slab')[0]!.id, {
          holes: [ring.map(([x, z]) => [x + 4, z])],
          holeMetadata: [{ source: 'manual' }],
        }),
      )
      const away = edited(nodes, 'wall_tall', out)
      expect(all(away, 'slab')).toHaveLength(1)
      expect(settle(away)).toEqual(away)
    })
  })

  test('a chair by the seam keeps its floor when its room opens beside one that stays', () => {
    const start = house([
      ...upstairs(),
      tall,
      wall('n2', [4, 0], [9, 0]),
      wall('e2', [9, 0], [9, 4]),
      wall('s2', [9, 4], [4, 4]),
    ])
    const [floor] = all(start, 'slab')
    for (const named of [false, true]) {
      const chair = {
        ...item('chair', floor!, 3.9, 2),
        position: [3.9, 0, 2],
        parentId: upper,
        ...(named && { supportSlabId: floor!.id }),
      }
      delete (chair as Partial<ItemNode>).surfaceBinding
      const nodes = settle({ ...start, [chair.id]: chair as ItemNode })
      let open = edited(nodes, 'wall_tall', out)
      for (let pass = 0; pass < 3; pass += 1) {
        expect(all(open, 'slab').some((slab) => within(slab, [3.9, 2]))).toBe(true)
        open = settle(open)
      }
    }
  })

  test('a lamp hung beside the outline of its ceiling still hangs from it', () => {
    let nodes = house([...upstairs(), tall])
    const [ceiling] = all(nodes, 'ceiling')
    const lamp = { ...item('lamp', ceiling!, 1, -2), position: [-0.5, 0, 2], parentId: ceiling!.id }
    delete (lamp as Partial<ItemNode>).surfaceBinding
    nodes = change(nodes, ceiling!.id, { children: [lamp.id] })
    nodes = settle({ ...nodes, [lamp.id]: lamp as ItemNode })
    const open = edited(nodes, 'wall_tall', { start: [-1, 4], end: [-1, 0] })
    expect(all(open, 'zone')[0]!.enclosureStatus).toBe('open')
    expect(all(open, 'ceiling')).toHaveLength(1)
    expect(open[lamp.id]!.parentId).toBe(all(open, 'ceiling')[0]!.id)
  })

  test('a ceiling nobody has goes to the room it lies over most of', () => {
    const walls = [
      wall('n', [0, 0], [10, 0]),
      wall('e', [10, 0], [10, 4]),
      wall('s', [10, 4], [0, 4]),
      wall('w', [0, 4], [0, 0]),
      wall('mid', [5, 0], [5, 4]),
    ]
    for (const [from, to, inside] of [
      [0, 8.5, 2],
      [1.5, 10, 8],
    ] as const) {
      const nodes = house(walls)
      for (const { id } of all(nodes, 'ceiling')) delete nodes[id]
      const loose = CeilingNode.parse({
        id: 'ceiling_loose',
        parentId: upper,
        boundary: 'auto',
        autoFromWalls: true,
        polygon: [
          [from, 0],
          [to, 0],
          [to, 4],
          [from, 4],
        ],
      })
      const after = settle({ ...nodes, [loose.id]: loose })
      expect(all(after, 'ceiling')).toHaveLength(2)
      expect(within(after[loose.id] as CeilingNode, [inside, 2])).toBe(true)
    }
  })

  test('of two paints on one place the later one shows, whatever rooms came and went', () => {
    const square: Point[] = [
      [5.8, 1],
      [6.2, 1],
      [6.2, 3],
      [5.8, 3],
    ]
    const walls = (x: number) => [
      wall('n', [0, 0], [10, 0]),
      wall('e', [10, 0], [10, 4]),
      wall('s', [10, 4], [0, 4]),
      wall('w', [0, 4], [0, 0]),
      wall('mid', [x, 0], [x, 4]),
    ]
    const painted = (nodes: Nodes, at: Point, finish: string) => {
      const room = all(nodes, 'zone').find((one) => containsPoint([zoneOf(one)], at))!
      const regions = [...(room.floor?.regions ?? []), { id: finish, polygon: square, finish }]
      const next = { ...nodes }
      for (const { id, data } of paintRegions(nodes, room.id, 'floor', regions))
        next[id] = { ...next[id], ...data } as AnyNode
      return next
    }
    const zoneOf = ({ polygon, holes }: ZoneNode) => ({ outer: polygon, holes })
    // Hidden under the floor of the smaller room, then of the larger.
    for (const [from, to] of [
      [5.5, 9],
      [6.5, 5.5],
    ] as const) {
      const start = house(walls(from))
      const [a, b] = all(start, 'zone').map(({ id }) => id)
      const swapped = JSON.parse(
        JSON.stringify(start).replace(new RegExp(`${a}|${b}`, 'g'), (id) => (id === a ? b! : a!)),
      ) as Nodes
      for (const nodes of [start, swapped]) {
        const red = painted(nodes, [6, 2], 'red')
        const moved = settle(joined(change(red, 'wall_mid', { start: [to, 0], end: [to, 4] })), red)
        const blue = painted(moved, [6, 2], 'blue')
        const { wall_mid: _, ...rest } = blue
        const one = settle(joined(rest), blue)
        expect(all(one, 'zone')).toHaveLength(1)
        expect(all(one, 'zone')[0]!.floor!.regions!.map(({ finish }) => finish)).toEqual(['blue'])
      }
    }
  })

  test("what is as it was made is nobody's, and a name a person gave is theirs", () => {
    // The room stays with both or goes with both.
    const kept = (floor: object, ceiling: object, zone: object = { name: 'Room 1' }) => {
      let nodes = house([...upstairs(), tall])
      const [room] = all(nodes, 'zone')
      nodes = change(nodes, room!.id, { floor, name: 'Hall' })
      const { [all(nodes, 'ceiling')[0]!.id]: _, ...bare } = nodes
      nodes = change(settle(bare), room!.id, zone)
      nodes = settle(change(nodes, all(nodes, 'ceiling')[0]!.id, ceiling))
      const open = edited(nodes, 'wall_tall', out)
      return { floor: all(open, 'slab').length, ceiling: all(open, 'ceiling').length }
    }
    expect(kept({ drop: 0 }, {})).toEqual({ floor: 0, ceiling: 0 })
    expect(kept({ thickness: 0.05, elevation: 0.05 }, {})).toEqual({ floor: 0, ceiling: 0 })
    expect(kept({}, {}, { name: 'Bedroom' })).toEqual({ floor: 1, ceiling: 1 })
    expect(kept({}, { name: 'Vaulted Ceiling' })).toEqual({ floor: 1, ceiling: 1 })
    expect(kept({}, { name: 'Ceiling 2' })).toEqual({ floor: 1, ceiling: 1 })
    expect(kept({}, { name: 'Low' })).toEqual({ floor: 1, ceiling: 1 })
  })
})

describe('the pieces of one ceiling', () => {
  const start = () => {
    const opening = FloorOpeningNode.parse({
      id: 'floor-opening_a',
      parentId: upper,
      drawnOn: 'ceiling',
      polygon: [
        [4.5, -1],
        [5.5, -1],
        [5.5, 5],
        [4.5, 5],
      ],
    })
    let nodes = house(
      [
        wall('n', [0, 0], [10, 0]),
        wall('e', [10, 0], [10, 4]),
        wall('s', [10, 4], [0, 4]),
        wall('w', [0, 4], [0, 0]),
      ],
      [opening],
    )
    expect(all(nodes, 'ceiling')).toHaveLength(2)
    const at = (x: number) => all(nodes, 'ceiling').find((one) => within(one, [x, 2]))!.id
    const [left, right] = [at(2), at(8)]
    nodes = change(nodes, left, { height: 1.9, slots: { surface: 'library:brick' }, name: 'Low' })
    nodes = change(nodes, right, { height: 2.3, slots: { surface: 'library:plaster' } })
    return { nodes: settle(nodes), left, right }
  }

  test('each keep their own height, finish and name', () => {
    const { nodes, left, right } = start()
    const own = (from: Nodes, id: string) => {
      const { height, slots, name } = from[id] as CeilingNode
      return { height, slots, name }
    }
    for (const data of [{ thickness: 0.15 }, { start: [0, -0.5], end: [10, -0.5] }]) {
      const next = edited(nodes, 'wall_n', data)
      expect(own(next, left)).toEqual(own(nodes, left))
      expect(own(next, right)).toEqual(own(nodes, right))
    }
  })

  test('joined again they are the larger one', () => {
    const { nodes, left } = start()
    const wider = settle(
      change(nodes, 'floor-opening_a', {
        polygon: [
          [3.5, -1],
          [4.5, -1],
          [4.5, 5],
          [3.5, 5],
        ],
      }),
      nodes,
    )
    const { 'floor-opening_a': _, ...rest } = wider
    const whole = settle(joined(rest as Nodes), wider)
    const [one, ...others] = all(whole, 'ceiling')
    expect(others).toEqual([])
    expect(one!.id).not.toBe(left)
    expect(one).toMatchObject({ height: 2.3, slots: { surface: 'library:plaster' } })
  })
})

test('the pieces of one floor each keep their own height, finish and name', () => {
  let nodes = house([
    wall('n', [0, 0], [10, 0], { parentId: lower }),
    wall('e', [10, 0], [10, 4], { parentId: lower }),
    wall('s', [10, 4], [0, 4], { parentId: lower }),
    wall('w', [0, 4], [0, 0], { parentId: lower }),
  ])
  // Two that each have a height of their own to go by.
  const [whole] = all(nodes, 'slab', lower)
  const [left, right] = [whole!.id, 'slab_right']
  const half = (x0: number, x1: number, referenceFloorElevation: number) => ({
    ...whole!,
    polygon: [
      [x0, -0.05],
      [x1, -0.05],
      [x1, 4.05],
      [x0, 4.05],
    ],
    referenceFloorElevation,
  })
  nodes = change({ ...nodes, [right]: whole! }, right, { ...half(4, 10.05, 0.2), id: right })
  nodes = settle(joined(change(nodes, left, half(-0.05, 4, 0.05))))
  nodes = change(nodes, left, { slots: { surface: 'library:oak' }, name: 'Hall' })
  nodes = change(nodes, right, { slots: { surface: 'library:tile' }, floorHeight: 0.3 })
  nodes = settle(nodes)
  const own = (from: Nodes, id: string) => {
    const { slots, name, floorHeight, thickness, elevation } = from[id] as SlabNode
    return { slots, name, floorHeight, thickness, elevation }
  }
  expect(own(nodes, left)).toMatchObject({ slots: { surface: 'library:oak' }, name: 'Hall' })
  expect(own(nodes, right)).toMatchObject({
    slots: { surface: 'library:tile' },
    name: 'Floor plate',
    elevation: 0.3,
  })
  const next = edited(nodes, 'wall_n', { thickness: 0.15 })
  expect(own(next, left)).toEqual(own(nodes, left))
  expect(own(next, right)).toEqual(own(nodes, right))
})

describe('what an edit of the walls says it takes away', () => {
  const lostBy = (nodes: Nodes, level: string, id: string, data: object) =>
    wallEdit(
      readWallLevel(nodes, level),
      { create: [], update: [{ id: id as AnyNodeId, data }], delete: [] },
      {},
    ).lost

  test('a room of another storey left open, not one of its own', () => {
    let nodes = house([...upstairs(), tall])
    const [zone] = all(nodes, 'zone')
    nodes = settle(change(nodes, zone!.id, { name: 'Study' }))
    const out = { start: [-1, 4], end: [-1, 0] }
    expect(lostBy(nodes, lower, 'wall_tall', out)).toMatchObject([
      { kind: 'opens', room: { name: 'Study' }, into: null, level: { id: upper } },
    ])
    // Already open, nothing more is lost.
    const open = edited(nodes, 'wall_tall', out)
    expect(lostBy(open, lower, 'wall_tall', { start: [-2, 4], end: [-2, 0] })).toEqual([])
    expect(lostBy(nodes, upper, 'wall_e', { start: [5, 0], end: [5, 4] })).toEqual([])
  })

  test('the settings of a piece that joins a larger one with others', () => {
    // A waist as narrow as its walls are thick parts the ceiling; with thinner ones it is whole.
    const parted = (one: object, other: object) => {
      const thick = { thickness: 0.5 }
      let nodes = house([
        wall('n1', [0, 0], [6, 1.8], thick),
        wall('n2', [6, 1.8], [10, 0], thick),
        wall('e', [10, 0], [10, 4]),
        wall('s2', [10, 4], [6, 2.2], thick),
        wall('s1', [6, 2.2], [0, 4], thick),
        wall('w', [0, 4], [0, 0]),
      ])
      expect(all(nodes, 'ceiling')).toHaveLength(2)
      const at = (x: number) => all(nodes, 'ceiling').find((node) => within(node, [x, 2]))!.id
      const [large, small] = [at(2), at(9)]
      nodes = change(change(nodes, large, one), small, other)
      return settle(nodes)
    }
    const thinner = (nodes: Nodes) =>
      wallEdit(
        readWallLevel(nodes, upper),
        {
          create: [],
          update: ['n1', 'n2', 's1', 's2'].map((id) => ({
            id: `wall_${id}` as AnyNodeId,
            data: { thickness: 0.1 },
          })),
          delete: [],
        },
        {},
      ).lost
    const brick = { slots: { surface: 'library:brick' } }
    expect(thinner(parted({}, brick))).toMatchObject([
      { kind: 'settings', surface: { type: 'ceiling', ...brick } },
    ])
    expect(thinner(parted(brick, brick))).toEqual([])
    expect(thinner(parted(brick, {}))).toEqual([])
  })
})

test('two rooms on floors of their own: what stands on one goes with the floor under it', () => {
  let nodes = house([
    wall('n', [0, 0], [10, 0]),
    wall('e', [10, 0], [10, 4]),
    wall('s', [10, 4], [0, 4]),
    wall('w', [0, 4], [0, 0]),
    wall('m', [6, 0], [6, 4]),
  ])
  const [floor] = all(nodes, 'slab')
  nodes = {
    ...nodes,
    item_left: item('left', floor!, 2, 2),
    item_right: item('right', floor!, 8, 2),
  }
  nodes = settle(joined(nodes))
  const right = all(nodes, 'zone').find((zone: ZoneNode) =>
    containsPoint([{ outer: zone.polygon, holes: [] }], [8, 2]),
  )!
  const next = settle(
    change(nodes, right.id, { floor: { ...right.floor, footprint: 'own', elevation: 0.55 } }),
    nodes,
  )
  for (const [id, x, height] of [
    ['item_left', 2, 0.05],
    ['item_right', 8, 0.55],
  ] as const) {
    const under = all(next, 'slab').filter((slab) => within(slab, [x, 2]))
    expect(under).toHaveLength(1)
    expect((next[id] as ItemNode).surfaceBinding!.target).toBe(under[0]!.id)
    expect(placeOf(next, id)[0]).toBeCloseTo(x, 6)
    expect(placeOf(next, id)[1]).toBeCloseTo(height, 6)
  }
})

test('a storey made lower than its ceiling: one pass is final, and the ceiling stays whole', () => {
  const nodes = house([
    wall('n', [0, 0], [10, 0]),
    wall('e', [10, 0], [10, 4]),
    wall('s', [10, 4], [0, 4]),
    wall('w', [0, 4], [0, 0]),
  ])
  const [ceiling] = all(nodes, 'ceiling')
  const high = settle(change(nodes, ceiling!.id, { height: 2.8 }))
  const low = settle(change(high, upper, { height: 2.4 }), high)
  expect(settle(low)).toEqual(low)
  expect((low[ceiling!.id] as CeilingNode).height).toBe(2.8)
  expect(resolveCeilingHeight(low[ceiling!.id] as CeilingNode, low)).toBeCloseTo(2.39, 6)
  const other = { ...low, wall_far: wall('far', [20, 0], [24, 0]) }
  expect(settle(joined(other), low)[ceiling!.id]).toEqual(low[ceiling!.id]!)
})

test('what is painted on part of a floor or ceiling is there again when the walls go back', () => {
  const nodes = house([
    wall('n', [0, 0], [10, 0]),
    wall('e', [10, 0], [10, 4]),
    wall('s', [10, 4], [0, 4]),
    wall('w', [0, 4], [0, 0]),
  ])
  const [room] = all(nodes, 'zone')
  const painted = (id: string, x: number) => ({
    id,
    polygon: [
      [x, 1],
      [x + 2, 1],
      [x + 2, 3],
      [x, 3],
    ] as Point[],
    finish: 'library:tile',
  })
  const parts = {
    floor: { regions: [painted('near', 1), painted('far', 7.5)] },
    ceiling: { regions: [painted('over', 6.5)] },
  }
  const start = settle(change(nodes, room!.id, parts))
  const to = (x: number, from: Nodes) => {
    const moved = [wall('n', [0, 0], [x, 0]), wall('e', [x, 0], [x, 4]), wall('s', [x, 4], [0, 4])]
    return settle(
      joined({ ...from, ...Object.fromEntries(moved.map((one) => [one.id, one])) }),
      from,
    )
  }
  const back = to(10, to(7, start))
  expect(back[room!.id]).toMatchObject(parts)
  // So also where it was divided in the meantime: what then lay outside both parts is not lost.
  const parted = to(7, { ...start, wall_mid: wall('mid', [4, 0], [4, 4]) } as Nodes)
  expect(all(parted, 'zone')).toHaveLength(2)
  const { wall_mid: _, ...without } = parted
  const [whole, ...none] = all(to(10, without as Nodes), 'zone')
  expect(none).toEqual([])
  const covers = (regions: readonly { polygon: Point[] }[] | undefined, x: number) =>
    regions?.some(({ polygon }) => within({ polygon, holes: [] } as unknown as SlabNode, [x, 2]))
  for (const x of [1.5, 2.5, 7.7, 9.3])
    expect({ x, painted: covers(whole!.floor?.regions, x) }).toEqual({ x, painted: true })
  for (const x of [6.7, 8.3])
    expect({ x, painted: covers(whole!.ceiling?.regions, x) }).toEqual({ x, painted: true })
  // A room divided there shares it out, each part a record of its own.
  const divided = settle(joined({ ...start, wall_mid: wall('mid', [8.5, 0], [8.5, 4]) }), start)
  const widths = all(divided, 'zone')
    .flatMap(({ floor }) => floor?.regions ?? [])
    .map(({ id, polygon }) => {
      const xs = polygon.map(([x]) => x)
      return [id, Math.max(...xs) - Math.min(...xs)]
    })
  expect(widths.sort()).toEqual([
    ['far', 1],
    ['far_2', 1],
    ['near', 2],
  ])
})

test('a ceiling keeps the height it was given above its storey, and is built within the top one', () => {
  let nodes = house([
    wall('n', [0, 0], [10, 0]),
    wall('e', [10, 0], [10, 4]),
    wall('s', [10, 4], [0, 4]),
    wall('w', [0, 4], [0, 0]),
  ])
  const [own] = all(nodes, 'ceiling')
  const drawn = CeilingNode.parse({
    id: 'ceiling_drawn',
    parentId: upper,
    polygon: [
      [20, 0],
      [24, 0],
      [24, 4],
      [20, 4],
    ],
    height: 3.9,
  })
  nodes = change({ ...nodes, [drawn.id]: drawn }, own!.id, { height: 3.8 })
  const heights = (from: Nodes) => [own!.id, drawn.id].map((id) => (from[id] as CeilingNode).height)
  const out = [
    wall('n', [0, -1], [10, -1]),
    wall('e', [10, -1], [10, 4]),
    wall('w', [0, 4], [0, -1]),
  ]
  const moved = settle(
    joined({ ...nodes, ...Object.fromEntries(out.map((one) => [one.id, one])) }),
    nodes,
  )
  expect(moved[own!.id]).not.toEqual(nodes[own!.id])
  expect(heights(moved)).toEqual([3.8, 3.9])
  const built = (from: Nodes) =>
    [own!.id, drawn.id].map((id) => resolveCeilingHeight(from[id] as CeilingNode, from).toFixed(6))
  expect(built(moved)).toEqual(['2.990000', '2.990000'])
  // A storey made lower takes them down, and they are up again when it is made higher.
  const low = settle(change(moved, upper, { height: 2.4 }), moved)
  expect(heights(low)).toEqual([3.8, 3.9])
  expect(built(low)).toEqual(['2.390000', '2.390000'])
  // Under a storey that has no floor over it, one stands as high as it was given.
  const above = LevelNode.parse({ id: 'level_top', level: 2, height: 3, parentId: 'building_a' })
  const under = change({ ...low, level_top: above }, 'building_a', {
    children: [lower, upper, 'level_top'],
  })
  expect(built(under)).toEqual(['3.800000', '3.900000'])
})

describe('the drawing decides, never an id', () => {
  /** The same drawing with other ids, in another order. */
  function renamed(nodes: Nodes, shift: number): Nodes {
    const walls = Object.keys(nodes)
      .filter((id) => nodes[id]!.type === 'wall')
      .sort()
    const names = new Map(walls.map((id, i) => [id, walls[(i * 7 + shift) % walls.length]!]))
    if (new Set(names.values()).size < walls.length)
      for (const [i, id] of walls.entries()) names.set(id, walls[(i + shift) % walls.length]!)
    const text = JSON.stringify(Object.values(nodes).reverse()).replace(
      /wall_[a-z0-9]+/g,
      (id) => names.get(id) ?? id,
    )
    return Object.fromEntries((JSON.parse(text) as AnyNode[]).map((node) => [node.id, node]))
  }
  /** To a hundredth of a millimetre, from whatever corner the ring begins at. */
  const cornersOf = (ring: readonly Point[]) =>
    ring
      .map((point) => point.map((v) => (Math.round(v * 1e5) / 1e5 + 0).toFixed(5)).join())
      .sort()
      .join(' ')
  const shapes = (nodes: Nodes) =>
    (['zone', 'slab', 'ceiling'] as const).map((type) =>
      Object.values(nodes)
        .flatMap((node) =>
          node.type === type
            ? [[node.polygon, ...(node.holes ?? [])].map(cornersOf).join(' without ')]
            : [],
        )
        .sort(),
    )

  test('exchanging the names of two walls gives the same rooms', () => {
    const { nodes } = randomPlan(757)
    const ids = Object.keys(nodes)
      .filter((id) => nodes[id]!.type === 'wall')
      .sort()
    const [a, b] = [ids[0]!, ids[6]!]
    const swapped = Object.fromEntries(
      Object.values(
        JSON.parse(
          JSON.stringify(nodes).replaceAll(a, 'wall_x').replaceAll(b, a).replaceAll('wall_x', b),
        ) as Nodes,
      ).map((node) => [node.id, node]),
    )
    expect(shapes(settle(nodes))).toEqual(shapes(settle(swapped)))
    expect(shapes(settle(nodes)).map((one) => one.length)).toEqual([2, 2, 2])
  })

  test('random plans under other names and in another order, drawn and then edited', () => {
    // In 715 the order of the walls decided a floor's outline; 905 is one the clipper gives up on.
    for (const seed of [715, 905, ...seeds]) {
      const { nodes, random } = randomPlan(seed)
      const own = settle(nodes)
      // Never fewer rooms than the walls close off: an empty storey also stays as it is.
      for (const level of new Set(Object.values(own).map(({ parentId }) => parentId))) {
        const lines = Object.values(own).filter(
          (node): node is WallNode | SeparatorNode =>
            (node.type === 'wall' || node.type === 'separator') && node.parentId === level,
        )
        const closed = Object.values(own).filter(
          (node) =>
            node.type === 'zone' && node.parentId === level && node.enclosureStatus === 'enclosed',
        )
        expect({ seed, rooms: closed.length }).toEqual({
          seed,
          rooms: floorRoomFaces(lines).length,
        })
      }
      const after = randomEdit(own, random)
      const settled = settle(after, own)
      for (const shift of [1, 3]) {
        const other = renamed(own, shift)
        expect({ seed, shift, shapes: shapes(settle(renamed(nodes, shift))) }).toEqual({
          seed,
          shift,
          shapes: shapes(own),
        })
        expect({ seed, shift, edited: shapes(settle(renamed(after, shift), other)) }).toEqual({
          seed,
          shift,
          edited: shapes(settled),
        })
      }
    }
  }, 240_000)
})

test('random edits of plans a person finished leave what they did, and one pass is final', () => {
  for (const seed of seeds) {
    const { nodes, random } = randomPlan(seed)
    let settled = settle(nodes)
    for (let step = 0; step < 4; step += 1) {
      // Each floor and ceiling marked as its own.
      settled = settle(
        Object.fromEntries(
          Object.values(settled).map((node) => [
            node.id,
            (node.type === 'slab' && node.plateRole === 'base') || node.type === 'ceiling'
              ? { ...node, slots: { surface: `library:${node.id}` } }
              : node,
          ]),
        ),
      )
      const edited = randomEdit(settled, random)
      const next = settle(edited, settled)
      expect({ seed, step, again: settle(next) }).toEqual({ seed, step, again: next })
      expect({ seed, step, again: settle(next, next) }).toEqual({ seed, step, again: next })
      for (const node of Object.values(settled)) {
        if (!(node.type === 'slab' && node.plateRole === 'base') && node.type !== 'ceiling')
          continue
        // The slivers the joints of the walls cut off are nobody's.
        if (area([{ outer: node.polygon, holes: node.holes }]) < 0.5) continue
        const zones = node.type === 'slab' ? (node.zoneIds ?? []) : [node.zoneId!]
        const now = Object.values(next).filter((one) => one.type === node.type) as (typeof node)[]
        if (now.some(({ slots }) => slots?.surface === node.slots?.surface)) continue
        // Gone only where a larger one took its place, or a person turned it off.
        const middle = polygonInteriorPoint(node)
        const there = now.some((one) => within(one, middle))
        const off = zones.every((id) => {
          const room = next[id] as ZoneNode | undefined
          return room?.[node.type === 'slab' ? 'hasFloor' : 'hasCeiling'] === false
        })
        const gone = zones.every((id) => !next[id])
        expect({ seed, step, id: node.id, kept: there || off || gone }).toEqual({
          seed,
          step,
          id: node.id,
          kept: true,
        })
      }
      settled = next
    }
  }
}, 240_000)
