import { beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  nodeRegistry,
  type PlacedDefinition,
  TUNING,
  useScene,
} from '@pascal-app/core'
import {
  carried,
  chair,
  type Held,
  level,
  type Pointer,
  type Step,
  slab,
  upstairs,
  wall,
} from './carried'
import { installMountedScene } from './harness'

installMountedScene()

const moved = async (node: Held, view: '2d' | '3d', pointers: Pointer[]) =>
  (await carried(node, view, pointers))[node.id as AnyNodeId] as Held & { surfaceBinding?: unknown }

const elbow = (kind: string) =>
  nodeRegistry.get(kind)!.schema.parse({
    ...nodeRegistry.get(kind)!.defaults(),
    id: `${kind}_h`,
    parentId: level.id,
    position: [0, 1, 0],
  }) as Held

const pipeAlong = (...path: [number, number, number][]) =>
  nodeRegistry.get('pipe-segment')!.schema.parse({
    ...nodeRegistry.get('pipe-segment')!.defaults(),
    id: 'pipe-segment_h',
    parentId: level.id,
    path,
  }) as AnyNode

for (const kind of ['duct-fitting', 'pipe-fitting'])
  for (const view of ['2d', '3d'] as const)
    test.each([
      ['a floor', slab, [2, 0.05, 1]],
      ['a wall', wall, [2, 2.4, 2]],
    ] as const)(`a ${kind} moved over %s keeps its height in ${view}`, async (_, over, at) => {
      const after = await moved(elbow(kind), view, [{ over, at: [...at] }])
      expect(after.position).toEqual([2, 1, at[2]])
      expect(after.parentId).toBe(level.id)
      expect(after.surfaceBinding).toBeUndefined()
    })

test('a fitting lowered to the floor with Ctrl stays there as it goes on', async () => {
  const after = await moved(elbow('duct-fitting'), '3d', [
    { at: [0, 1, 0], ctrl: 500 },
    { at: [0, 1, 0], ctrl: 500 + TUNING.run.risePxPerMetre },
    { at: [1, 0, 3] },
  ])
  expect(after.position).toEqual([1, 0, 3])
})

describe('a fitting taken by a grip and put back over its place', () => {
  const home = { at: [0, 1, 0] as [number, number, number] }
  const putBack = async (...onTheWay: Pointer[]) => {
    const node = elbow('duct-fitting')
    const nodes = await carried(node, '3d', [...onTheWay, home], { takenAt: home.at })
    return { before: node as AnyNode, after: nodes[node.id as AnyNodeId] as Held }
  }

  test('is as it was', async () => {
    const { before, after } = await putBack({ at: [2, 1, 0] })
    expect(after).toEqual(before as Held)
  })

  test('keeps the height Ctrl gave it', async () => {
    const { after } = await putBack(
      { at: [2, 1, 0] },
      { at: [2, 1, 0], ctrl: 500 },
      { at: [2, 1, 0], ctrl: 500 - TUNING.run.risePxPerMetre },
    )
    expect(after.position).toEqual([0, 2, 0])
  })

  test('keeps the turn R gave it', async () => {
    const { before, after } = await putBack({ at: [2, 1, 0], key: 'r' })
    expect(after.position).toEqual([0, 1, 0])
    expect((after as { rotation?: unknown }).rotation).not.toEqual(
      (before as { rotation?: unknown }).rotation,
    )
  })
})

describe('a fitting in hand that someone else edits', () => {
  const home = { at: [0, 1, 0] as [number, number, number] }
  const metre = TUNING.run.risePxPerMetre
  const peer = (id: string, data: object) => () =>
    useScene.getState().updateNode(id as AnyNodeId, data as never)
  const goes = async (
    view: '2d' | '3d',
    steps: Step[],
    {
      node = elbow('duct-fitting'),
      ...how
    }: { node?: Held; takenAt?: Pointer['at']; down?: Pointer['at'] } = {},
  ) => {
    const nodes = await carried(node, view, steps, { takenAt: home.at, ...how })
    return nodes[node.id as AnyNodeId] as Held
  }

  test.each(['2d', '3d'] as const)(
    'is as far from where they put it as it was taken, lift included, in %s',
    async (view) => {
      const id = 'duct-fitting_h'
      const at = [2, 1, 0] as Pointer['at']
      const moves = peer(id, { position: [3, 4, 0] })
      const lifts = [
        { at, ctrl: 500 },
        { at, ctrl: 500 - metre },
      ]
      expect((await goes(view, [home, { at }, lifts[0]!, moves, lifts[1]!])).position).toEqual([
        5, 5, 0,
      ])
      expect((await goes(view, [home, { at }, ...lifts, moves, lifts[1]!])).position).toEqual([
        5, 5, 0,
      ])
      expect((await goes(view, [home, { at }, ...lifts, moves])).position).toEqual([5, 5, 0])
    },
  )

  test.each(['2d', '3d'] as const)('stays on the storey they put it on, in %s', async (view) => {
    const at = [2, 1, 0] as Pointer['at']
    const after = await goes(view, [
      home,
      { at },
      peer('duct-fitting_h', { parentId: upstairs.id, containedIn: upstairs.id }),
      { at: [2.5, 1, 0] },
    ])
    expect(after.parentId).toBe(upstairs.id)
    expect(after.position).toEqual([2.5, 1, 0])
    const seat = await goes(
      view,
      [
        { at: [0, 0, 0] },
        { at: [2, 0, 0] },
        peer(chair.id, { parentId: upstairs.id }),
        { at: [2.5, 0, 0] },
      ],
      { node: chair, takenAt: [0, 0, 0] },
    )
    expect(seat.parentId).toBe(upstairs.id)
    expect(seat.position).toEqual([2.5, 0, 0])
  })

  test('goes nowhere for an edit of something else, lifted in a slanted view', async () => {
    const down = [0, -Math.SQRT1_2, -Math.SQRT1_2] as Pointer['at']
    const steps = (edit: () => void): Step[] => [
      home,
      { at: home.at, ctrl: 500 },
      { at: home.at, ctrl: 500 - metre },
      edit,
      { at: [1, 2, 0] },
    ]
    const alone = await goes(
      '3d',
      steps(() => {}),
      { down },
    )
    expect(alone.position[1]).toBe(2)
    expect(await goes('3d', steps(peer(wall.id, { name: 'North' })), { down })).toEqual(alone)
  })

  test('lifted in plan it goes on from where the pointer let go of the lift', async () => {
    // 100 px of the page are a metre of the plan.
    const up = 500 - metre
    const after = await goes('2d', [
      home,
      { at: [2, 0, 0] },
      { at: [2, 0, 0], ctrl: 500 },
      { at: [2, 0, 0], ctrl: up },
      { at: [2, 0, up / 100] },
      { at: [3, 0, up / 100 + 1] },
    ])
    expect(after.position.map((v) => +v.toFixed(6))).toEqual([3, 2, 1])
  })

  test('is as it was after a full turn', async () => {
    const node = { ...elbow('duct-fitting'), rotation: [0, 2.356, 0] } as unknown as Held
    const nodes = await carried(
      node,
      '3d',
      [home, ...Array.from({ length: 8 }, () => ({ at: [2, 1, 0], key: 'r' }) as Pointer), home],
      { takenAt: home.at },
    )
    expect(nodes[node.id as AnyNodeId]).toEqual(node as AnyNode)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })
})

describe('a thing in hand that someone else moves', () => {
  type At = [number, number, number]
  const VIEWS = ['2d', '3d'] as const
  const KINDS = ['duct-fitting', 'pipe-fitting', 'item', 'block', 'shelf', 'column'] as const
  const floats = (kind: string) => kind.endsWith('fitting')
  const made = (kind: string) =>
    kind === 'item'
      ? chair
      : ({ ...elbow(kind), ...(!floats(kind) && { position: [0, 0, 0] }) } as Held)
  const puts = (id: string, position: At, parentId?: string) => () =>
    useScene.getState().updateNode(
      id as AnyNodeId,
      {
        position,
        ...(parentId && { parentId, ...(id !== chair.id && { containedIn: parentId }) }),
      } as never,
    )
  const goes = async (
    kind: string,
    view: '2d' | '3d',
    steps: (put: typeof puts, id: string) => Step[],
    byButton = false,
  ) => {
    const node = made(kind)
    const how = byButton ? {} : { takenAt: node.position }
    const nodes = await carried(node, view, steps(puts, node.id), how)
    return nodes[node.id as AnyNodeId] as Held
  }
  const close = (is: At, to: At) => is.map((v, i) => expect(v).toBeCloseTo(to[i]!, 6))

  for (const view of VIEWS)
    for (const kind of KINDS)
      test(`${kind} in ${view}`, async () => {
        const y = made(kind).position[1]
        // Before the pointer has moved at all, to another storey.
        const early = await goes(kind, view, (put, id) => [
          put(id, [3, 4, 0], upstairs.id),
          { at: [3, y, 0] },
        ])
        expect(early.parentId).toBe(upstairs.id)
        close(early.position, [6, 4, 0])
        // Raised half way.
        const raised = await goes(kind, view, (put, id) => [
          { at: [1, y, 0] },
          put(id, [3, 1, 0]),
          { at: [2, y, 0] },
        ])
        expect(raised.parentId).toBe(level.id)
        close(raised.position, [5, 1, 0])
        // Taken upstairs half way.
        const late = await goes(kind, view, (put, id) => [
          { at: [2, y, 0] },
          put(id, [0, y, 0], upstairs.id),
          { at: [3, y, 0] },
        ])
        expect(late.parentId).toBe(upstairs.id)
        close(late.position, [3, y, 0])
        if (!floats(kind)) return
        const up = (ctrl: number): Step => ({ at: [0, y, 0], ctrl })
        const lifted = await goes(kind, view, () => [
          { at: [2, y, 0] },
          { at: [0, y, 0] },
          up(500),
          up(500 - TUNING.run.risePxPerMetre),
        ])
        close(lifted.position, [0, y + 1, 0])
      })

  for (const view of VIEWS)
    for (const kind of KINDS)
      test(`${kind} picked up by the Move button in ${view}`, async () => {
        const y = made(kind).position[1]
        // From its place to the pointer is the person's own movement.
        const alone = await goes(kind, view, () => [{ at: [2, y, 0] }], true)
        close(alone.position, [2, y === 0 ? alone.position[1] : y, 0])
        for (const [put, on] of [
          [[0, 1, 0], level.id],
          [[3, 4, 0], upstairs.id],
          [[0, y, 0], upstairs.id],
        ] as [At, string][]) {
          const early = await goes(
            kind,
            view,
            (puts, id) => [puts(id, put, on), { at: [2, y, 0] }],
            true,
          )
          const late = await goes(
            kind,
            view,
            (puts, id) => [{ at: [1, y, 0] }, puts(id, put, on), { at: [2, y, 0] }],
            true,
          )
          for (const after of [early, late]) {
            expect(after.parentId).toBe(on)
            close(after.position, [put[0] + 2, put[1], 0])
          }
        }
      })

  test('is put as far from there as it was carried, whenever that was', async () => {
    let seed = 7
    const random = () => {
      seed = (seed * 48271) % 2147483647
      return seed / 2147483647
    }
    const to = (reach: number) => Math.round((random() * 2 - 1) * reach * 8) / 8
    for (let round = 0; round < 60; round++) {
      const kind = KINDS[round % KINDS.length]!
      const view = VIEWS[(round / KINDS.length) & 1]!
      const node = made(kind)
      const y = node.position[1]
      const put = { at: node.position as At, on: level.id as string }
      const steps: Step[] = []
      let pointer: At = [0, y, 0]
      for (let i = 0; i < 8; i++)
        if (random() < 0.35) {
          put.at = [to(1), random() < 0.5 ? y : 1 + Math.abs(to(1)), to(0.5)]
          if (random() < 0.3) put.on = put.on === level.id ? upstairs.id : level.id
          steps.push(puts(node.id, put.at, put.on))
        } else {
          pointer = [to(1.5), y, to(0.5)]
          steps.push({ at: pointer })
        }
      pointer = [to(1.5) + 0.0625, y, to(0.5)]
      steps.push({ at: pointer })
      // Let go without another move.
      if (round % 3 === 0) {
        put.at = [0.5, y + 1, 0.25]
        steps.push(puts(node.id, put.at, put.on))
      }
      const nodes = await carried(node, view, steps, { takenAt: node.position })
      const after = nodes[node.id as AnyNodeId] as Held
      const said = `${round} ${kind} ${view} ${JSON.stringify(steps.map((s) => (typeof s === 'function' ? 'put' : s.at)))} ${JSON.stringify(put)}`
      expect([said, after.parentId]).toEqual([said, put.on])
      const [x, height, z] = after.position
      expect([said, x, z]).toEqual([said, put.at[0] + pointer[0], put.at[2] + pointer[2]])
      // What stands on the floor stands on it there.
      const slabbed = put.at[1] === 0 && Math.abs(height - 0.05) < 1e-6
      expect([said, slabbed ? 0 : height]).toEqual([said, put.at[1]])
    }
  })
})

test('Ctrl lifts nothing that rests on a floor', async () => {
  const after = await moved(chair, '3d', [{ at: [2, 0, 0] }, { at: [3, 0, 0], ctrl: 400 }])
  expect(after.position).toEqual([0, 0, 0])
})

describe('a copied fitting', () => {
  let source: Held
  let pipe: AnyNode
  beforeEach(() => {
    source = { ...elbow('pipe-fitting'), name: 'Under the sink' } as Held
    pipe = pipeAlong([-4, 2.4, -3], [4, 2.4, -3])
  })
  const added = (nodes: Record<string, AnyNode>, type: string, but: string) =>
    Object.values(nodes).filter((node) => node.type === type && node.id !== but)
  type Fitting = Held & { name?: string; links: { target: string }[] }

  test.each(['2d', '3d'] as const)('keeps its height and its name in %s', async (view) => {
    for (const [over, at] of [
      [slab, [2, 0.05, 1]],
      [wall, [2, 2.4, 2]],
    ] as [AnyNode, [number, number, number]][]) {
      const nodes = await carried(source, view, [{ over, at }], { copy: true })
      const [copy] = added(nodes, 'pipe-fitting', source.id) as Fitting[]
      expect(copy?.position).toEqual([at[0], 1, at[2]])
      expect(copy?.name).toBe('Under the sink')
    }
  })

  test.each(['2d', '3d'] as const)(
    'dropped on a run in %s divides it and is joined to both parts',
    async (view) => {
      const coupling = { ...source, fittingType: 'coupling' } as unknown as Held
      const nodes = await carried(
        coupling,
        view,
        [{ over: pipe, at: [1, view === '3d' ? 2.42 : 0, -3] }],
        {
          copy: true,
          others: [pipe],
          snapping: 'lines',
        },
      )
      const [copy] = added(nodes, 'pipe-fitting', source.id) as Fitting[]
      const [tail] = added(nodes, 'pipe-segment', pipe.id)
      expect(copy?.position[1]).toBeCloseTo(2.4)
      expect(copy?.name).toBe('Under the sink')
      expect(copy?.links.map(({ target }) => target).sort()).toEqual([pipe.id, tail!.id].sort())
      useScene.temporal.getState().undo()
      expect(useScene.getState().nodes[tail!.id as AnyNodeId]).toBeUndefined()
      expect(useScene.getState().nodes[pipe.id as AnyNodeId]).toEqual(pipe)
    },
  )

  test.each(['2d', '3d'] as const)(
    'put down on its original in %s is not joined to it',
    async (view) => {
      const nodes = await carried(source, view, [{ at: [0, 0, 0] }], { copy: true })
      const [copy] = added(nodes, 'pipe-fitting', source.id) as Fitting[]
      expect(copy?.position).toEqual(source.position)
      expect(copy?.links).toEqual([])
      expect(nodes[source.id]).toEqual(source)
    },
  )

  test('dropped on an open end is joined to it', async () => {
    const nodes = await carried(source, '3d', [{ over: pipe, at: [3.95, 2.42, -3] }], {
      copy: true,
      others: [pipe],
      snapping: 'lines',
    })
    const [copy] = added(nodes, 'pipe-fitting', source.id) as Fitting[]
    expect(copy?.links).toMatchObject([{ target: pipe.id, targetPort: 'end' }])
  })

  test.each([
    ['2d', 'copied'],
    ['3d', 'copied'],
    ['3d', 'new'],
  ] as const)(
    'put with Alt just where a pipe ends is joined to nothing: %s, %s',
    async (view, as) => {
      const put = async (others: AnyNode[], alt?: true) => {
        const nodes = await carried(source, view, [{ at: [2, 0, -3], alt }], {
          ...(as === 'new' ? { fresh: true } : { copy: true }),
          others,
        })
        return (added(nodes, 'pipe-fitting', source.id) as Fitting[])[0]!
      }
      const ports = nodeRegistry.get('pipe-fitting')!.ports! as (node: AnyNode) => {
        position: Pointer['at']
      }[]
      const [x, y, z] = ports(await put([]))[0]!.position
      const ending = pipeAlong([x, y, z - 3], [x, y, z])
      expect((await put([ending])).links).toMatchObject([{ target: ending.id }])
      expect((await put([ending], true)).links).toEqual([])
    },
  )

  const ductAlong = (data: object) =>
    nodeRegistry.get('duct-segment')!.schema.parse({
      ...nodeRegistry.get('duct-segment')!.defaults(),
      id: 'duct-segment_h',
      parentId: level.id,
      path: [
        [-4, 2.4, -3],
        [4, 2.4, -3],
      ],
      ...data,
    }) as AnyNode

  test.each(['2d', '3d'] as const)(
    'takes the system of the run it is put on in %s',
    async (view) => {
      const at = (y: number): [number, number, number] => [4, view === '3d' ? y : 0, -3]
      const vent = { ...pipe, system: 'vent' } as AnyNode
      const [onVent] = added(
        await carried(source, view, [{ over: vent, at: at(2.42) }], {
          copy: true,
          others: [vent],
          snapping: 'lines',
        }),
        'pipe-fitting',
        source.id,
      ) as Fitting[]
      expect(onVent).toMatchObject({ system: 'vent', links: [{ target: vent.id }] })
      const back = ductAlong({ system: 'return' })
      const supply = { ...elbow('duct-fitting'), system: 'supply' } as Held
      const [onReturn] = added(
        await carried(supply, view, [{ over: back, at: at(2.42) }], {
          copy: true,
          others: [back],
          snapping: 'lines',
        }),
        'duct-fitting',
        supply.id,
      ) as Fitting[]
      expect(onReturn).toMatchObject({ system: 'return', links: [{ target: back.id }] })
    },
  )

  test('with no connections of its own is mounted on a duct', async () => {
    const duct = ductAlong({ shape: 'rect', width: 0.4, height: 0.3 })
    const panel = { ...elbow('duct-fitting'), fittingType: 'access-panel' } as unknown as Held
    const nodes = await carried(panel, '3d', [{ over: duct, at: [1, 2.55, -3] }], {
      copy: true,
      others: [duct],
      snapping: 'lines',
    })
    const [copy] = added(nodes, 'duct-fitting', panel.id) as Fitting[]
    expect(copy?.position[1]).toBeCloseTo(2.55, 2)
  })

  test('put on a duct leaves the pipe behind it alone', async () => {
    const duct = ductAlong({ shape: 'rect', width: 0.4, height: 0.3 })
    const under = pipeAlong([-4, 2.1, -3], [4, 2.1, -3])
    const coupling = { ...source, fittingType: 'coupling' } as unknown as Held
    for (const y of [2.1, 2.3]) {
      const below = {
        ...under,
        path: [
          [-4, y, -3],
          [4, y, -3],
        ],
      } as AnyNode
      const nodes = await carried(coupling, '3d', [{ over: duct, at: [1, 2.55, -3] }], {
        copy: true,
        others: [duct, below],
        snapping: 'lines',
      })
      const [copy] = added(nodes, 'pipe-fitting', source.id) as Fitting[]
      expect(copy?.links).toEqual([])
      expect(nodes[below.id]).toEqual(below)
      expect(added(nodes, 'pipe-segment', below.id)).toEqual([])
    }
  })

  test('over a run it cannot join it stays at its own height', async () => {
    const duct = ductAlong({})
    const nodes = await carried(source, '3d', [{ over: duct, at: [1, 2.5, -3] }], {
      copy: true,
      others: [duct],
      snapping: 'lines',
    })
    const [copy] = added(nodes, 'pipe-fitting', source.id) as Fitting[]
    expect(copy?.position[1]).toBe(1)
    expect(copy?.links).toEqual([])
  })

  test('taken off a run again is back at its own height', async () => {
    const pointers: Pointer[] = [{ over: pipe, at: [3.95, 2.42, -3] }, { at: [0, 0, 4] }]
    const nodes = await carried(source, '3d', pointers, {
      copy: true,
      others: [pipe],
      snapping: 'lines',
    })
    const [copy] = added(nodes, 'pipe-fitting', source.id) as Fitting[]
    expect(copy?.position).toEqual([0, 1, 4])
    expect(copy?.links).toEqual([])
  })
})

test('a new fitting put down free beside a pipe leaves the pipe whole', async () => {
  const { arrive } = nodeRegistry.get('pipe-fitting')!.placement as PlacedDefinition
  const pipe = pipeAlong([-4, 1, 0.3], [4, 1, 0.3])
  const coupling = { ...elbow('pipe-fitting'), fittingType: 'coupling' } as AnyNode
  const nodes = { [level.id]: level, [pipe.id]: pipe } as Record<string, AnyNode>
  const plan = arrive!(coupling, { nodes, levelId: level.id })
  expect(plan.creates ?? []).toEqual([])
})
