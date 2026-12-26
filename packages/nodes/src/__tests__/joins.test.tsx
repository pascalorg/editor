import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  linkedPortLinks,
  linkPorts,
  matchingPortLinks,
  nodeRegistry,
  SlabNode,
  setPortLink,
  useScene,
  withPortPlacementLinks,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { collectScenePorts } from '@pascal-app/editor/distribution'
import { carried, type Held, level } from './carried'
import { installMountedScene } from './harness'
import { planHandleDrag } from './plan-handle-drag'

installMountedScene()

type Point = [number, number, number]
type Nodes = Record<string, AnyNode>
const make = (kind: string, id: string, data: object) =>
  nodeRegistry.get(kind)!.schema.parse({
    ...nodeRegistry.get(kind)!.defaults(),
    id: `${kind}_${id}`,
    parentId: level.id,
    ...data,
  }) as AnyNode

const HIGH: Point = [3, 2.4, -1]
const duct = (id: string, y: number, data = {}) =>
  make('duct-segment', id, {
    path: [
      [3, y, -4],
      [3, y, HIGH[2]],
    ],
    system: 'supply',
    ...data,
  })
const register = () =>
  make('duct-terminal', 'r', { position: [-3, 0, 0], terminalType: 'diffuser' }) as Held

/** The scene a road ends on, joined there or not. */
type Road = (others: AnyNode[], over?: AnyNode) => Promise<{ nodes: Nodes; id: string }>
const DOWN: Point = [HIGH[0], 0, HIGH[2]]
const put =
  (snapping: 'off' | 'lines', how: { copy?: boolean; fresh?: boolean }): Road =>
  async (others, over) => {
    const held = register()
    const at = over ? ([DOWN[0], 3.05, DOWN[2]] as Point) : DOWN
    const nodes = await carried(held, '3d', [{ over, at }], { ...how, others, snapping })
    const made = Object.values(nodes).find(({ type, id }) => type === held.type && id !== held.id)
    return { nodes, id: made?.id ?? held.id }
  }
const pointed: Record<string, Road> = {}
for (const mode of ['off', 'lines'] as const) {
  pointed[`a new register, snapping ${mode}`] = put(mode, { fresh: true })
  pointed[`a moved register, snapping ${mode}`] = put(mode, {})
}

const scene = async (others: AnyNode[], own: AnyNode) => {
  await carried(register(), '3d', [{ at: [-3, 0, 0] }], { others: [...others, own] })
  return useScene.getState().nodes as Nodes
}
const levelled: Record<string, Road> = {
  'the end of a duct that is dragged there': async (others) => {
    const own = duct('own', HIGH[1], {
      path: [
        [6, 2.4, 2],
        [4, 2.4, 2],
      ],
    })
    await scene(others, own)
    useEditor.getState().setSnappingMode('item', 'lines')
    const drag = planHandleDrag(own.id, 'path.1', [4, 2])
    drag.move([HIGH[0] + 0.02, HIGH[2] + 0.02])
    drag.release()
    return { nodes: useScene.getState().nodes as Nodes, id: own.id }
  },
  'an edit of what stands there': async (others) => {
    const own = duct('own', HIGH[1], { path: [[6, 2.4, -1], HIGH] })
    const nodes = { ...(await scene(others, own)) }
    const update = [{ id: own.id as AnyNodeId, data: { name: 'Touched' } as Partial<AnyNode> }]
    for (const { id, data } of withPortPlacementLinks(nodes, { update }).update)
      nodes[id] = { ...nodes[id], ...data } as AnyNode
    return { nodes, id: own.id }
  },
}

const joined = ({ nodes, id }: { nodes: Nodes; id: string }) =>
  matchingPortLinks(nodes[id]!, (key) => nodes[key]).map(({ target }) => target)

const together = (one: AnyNode, port: string, other: AnyNode, otherPort: string) => {
  const nodes: Nodes = { [one.id]: one, [other.id]: other }
  for (const { id, data } of setPortLink(
    (id) => nodes[id],
    one.id,
    port,
    other.id,
    otherPort,
    'linked',
  ))
    nodes[id] = { ...nodes[id], ...data } as AnyNode
  return [nodes[one.id]!, nodes[other.id]!] as const
}
const taken = () => [
  ...together(duct('high', 2.4), 'end', duct('on', 2.4, { path: [HIGH, [3, 2.4, 3]] }), 'start'),
]

const everywhere: [string, () => AnyNode[], string[]][] = [
  ['an open end', () => [duct('high', 2.4)], ['duct-segment_high']],
  ['a hidden end', () => [duct('high', 2.4, { visible: false })], []],
  ['another system', () => [duct('high', 2.4, { system: 'return' })], []],
  ['an end that has its joint', taken, []],
]
const underPointer: typeof everywhere = [
  ['the upper of two', () => [duct('low', 1), duct('high', 2.4)], ['duct-segment_high']],
  [
    'the lower when the upper is hidden',
    () => [duct('low', 1), duct('high', 2.4, { visible: false })],
    ['duct-segment_low'],
  ],
]

describe('may A join B here?', () => {
  afterEach(() => useEditor.getState().setMovingNode(null))
  for (const [road, go] of Object.entries({ ...pointed, ...levelled }))
    test.each(everywhere)(`${road}: %s`, async (_, others, expected) => {
      expect(joined(await go(others()))).toEqual(expected)
    })
  for (const [road, go] of Object.entries(pointed)) {
    test.each(underPointer)(`${road}: %s`, async (_, others, expected) => {
      expect(joined(await go(others()))).toEqual(expected)
    })
    test(`${road}: nothing behind what is pointed at`, async () => {
      const [x, , z] = HIGH
      const roof = SlabNode.parse({
        id: 'slab_over',
        parentId: level.id,
        elevation: 3.05,
        polygon: [
          [x - 1, z - 1],
          [x + 1, z - 1],
          [x + 1, z + 1],
          [x - 1, z + 1],
        ],
      })
      expect(joined(await go([duct('high', 2.4), roof], roof))).toEqual([])
    })
  }

  test('a run that is drawn is offered what is open and shown, on its own floor', () => {
    const offered = (others: AnyNode[]) => {
      const nodes = Object.fromEntries([level, ...others].map((node) => [node.id, node]))
      return collectScenePorts({ systems: ['supply'], levelId: level.id }, nodes)
        .filter(({ position }) => position.every((v, i) => v === HIGH[i]))
        .map(({ nodeId }) => nodeId as string)
    }
    for (const [, others, expected] of everywhere) expect(offered(others())).toEqual(expected)
    const hiddenFloor = { ...level, visible: false }
    expect(offered([duct('high', 2.4), hiddenFloor])).toEqual([])
  })

  test.each([false, true])(
    'a joined end dragged onto a third keeps its joint; Alt frees it (%p)',
    async (alt) => {
      const own = duct('own', 2.4, {
        path: [
          [6, 2.4, 2],
          [4, 2.4, 2],
        ],
      })
      const next = duct('next', 2.4, {
        path: [
          [4, 2.4, 2],
          [0, 2.4, 2],
        ],
      })
      const [first, second] = together(own, 'end', next, 'start')
      await scene([second, duct('high', 2.4)], first)
      useEditor.getState().setSnappingMode('item', 'lines')
      const drag = planHandleDrag(own.id, 'path.1', [4, 2])
      drag.move([HIGH[0], HIGH[2]], alt)
      drag.release()
      const nodes = useScene.getState().nodes as Nodes
      const ends = [nodes[own.id], nodes[next.id]].map((node) => (node as { path: Point[] }).path)
      expect(ends[0]![1]).toEqual(HIGH)
      expect(joined({ nodes, id: 'duct-segment_high' })).toEqual([])
      expect(
        linkedPortLinks(nodes[own.id]!, (id) => nodes[id]).map(({ target }) => target),
      ).toEqual(alt ? [] : [next.id])
      expect(ends[1]![0]).toEqual(alt ? [4, 2.4, 2] : HIGH)
    },
  )

  test.each([
    [0.0005, 1],
    [0.5, 0],
  ])('an elbow moved %d m on its register: %d joint', async (by, count) => {
    const terminal = make('duct-terminal', 'r', { position: [1, 2.4, 0], visible: false })
    const collar = linkPorts(terminal)![0]!
    const elbow = make('duct-fitting', 'e', { fittingType: 'elbow' }) as Held
    const port = linkPorts(elbow)![0]!
    const position = collar.position.map((v, i) => v - port.position[i]!) as Point
    const [held, on] = together({ ...elbow, position }, port.id, terminal, collar.id)
    const at: Point = [position[0] + by, 0, position[2]]
    const nodes = (await carried(held as Held, '2d', [{ at }], { others: [on] })) as Nodes
    expect((nodes[elbow.id] as Held).position[0]).toBeCloseTo(at[0])
    expect(joined({ nodes, id: elbow.id })).toHaveLength(count)
    expect(joined({ nodes, id: terminal.id })).toHaveLength(count)
  })

  test.each([
    ['another end', [HIGH[0], HIGH[2]] as const, ['duct-segment_high']],
    ['nothing', [5, 3] as const, []],
  ])('an end pulled off a register, which stays, onto %s', async (_, to, expected) => {
    const terminal = make('duct-terminal', 'far', { position: [7, 2.4, 2] })
    const collar = linkPorts(terminal)![0]!
    const [x, y, z] = collar.position as Point
    const own = duct('own', y, { path: [[9, y, 2], collar.position] })
    const [first, on] = together(own, 'end', terminal, collar.id)
    await scene(
      [
        on,
        duct('high', y, {
          path: [
            [3, y, -4],
            [3, y, -1],
          ],
        }),
      ],
      first,
    )
    useEditor.getState().setSnappingMode('item', 'lines')
    const drag = planHandleDrag(own.id, 'path.1', [x, z])
    drag.move(to)
    drag.release()
    const nodes = useScene.getState().nodes as Nodes
    const linked = (id: string) =>
      linkedPortLinks(nodes[id]!, (key) => nodes[key]).map(({ target }) => target)
    expect(linked(own.id)).toEqual(expected)
    expect(linked(terminal.id)).toEqual([])
  })

  test('a register put on an open end stands on it', async () => {
    const { nodes, id } = await pointed['a moved register, snapping off']!([duct('high', 2.4)])
    const gaps = linkPorts(nodes[id]!)!.map(({ position }) =>
      Math.hypot(...position.map((v, i) => v - HIGH[i]!)),
    )
    expect(Math.min(...gaps)).toBeLessThan(1e-6)
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes['duct-segment_high' as AnyNodeId]).toEqual(duct('high', 2.4))
  })
})
