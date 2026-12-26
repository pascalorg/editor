import { describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BlockNode,
  ColumnNode,
  createBoxBlockTopology,
  DoorNode,
  DownspoutNode,
  downspoutLink,
  downspoutMount,
  ElevatorNode,
  emitter,
  GutterNode,
  getLevelElevations,
  nodeRegistry,
  nodeType,
  objectId,
  outletLink,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SlabNode,
  SpawnNode,
  type StairNode,
  TUNING,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  getMovingNode,
  NodeArrowHandles,
  SelectionManager,
  useEditor,
  useFloorplanMode,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { type Camera, type Object3D, Ray, Vector3 } from 'three'
import { pasteSelectionAndPickUp } from '../../../editor/src/components/editor/group-actions'
import { copySelectedNodesToEditorClipboard } from '../../../editor/src/lib/scene-clipboard'
import { carried, chair, type Held, level, type Step, slab, upstairs } from './carried'
import * as stage from './editor-scene'
import { mountCompiled, settle } from './harness'

stage.installEditorScene()

type At = [number, number, number]
const nodes = () => useScene.getState().nodes
const ofKind = <N extends AnyNode>(kind: N['type'], all = nodes()) =>
  Object.values(all).filter((node): node is N => node.type === kind)
const parse = (kind: string, data: object) =>
  nodeRegistry
    .get(kind)!
    .schema.parse({ ...nodeRegistry.get(kind)!.defaults(), ...data }) as AnyNode

describe('a coupling put down on the middle of a pipe', () => {
  const pipe = () =>
    parse('pipe-segment', {
      id: 'pipe-segment_long',
      parentId: level.id,
      path: [
        [-4, 1, 0],
        [4, 1, 0],
      ],
    })
  const coupling = () =>
    parse('pipe-fitting', {
      id: 'pipe-fitting_c',
      parentId: level.id,
      fittingType: 'coupling',
      position: [0, 1, 3],
    }) as Held

  test('is part of it; with Alt the pipe stays whole', async () => {
    const goes = async (alt?: true) =>
      ofKind(
        'pipe-segment',
        await carried(coupling(), '2d', [{ at: [1, 0, 0], alt }], { copy: true, others: [pipe()] }),
      )
    expect(await goes()).toHaveLength(2)
    expect(await goes(true)).toEqual([pipe() as never])
    expect(ofKind<Held>('pipe-fitting').map(({ position }) => position)).toContainEqual([1, 1, 0])
  })
})

/** A run with a downspout its author cut to a metre and made wider. */
const drained = (parentId: string) => {
  const roof = RoofNode.parse({ id: 'roof_r', parentId, containedIn: parentId })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_r',
    parentId: roof.id,
    containedIn: parentId,
    width: 8,
    depth: 6,
    wallHeight: 3,
  })
  const gutter = GutterNode.parse({
    id: 'gutter_r',
    parentId: segment.id,
    position: [0, 3, 3.3],
    length: 8,
    outlets: [{ id: 'outlet_a', offset: -2, diameter: 0.1 }],
    links: [outletLink('downspout_a', 'outlet_a')],
  })
  const downspout = DownspoutNode.parse({
    id: 'downspout_a',
    parentId: segment.id,
    length: 1,
    lengthMode: 'manual',
    diameter: 0.1,
    links: [downspoutLink(gutter.id, 'outlet_a')],
  })
  return { roof, segment, gutter, downspout }
}

test('a copied downspout keeps the length and the bore its author gave it', async () => {
  const { roof, segment, gutter, downspout } = drained(level.id)
  await carried(downspout as never, '3d', [{ over: gutter, at: [2, 3, 3.35] }], {
    copy: true,
    others: [roof, segment, gutter],
  })
  const copy = ofKind<DownspoutNode>('downspout').find(({ id }) => id !== downspout.id)!
  expect(copy).toMatchObject({ length: 1, lengthMode: 'manual', diameter: 0.1 })
  const run = nodes()[gutter.id] as GutterNode
  const { gutterId, outletId } = downspoutMount(copy)
  expect(gutterId).toBe(gutter.id)
  expect(run.outlets.find(({ id }) => id === outletId)).toMatchObject({ diameter: 0.1 })
  expect(run.links).toEqual([outletLink(downspout.id, 'outlet_a'), outletLink(copy.id, outletId!)])
  const { length, diameter, links } = downspout
  expect(nodes()[downspout.id]).toMatchObject({ length, diameter, links })
})

test.each(['2d', '3d'] as const)(
  'a copy put down in %s is in the collections of what it copies',
  async (view) => {
    const place = { parentId: level.id, position: [0, 0, 0] }
    for (const thing of [
      chair,
      parse('column', { id: 'column_h', ...place }),
      parse('duct-fitting', { id: 'duct-fitting_h', ...place }),
      parse('pipe-fitting', { id: 'pipe-fitting_h', ...place }),
    ] as Held[]) {
      let collection = ''
      const steps = [{ at: [1, 0, -1] as At }, { at: [2, 0, -2] as At }]
      const after = await carried(thing, view, steps, {
        copy: true,
        first: () => {
          collection = useScene.getState().createCollection('Named', [thing.id])
        },
      })
      const copy = ofKind(thing.type, after).find(({ id }) => id !== thing.id)
      const members = useScene.getState().collections[collection as never]!.nodeIds
      expect([thing.type, members]).toEqual([thing.type, [thing.id, copy!.id]])
    }
  },
)

test('a copied spawn point takes the place of the one that was there, as a new one does', async () => {
  const { capabilities } = nodeRegistry.get('spawn')!
  Object.assign(capabilities, { duplicable: true })
  const spawn = SpawnNode.parse({ id: 'spawn_a', parentId: level.id, position: [0, 0, 0] })
  for (const how of [{ copy: true }, { fresh: true, others: [spawn] }]) {
    await carried(spawn as never, '3d', [{ at: [3, 0, 1] }], how)
    const left = ofKind<SpawnNode>('spawn')
    expect(left).toHaveLength(1)
    expect(left[0]!.id).not.toBe(spawn.id)
    expect(left[0]!.position).toEqual([3, expect.any(Number), 1])
  }
})

test('taken upstairs by someone else, a thing pointed at a table downstairs stays upstairs', async () => {
  const table = BlockNode.parse({
    id: 'block_table',
    parentId: level.id,
    position: [3, 0, 0],
    topology: createBoxBlockTopology(2, 1, 2),
  })
  const over = { over: table, at: [3, 1, 0] as At, normal: [0, 1, 0] as At }
  const goes = async (...steps: Parameters<typeof carried>[2]) =>
    (await carried(chair, '3d', steps, { others: [table] }))[chair.id as AnyNodeId]!
  // It is a host of what stands on its own storey.
  expect((await goes({ at: [1, 0, 0] }, over)).parentId).toBe(table.id)
  const taken = () =>
    useScene.getState().updateNode(chair.id as AnyNodeId, { parentId: upstairs.id } as never)
  expect((await goes(taken, over)).parentId).toBe(upstairs.id)
  expect((await goes({ at: [1, 0, 0] }, over, taken)).parentId).toBe(upstairs.id)
  expect((await goes({ at: [1, 0, 0] }, taken, over)).parentId).toBe(upstairs.id)
})

describe('with Alt, a window over the sloping top of its wall', () => {
  const gable = WallNode.parse({
    id: 'wall_g',
    parentId: level.id,
    start: [-5, -3],
    end: [5, -3],
    height: 3,
    topProfile: [
      { t: 0, height: 1 },
      { t: 1, height: 3 },
    ],
  })
  const window = WindowNode.parse({
    id: 'window_g',
    parentId: gable.id,
    wallId: gable.id,
    position: [8, 1.2, 0],
  }) as Held
  const low = { over: gable, at: [-3, 1.5, -3] as At, normal: [0, 0, 1] as At, alt: true as const }
  for (const [what, how] of [
    ['new', { fresh: true }],
    ['moved', {}],
  ] as const)
    test(`${what}: is refused as it is shown, and stays in hand`, async () => {
      const wall = 'fresh' in how ? gable : { ...gable, children: [window.id] }
      let shown: string | null | undefined
      await carried(
        window,
        '3d',
        [
          low,
          () => {
            shown = usePlacementPreview.getState().reason
          },
        ],
        { ...how, others: [wall as AnyNode] },
      )
      expect(shown).toBeTruthy()
      const windows = ofKind<WindowNode>('window')
      expect(windows.map(({ position }) => position[0])).toEqual('fresh' in how ? [] : [8])
    })
})

test('what the scene refuses to take is said, and it stays in hand', async () => {
  const refuse = () => {
    spyOn(useScene, 'transaction').mockImplementationOnce(() => {
      throw new Error('refused')
    })
  }
  useFloorplanMode.getState().dismissNotice()
  await carried(chair, '3d', [{ at: [1, 0, 0] }, refuse])
  expect(useFloorplanMode.getState().notice).toBeTruthy()
  expect((nodes()[chair.id as AnyNodeId] as unknown as Held).position).toEqual([0, 0, 0])
})

describe('a lift stands in the storeys it serves, whichever is worked on', () => {
  const working = (on: AnyNode) => () =>
    useViewer.getState().setSelection({ levelId: on.id as never })
  const floor = SlabNode.parse({
    id: 'slab_up',
    parentId: upstairs.id,
    polygon: slab.polygon,
  })
  const lift = ElevatorNode.parse({
    id: 'elevator_h',
    parentId: 'building_h',
    fromLevelId: level.id,
    toLevelId: upstairs.id,
  }) as Held
  const storeyBase = () => getLevelElevations(useScene.getState().nodes).get(upstairs.id)!.baseY
  for (const view of ['2d', '3d'] as const)
    for (const over of [undefined, floor])
      test.each([
        ...(view === '3d' ? [['new', { fresh: true }] as const] : []),
        ['moved', {}] as const,
        ['copied', { copy: true }] as const,
      ])(`${view}, ${over ? 'on a slab' : 'on the ground'}: %s`, async (_, how) => {
        const others = over ? [over] : []
        await carried(lift, view, [working(upstairs), { at: [2, 2.5, 1], over }], {
          ...how,
          others,
        })
        const landed = ofKind('elevator').at(-1) as unknown as Held & ElevatorNode
        expect(storeyBase()).toBeGreaterThan(2)
        expect(landed.position).toEqual([2, 0, 1])
        expect(landed.surfaceBinding).toBeUndefined()
        expect(landed.base?.target).toBe(landed.fromLevelId!)
      })
})

describe('pointed at through an open floor, what is of the storey below takes nothing of this one', () => {
  const table = BlockNode.parse({
    id: 'block_table',
    parentId: level.id,
    position: [2, 0, 1],
    topology: createBoxBlockTopology(2, 1, 2),
  })
  // It is as high as both storeys.
  const tall = WallNode.parse({
    id: 'wall_t',
    parentId: level.id,
    start: [-5, -3],
    end: [5, -3],
    height: 6,
  })
  const onWall = (y: number) => ({
    over: tall,
    at: [2, y, -3] as At,
    normal: [0, 0, 1] as At,
  })
  const goes = async (thing: AnyNode, pointer: object, how: object) => {
    const others = [table, tall].filter(({ id }) => id !== thing.id)
    const up = () => {
      useScene.getState().updateNode(level.id as AnyNodeId, { height: 2.5 } as never)
      useScene.getState().updateNode(tall.id as AnyNodeId, { height: 6 } as never)
      useViewer.getState().setSelection({ levelId: upstairs.id })
    }
    await carried(thing as Held, '3d', [up, pointer as never], { others, ...how })
    return ofKind(thing.type).filter(({ id }) => !others.some((other) => other.id === id))
  }
  const HOW = [
    ['new', { fresh: true }],
    ['copied', { copy: true }],
    ['moved', {}],
  ] as const
  const column = ColumnNode.parse({ id: 'column_h', parentId: upstairs.id })
  const window = WindowNode.parse({ id: 'window_h', parentId: upstairs.id, position: [0, 1, 0] })

  test.each(
    HOW.flatMap(([way, how]) => [
      [way, 'its floor', { over: slab, at: [2, 0.05, 1], normal: [0, 1, 0] }, how] as const,
      [way, 'a table', { over: table, at: [2, 1, 1], normal: [0, 1, 0] }, how] as const,
      [way, 'a wall', onWall(1), how] as const,
    ]),
  )('%s, over %s, it stands on the storey worked on', async (_, __, pointer, how) => {
    const landed = (await goes(column, pointer, how)).at(-1) as ColumnNode
    expect(landed).toMatchObject({ parentId: upstairs.id })
    expect(landed.position[1]).toBe(0)
    expect(landed.surfaceBinding).toBeUndefined()
  })

  test.each(['new', 'copied'] as const)('%s, a window goes in no wall of it', async (way) => {
    const how = Object.fromEntries(HOW)[way]
    await goes(window, onWall(1), how)
    expect(ofKind('window').filter(({ parentId }) => parentId === tall.id)).toEqual([])
    // Where the same wall rises past the floor of the storey, it is a wall of it.
    await goes(window, onWall(4), how)
    expect(ofKind('window').filter(({ parentId }) => parentId === tall.id)).toHaveLength(1)
  })

  // A door stands on the floor of the storey it is put on, in the wall that goes up through it.
  const door = DoorNode.parse({ id: 'door_h', parentId: upstairs.id, position: [0, 1, 0] })
  const top = { target: upstairs.id, feature: 'top', offset: 0 }
  const bound = { ...tall }
  const low = { ...tall, height: 4 }
  let said: string | null | undefined
  const doorsIn = async (
    host: typeof tall,
    way: string,
    view: '2d' | '3d',
    y: number,
    thing: AnyNode = door,
  ) => {
    const up = () => useViewer.getState().setSelection({ levelId: upstairs.id })
    const hear = () => {
      said = usePlacementPreview.getState().reason
    }
    await carried(thing as Held, view, [up, { ...onWall(y), over: host }, hear], {
      first() {
        const { updateNode } = useScene.getState()
        updateNode(level.id as AnyNodeId, { height: 2.5 } as never)
        updateNode(upstairs.id as AnyNodeId, { height: 3.5 } as never)
        const { height } = host
        updateNode(host.id as AnyNodeId, (host === bound ? { top } : { height }) as never)
      },
      ...Object.fromEntries(HOW)[way],
      on: upstairs.id,
      others: [thing.parentId === host.id ? { ...host, children: [thing.id] } : host],
    })
    return ofKind(thing.type).filter(({ parentId }) => parentId === host.id) as DoorNode[]
  }
  // The wall itself stands on a slab.
  const FLOOR = 2.5 - 0.05
  const footOf = ({ position, height }: DoorNode | WindowNode) => position[1] - height / 2

  test.each(['new', 'copied'] as const)('%s, a door stands on this floor', async (way) => {
    for (const host of [tall, bound]) {
      const [placed, ...more] = await doorsIn(host, way, '3d', 4)
      expect(more).toEqual([])
      expect(footOf(placed!)).toBeCloseTo(FLOOR, 6)
      expect(await doorsIn(host, way, '3d', 1)).toEqual([])
    }
    // The wall ends too low over this floor for a door.
    expect(await doorsIn(low, way, '3d', 3.5)).toEqual([])
    expect(said).toBeTruthy()
  })

  test('in plan, only in a wall it draws', async () => {
    // The plan of this storey draws the wall only where its top is tied to a storey above.
    expect(await doorsIn(tall, 'copied', '2d', 0)).toEqual([])
    const [planned] = await doorsIn(bound, 'copied', '2d', 0)
    expect(footOf(planned!)).toBeCloseTo(FLOOR, 6)
    const [seen] = await doorsIn(bound, 'copied', '2d', 0, window)
    expect(footOf(seen!)).toBeGreaterThan(FLOOR)
  })

  test.each(['2d', '3d'] as const)(
    'slid along its wall in %s, it stays on its floor',
    async (view) => {
      const stood = DoorNode.parse({
        ...door,
        parentId: bound.id,
        wallId: bound.id,
        position: [3, FLOOR + 1.05, 0],
        containedIn: level.id,
      })
      const [moved] = await doorsIn(bound, 'moved', view, 3.5, stood)
      expect(moved!.position[0]).toBeCloseTo(7, 6)
      expect(footOf(moved!)).toBeCloseTo(FLOOR, 6)
    },
  )
})

describe('what goes in or on a wall is as high over the floor worked on as it is aimed', () => {
  // Both storeys have a floor of their own thickness, and each wall stands on its storey's.
  const { polygon } = slab
  const upperSlab = SlabNode.parse({
    id: 'slab_up',
    parentId: upstairs.id,
    elevation: 0.2,
    polygon,
  })
  const FLOORS = { [level.id]: 0.05, [upstairs.id]: 2.5 + 0.2 }
  const top = { target: upstairs.id, feature: 'top', offset: 0 }
  const asset = {
    ...chair.asset,
    id: 'painting',
    attachTo: 'wall-side',
    dimensions: [0.6, 0.8, 0.05],
  }
  const wallOf = (id: string, storey: string, z: number, height?: number, end = 5) =>
    WallNode.parse({ id, parentId: storey, start: [-5, z], end: [end, z], height })
  /** What is taken elsewhere is in a wall that ends before the pointer. */
  const wallFrom = (storey: string) => wallOf('wall_from', storey, 4, 2.4, 0)
  const THINGS = {
    door: (host: WallNode, foot: number) =>
      DoorNode.parse({
        id: 'door_in',
        parentId: host.id,
        wallId: host.id,
        height: 2,
        position: [3, foot + 1, 0],
      }),
    window: (host: WallNode, foot: number) =>
      WindowNode.parse({
        id: 'window_in',
        parentId: host.id,
        wallId: host.id,
        height: 1,
        position: [3, foot + 0.5, 0],
      }),
    painting: (host: WallNode, foot: number) =>
      parse('item', {
        id: 'item_in',
        parentId: host.id,
        wallId: host.id,
        wallT: 0.3,
        side: 'front',
        position: [3, foot, 0.05],
        rotation: [0, 0, 0],
        asset,
        surfaceBinding: { target: host.id, feature: 'a', u: 3, v: foot, offset: 0, pose: 'normal' },
      }),
  }
  type Thing = keyof typeof THINGS
  /** Its foot over the floor of a storey, where it is stood on; a new one gets one of its own. */
  const OWN = { door: 0, window: 0.9, painting: 1.2 }
  const NEW = { door: 0, window: 0.5, painting: 1.5 - 0.4 }
  /** Where the pointer is over that floor, and the foot of what is put there. */
  const AIM = 1.4
  const aimed = (node: AnyNode) =>
    node.type === 'door' ? 0 : AIM - (node.type === 'window' ? node.height / 2 : 0)

  const footOf = (node: AnyNode) => {
    const { position, height } = node as DoorNode
    const host = nodes()[node.parentId as AnyNodeId] as WallNode
    const stood = host.parentId === level.id ? FLOORS[level.id]! : FLOORS[upstairs.id]!
    return stood + position[1] - (node.type === 'item' ? 0 : height / 2)
  }
  let said: string | null | undefined
  /** Works on `storey`, with what is moved or copied `on` a wall, and points at `host`. */
  async function put(
    thing: Thing,
    way: string,
    view: '2d' | '3d',
    host: WallNode,
    storey: string,
    on: { wall: WallNode; foot: number },
    aim = AIM,
    more: AnyNode[] = [],
    pickedOn = storey,
  ) {
    const node = THINGS[thing](on.wall, on.foot) as Held
    const floor = Math.max(FLOORS[storey]!, FLOORS[host.parentId!]!)
    const at: At = [2, floor + aim, host.start[1]]
    const walls = [...new Set([host, on.wall])]
    const others = walls.map((wall) =>
      wall === on.wall && way !== 'new' ? { ...wall, children: [node.id] } : wall,
    )
    await carried(
      node,
      view,
      [
        () => useViewer.getState().setSelection({ levelId: storey as never }),
        { over: host, at, normal: [0, 0, 1] },
        () => {
          said = usePlacementPreview.getState().reason
        },
      ],
      {
        fresh: way === 'new',
        copy: way === 'copied',
        on: pickedOn,
        others: [upperSlab, ...more, ...others],
        first() {
          const { updateNode } = useScene.getState()
          updateNode(level.id as AnyNodeId, { height: 2.5 } as never)
          updateNode(upstairs.id as AnyNodeId, { height: 3.5 } as never)
          for (const { id, height } of walls)
            updateNode(id as AnyNodeId, (height ? { height } : { top }) as never)
          useEditor.setState({ selectedItem: asset } as never)
        },
      },
    )
    const all = ofKind(node.type)
    const placed = all.filter(({ id }) => way === 'moved' || way === 'slid' || id !== node.id)
    return placed.filter(({ parentId }) => parentId === host.id)
  }

  const HEIGHTS = [
    ['with a top', undefined],
    ['of a plain height', 6],
  ] as const
  const rows = (['door', 'window', 'painting'] as const).flatMap((thing) =>
    ['new', 'moved', 'copied', 'slid'].flatMap((way) =>
      (['2d', '3d'] as const).flatMap((view) =>
        HEIGHTS.flatMap(([kind, height]) =>
          (['its own storey', 'above', 'below'] as const).map(
            (from) => [thing, way, view, kind, from, height] as const,
          ),
        ),
      ),
    ),
  )
  test.each(rows)('%s, %s in %s, a wall %s, from %s', async (thing, way, view, _, from, height) => {
    const hostStorey = from === 'below' ? upstairs.id : level.id
    const storey = from === 'above' ? upstairs.id : from === 'below' ? level.id : hostStorey
    // The storey over the upper one has none to bind to: as high as it is itself.
    const host = wallOf('wall_to', hostStorey, -3, from === 'below' ? (height ?? 3.4) : height)
    const floorOf = (id: string) => FLOORS[id]! - FLOORS[hostStorey]!
    const slid = way === 'slid'
    const on = slid
      ? { wall: host, foot: Math.max(0, floorOf(storey)) + OWN[thing] }
      : { wall: wallFrom(storey), foot: OWN[thing] }
    const placed = await put(thing, way, view, host, storey, on)
    // A wall over this storey is not of it, and the plan draws one from below only where it is tied
    // to this one. What hangs on a wall leaves it in 3D only.
    const unseen =
      view === '2d' &&
      ((from === 'above' && height) || (THINGS.painting === THINGS[thing] && way === 'moved'))
    if (!slid && (from === 'below' || unseen)) {
      expect(placed).toEqual([])
      // In plan it goes on along the wall it is in, away from every other.
      const [still] = way === 'moved' ? ofKind(thing === 'painting' ? 'item' : thing) : []
      if (still) expect(footOf(still) - FLOORS[storey]!).toBeCloseTo(OWN[thing], 5)
      else expect(said).toBeTruthy()
      return
    }
    expect(placed).toHaveLength(1)
    if (said)
      return expect(placed[0]).toMatchObject({
        position: [3, expect.any(Number), expect.any(Number)],
      })
    if (slid) expect((placed[0] as DoorNode).position[0]).toBeCloseTo(7, 5)
    const stood = Math.max(FLOORS[storey]!, FLOORS[hostStorey]!)
    const over = view === '3d' ? aimed(placed[0]!) : (way === 'new' ? NEW : OWN)[thing]
    expect(footOf(placed[0]!) - stood).toBeCloseTo(over, 5)
  })

  // Copied in the wall it is in, for the other of the storeys that wall goes through.
  test.each(
    (['door', 'window', 'painting'] as const).flatMap((thing) =>
      (['2d', '3d'] as const).flatMap((view) =>
        HEIGHTS.flatMap(([kind, height]) =>
          (['up', 'down'] as const).map((way) => [thing, view, kind, way, height] as const),
        ),
      ),
    ),
  )('%s, copied in %s, in a wall %s, %s a storey', async (thing, view, _, way, height) => {
    const [was, storey] = way === 'up' ? [level.id, upstairs.id] : [upstairs.id, level.id]
    const host = wallOf('wall_to', level.id, -3, height)
    const foot = FLOORS[was]! - FLOORS[level.id]! + OWN[thing]
    const placed = await put(
      thing,
      'copied',
      view,
      host,
      storey,
      { wall: host, foot },
      AIM,
      [],
      was,
    )
    if (view === '2d' && way === 'up' && height) return expect(placed).toEqual([])
    expect(placed).toHaveLength(1)
    const over = view === '3d' ? aimed(placed[0]!) : OWN[thing]
    expect(footOf(placed[0]!) - FLOORS[storey]!).toBeCloseTo(over, 5)
  })

  // Worked on from upstairs, what is in the lower part of the wall slides along it as from below.
  test.each(
    (['door', 'window', 'painting'] as const).flatMap((thing) =>
      HEIGHTS.map(([kind, height]) => [thing, kind, height] as const),
    ),
  )('%s, slid from above low in a wall %s', async (thing, _, height) => {
    const host = wallOf('wall_to', level.id, -3, height)
    const on = { wall: host, foot: OWN[thing] }
    const low = AIM - FLOORS[upstairs.id]!
    const [slid] = await put(thing, 'slid', '3d', host, upstairs.id, on, low)
    expect(said).toBeFalsy()
    expect((slid as DoorNode).position[0]).toBeCloseTo(7, 5)
    expect((slid as DoorNode).position[1]).toBeLessThan(FLOORS[upstairs.id]! - 0.5)
  })

  // What stands or hangs in a wall as high as both storeys, by its foot over that of the wall.
  const LINE = FLOORS[upstairs.id]! - FLOORS[level.id]!
  const STOOD = {
    below: { door: 0, window: 0.9, painting: 0.9 },
    crossing: { door: LINE - 0.4, window: LINE - 0.4, painting: LINE - 0.4 },
    above: { door: LINE, window: LINE + 0.9, painting: LINE + 0.9 },
  }
  const raised = SlabNode.parse({
    id: 'slab_raised',
    parentId: level.id,
    elevation: 0.4,
    polygon: [
      [-6, -4],
      [6, -4],
      [6, -2],
      [-6, -2],
    ],
  })
  test.each(
    (['door', 'window', 'painting'] as const).flatMap((thing) =>
      (['below', 'crossing', 'above'] as const).flatMap((line) =>
        (['lower', 'upper'] as const).flatMap((plan) =>
          (['same', 'another'] as const).flatMap((to) =>
            ([[], [raised]] as AnyNode[][]).flatMap((more) =>
              (['2d', '3d'] as const).map(
                (view) =>
                  [
                    thing,
                    line,
                    plan,
                    to,
                    more.length ? 'a higher' : 'the same',
                    view,
                    more,
                  ] as const,
              ),
            ),
          ),
        ),
      ),
    ),
  )(
    '%s %s the line, moved on the %s storey to the %s wall on %s base in %s',
    async (thing, line, plan, to, _, view, more) => {
      const storey = plan === 'lower' ? level.id : upstairs.id
      const host = wallOf('wall_to', level.id, -3)
      const wall = to === 'same' ? host : wallOf('wall_from', level.id, 4, undefined, 0)
      const foot = STOOD[line][thing]
      const found = await put(thing, 'moved', view, host, storey, { wall, foot }, AIM, more)
      // What hangs on a wall leaves it in 3D only.
      const stays = thing === 'painting' && view === '2d'
      const [placed] = stays ? ofKind<DoorNode>('item' as never) : found
      const { position, height } = placed as DoorNode
      expect(position[0]).toBeCloseTo(stays && to === 'another' ? 4.7 : 7, 5)
      const now = position[1] - (thing === 'painting' ? 0 : height / 2)
      const rise = more.length ? 0.35 : 0
      const kept = view === '2d' || to === 'same'
      if (thing === 'door') {
        // It has the floor nearest to it under it, or in 3D in another wall that of the storey.
        const high = kept ? line !== 'below' : plan === 'upper'
        expect(now).toBeCloseTo(high ? LINE - rise : 0, 5)
      } else if (view === '2d') {
        // On the upper plan it is as high in the world, on the lower one as high in its wall.
        const lower = plan === 'upper' && to === 'another' && !stays ? rise : 0
        expect(now).toBeCloseTo(foot - lower, 5)
      } else expect(footOf(placed!) + rise - FLOORS[storey]!).toBeCloseTo(aimed(placed!), 5)
    },
  )

  test.each(['window', 'painting'] as const)(
    'in 3D a %s that reaches under this floor can do so in another wall',
    async (thing) => {
      const host = wallOf('wall_to', level.id, -3)
      const on = {
        wall: wallOf('wall_from', level.id, 4, undefined, 0),
        foot: STOOD.crossing[thing],
      }
      const [placed] = await put(thing, 'moved', '3d', host, upstairs.id, on, -0.1)
      expect(footOf(placed!) - FLOORS[upstairs.id]!).toBeCloseTo(
        thing === 'window' ? -0.6 : -0.1,
        5,
      )
    },
  )

  test.each(['window', 'painting'] as const)(
    'a %s that reaches under this floor is copied in plan as high as it is',
    async (thing) => {
      const wall = wallOf('wall_to', level.id, -3)
      const foot = STOOD.crossing[thing]
      const [placed] = await put(thing, 'copied', '2d', wall, upstairs.id, { wall, foot })
      expect(footOf(placed!) - FLOORS[level.id]!).toBeCloseTo(foot, 5)
    },
  )

  // It ends 0.35 m over this floor.
  test.each(
    (['door', 'window'] as const).flatMap((thing) =>
      (['new', 'moved', 'copied'] as const).map((way) => [thing, way] as const),
    ),
  )('%s, %s where the wall ends too low over this floor: refused', async (thing, way) => {
    const host = wallOf('wall_to', level.id, -3, 3)
    const on = { wall: wallFrom(upstairs.id), foot: OWN[thing] }
    expect(await put(thing, way, '3d', host, upstairs.id, on, 0.2)).toEqual([])
    expect(said).toBeTruthy()
  })
})

describe('in a house of 3 m and 4 m storeys, with ground walls as high as both', () => {
  const top = { target: upstairs.id, feature: 'top', offset: 0 }
  const bare = { ...slab, elevation: 0 }
  const raised = SlabNode.parse({
    id: 'slab_raised',
    parentId: level.id,
    elevation: 0.4,
    polygon: [
      [-6, -4],
      [6, -4],
      [6, -2],
      [-6, -2],
    ],
  })
  const wallAt = (id: string, z: number, end: number, parentId: string = level.id) =>
    WallNode.parse({ id, parentId, start: [-5, z], end: [end, z] })
  const from = wallAt('wall_from', 4, 0)
  const to = wallAt('wall_to', -3, 5)
  const above = wallAt('wall_above', -3, 5, upstairs.id)
  const windowAt = (sill: number, parentId: string = from.id) =>
    WindowNode.parse({
      id: 'window_in',
      parentId,
      ...(parentId !== level.id && { wallId: parentId }),
      height: 1,
      position: [3, sill + 0.5, 0],
    })
  const paintingAt = (foot: number) =>
    parse('item', {
      id: 'item_in',
      parentId: from.id,
      wallId: from.id,
      wallT: 0.3,
      side: 'front',
      position: [3, foot, 0.05],
      rotation: [0, 0, 0],
      asset: {
        ...chair.asset,
        id: 'painting',
        attachTo: 'wall-side',
        dimensions: [0.6, 0.8, 0.05],
      },
      surfaceBinding: { target: from.id, feature: 'a', u: 3, v: foot, offset: 0, pose: 'normal' },
    })
  /** Picked up on one storey and put in the other wall, in plan, on one: how high in the world. */
  const put = async (
    thing: AnyNode,
    copy: boolean | (() => unknown),
    on: string,
    storey = on,
    base = 0,
    steps: Step[] = [{ at: [2, 0, -3] }],
  ) => {
    const holder = thing.parentId === above.id ? above : from
    const hosted = { ...holder, children: thing.parentId === holder.id ? [thing.id] : [] }
    await carried(
      thing as Held,
      '2d',
      [() => useViewer.getState().setSelection({ levelId: storey as never }), ...steps],
      {
        ...(typeof copy === 'boolean' ? { copy } : { take: copy }),
        on,
        others: [hosted as AnyNode, to, ...(base ? [raised] : [])],
        first() {
          const { updateNode } = useScene.getState()
          updateNode(slab.id as AnyNodeId, { elevation: bare.elevation } as never)
          updateNode(level.id as AnyNodeId, { height: 3 } as never)
          updateNode(upstairs.id as AnyNodeId, { height: 4 } as never)
          for (const { id } of [from, to]) updateNode(id as AnyNodeId, { top } as never)
        },
      },
    )
    const [placed, ...more] = ofKind<WindowNode>(thing.type as 'window').filter(
      ({ parentId }) => parentId === to.id,
    )
    expect(more).toEqual([])
    return base + placed!.position[1] - (thing.type === 'item' ? 0 : 0.5)
  }

  test.each([
    ['a window', windowAt, 2.005],
    ['a window', windowAt, 2.6],
    ['a window', windowAt, 3.9],
    ['a painting', paintingAt, 2.205],
  ] as const)('%s copied on the upper plan stays as high', async (_, make, foot) => {
    expect(await put(make(foot), true, upstairs.id)).toBeCloseTo(foot, 5)
  })

  test.each([true, false])('to a wall on a higher base too (copied: %s)', async (copy) => {
    expect(await put(windowAt(3.9), copy, upstairs.id, upstairs.id, 0.4)).toBeCloseTo(3.9, 5)
    // On the ground plan it is as high in its wall as it was.
    expect(await put(windowAt(0.9), copy, level.id, level.id, 0.4)).toBeCloseTo(1.3, 5)
  })

  test.each([true, false])(
    'across storeys it is as high over the other floor (copied: %s)',
    async (copy) => {
      expect(await put(windowAt(0.9), copy, level.id, upstairs.id)).toBeCloseTo(3.9, 5)
      expect(await put(windowAt(3.9), copy, upstairs.id, level.id)).toBeCloseTo(0.9, 5)
    },
  )

  test('one pasted has no wall yet, and the height it was copied at', async () => {
    const paste = () => {
      copySelectedNodesToEditorClipboard(['window_in' as AnyNodeId])
      return pasteSelectionAndPickUp()
    }
    expect(await put(windowAt(0.9), paste, level.id, upstairs.id)).toBeCloseTo(3.9, 5)
    expect(await put(windowAt(0.9), paste, level.id)).toBeCloseTo(0.9, 5)
    // Through the floor of the storey it is copied on, too.
    expect(await put(windowAt(2.6), paste, upstairs.id)).toBeCloseTo(2.6, 5)
    expect(ofKind('window').map(({ metadata }) => metadata)).toEqual([{}, {}])
  })

  test.each([false, true])(
    'taken by someone else to another storey while in hand, it keeps the height they gave it (the storey changed after: %s)',
    async (again) => {
      const theirs = () =>
        useScene.getState().updateNode(
          'window_in' as AnyNodeId,
          {
            parentId: to.id,
            wallId: to.id,
            position: [3, 1.4, 0],
          } as never,
        )
      const steps: Step[] = [
        { at: [-1, 0, -3] },
        theirs,
        { at: [1, 0, -3] },
        ...(again ? [() => useViewer.getState().setSelection({ levelId: level.id as never })] : []),
        { at: [2, 0, -3] },
      ]
      expect(
        await put(windowAt(0.9, above.id), false, upstairs.id, upstairs.id, 0, steps),
      ).toBeCloseTo(0.9, 5)
    },
  )
})

test.each(['2d', '3d'] as const)(
  'in %s, a stair copied to a deck climbs it as it was shown to',
  async (view) => {
    const deck = parse('block', {
      id: 'block_deck',
      parentId: level.id,
      position: [3, 0, 0],
      topology: createBoxBlockTopology(2, 0.8, 2),
    })
    const flight = parse('stair-segment', { id: 'sseg_h', parentId: 'stair_h', length: 3 })
    const stair = parse('stair', {
      id: 'stair_h',
      parentId: level.id,
      position: [-3, 0, 0],
      children: [flight.id],
    }) as Held
    const { capabilities } = nodeRegistry.get('block')!
    const { surfaces } = capabilities
    const boundary = () =>
      [
        [2, -1],
        [4, -1],
        [4, 1],
        [2, 1],
      ] as [number, number][] // prettier-ignore
    Object.assign(capabilities, { surfaces: { top: { height: 0.8, boundary } } })
    try {
      const to = { copy: true, others: [deck, flight], snapping: 'lines' as const }
      await carried(stair, view, [{ at: [3, 0, -1.2] }], to)
    } finally {
      Object.assign(capabilities, { surfaces })
    }
    const [copy] = ofKind<StairNode>('stair').filter(({ id }) => id !== stair.id)
    expect(copy).toMatchObject({ destinationSurfaceId: deck.id })
    const size = { height: copy!.totalRise, stepCount: copy!.stepCount }
    expect(size.stepCount).toBeLessThan(8)
    expect(nodes()[copy!.children[0] as AnyNodeId]).toMatchObject(size)
    expect(nodes()[flight.id as AnyNodeId]).toMatchObject({ length: 3 })
  },
)

describe('a copy is put down as the same thing moved there is', () => {
  const table = BlockNode.parse({
    id: 'block_table',
    parentId: level.id,
    position: [3, 0, 0],
    topology: createBoxBlockTopology(2, 1, 2),
  })
  const onTable = { over: table, at: [3, 1, 0] as At, normal: [0, 1, 0] as At }
  const onSlab = { over: slab, at: [1, 0.05, -1] as At, normal: [0, 1, 0] as At }
  const bare = { at: [8, 0, 8] as At }
  const byWall = { over: { ...slab, id: 'wall_h' } as AnyNode, at: [1, 1, 1.9] as At }
  const kinds = {
    item: chair,
    column: ColumnNode.parse({ id: 'column_h', parentId: level.id }) as Held,
    lift: ElevatorNode.parse({
      id: 'elevator_h',
      parentId: 'building_h',
      fromLevelId: level.id,
      toLevelId: upstairs.id,
      defaultLevelId: level.id,
    }) as Held,
  }
  const places = { 'a table': onTable, 'the slab': onSlab, 'bare ground': bare, 'a wall': byWall }
  for (const [name, thing] of Object.entries(kinds))
    for (const [from, first] of Object.entries(places))
      for (const [to, then] of Object.entries(places).filter(([to]) => to !== from))
        test(`${name}, from ${from} to ${to}`, async () => {
          const stood = (await carried(thing, '3d', [first], { others: [table] }))[
            thing.id as AnyNodeId
          ] as Held
          const said = ({ id: _, metadata: __, ...rest }: Held) => JSON.parse(JSON.stringify(rest))
          const goes = (how: object) => carried(stood, '3d', [then], { others: [table], ...how })
          const moved = (await goes({}))[thing.id as AnyNodeId] as Held
          const copy = ofKind(thing.type, await goes({ copy: true })).find(
            ({ id }) => id !== thing.id,
          ) as Held | undefined
          // A column finds no room on the table, moved or copied.
          expect(!copy).toBe(name === 'column' && to === 'a table')
          expect(said(copy ?? stood)).toEqual(said(moved))
        })
})

test.each([
  ['Move', {}],
  ['Duplicate', { copy: true }],
])('in plan, %s and a tap put it down where the tap was', async (_, how) => {
  await carried(chair, '2d', [{ at: [2, 0, 1], tap: true }], how)
  const chairs = ofKind('item')
  expect(chairs).toHaveLength('copy' in how ? 2 : 1)
  expect((chairs.at(-1) as unknown as Held).position).toEqual([2, expect.any(Number), 1])
})

let camera: Camera
function Look({ from, at }: { from: At; at: At }) {
  const three = useThree()
  camera = three.camera
  camera.position.set(...from)
  camera.lookAt(...at)
  camera.updateMatrixWorld()
  return null
}
const seenAt = (point: Vector3) => {
  const { x, y } = point.clone().project(camera)
  return { clientX: (x + 1) * 500, clientY: (1 - y) * 500 }
}
const onPage = (type: string, at: object) =>
  act(async () => {
    window.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { button: 0, ...at }))
  })

test('the length handle of a downspout that hangs on its gutter lengthens it', async () => {
  const { roof, segment, gutter, downspout } = drained(stage.level.id)
  Object.assign(window, { requestAnimationFrame, cancelAnimationFrame })
  stage.seed([roof, segment, gutter, downspout])
  stage.select(downspout)
  const renderer = await mountCompiled(
    <>
      <stage.Scene />
      <NodeArrowHandles />
      <Look at={[-2, 2, 3]} from={[-2, 2, 14]} />
    </>,
  )
  try {
    await settle(renderer)
    const where = (entry: { instance: Object3D }) => entry.instance.getWorldPosition(new Vector3())
    // The lowest: the arrows that slide it along the run are at its top.
    const handle = renderer.scene
      .findAll(({ props }) => typeof props.onPointerDown === 'function' && !!props.userData)
      .sort((a, b) => where(a as never).y - where(b as never).y)[0]!
    const from = where(handle as never)
    await renderer.fireEvent(handle, 'pointerDown', {
      button: 0,
      object: handle.instance,
      point: from,
      nativeEvent: {
        ...seenAt(from),
        button: 0,
        stopPropagation() {},
        stopImmediatePropagation() {},
      },
      stopPropagation() {},
    })
    const to = seenAt(from.clone().add(new Vector3(0, -0.5, 0)))
    await onPage('pointermove', to)
    await settle(renderer, 1)
    await onPage('pointerup', to)
    const after = nodes()[downspout.id] as DownspoutNode
    expect(after.length).toBeCloseTo(1.5, 1)
    expect(after.links).toEqual(downspout.links)
  } finally {
    await renderer.unmount()
  }
})

/** Takes `node` by its body with the key down that says so, and carries it through `steps`. */
async function dragBody(node: AnyNode, from: At, steps: { at: At; px?: number; up?: true }[]) {
  stage.select(node)
  useEditor.setState({ phase: 'building' })
  const renderer = await mountCompiled(
    <>
      <stage.Scene />
      <SelectionManager />
    </>,
  )
  const previous = globalThis.PointerEvent
  globalThis.PointerEvent = class extends Event {
    constructor(type: string, { target: _, ...init }: Record<string, unknown> = {}) {
      super(type)
      for (const key of ['button', 'buttons', 'pointerId', 'clientX', 'clientY', 'metaKey'])
        Object.assign(this, { [key]: init[key] })
    }
  } as unknown as typeof PointerEvent
  const canvas = new EventTarget()
  let at = from
  const native = (type: string, step: { at: At; px?: number; up?: true }, buttons = 1) => {
    at = step.at
    const event = Object.assign(new Event(type), {
      button: 0,
      buttons,
      pointerId: 1,
      clientX: 100 + at[0] * 100,
      clientY: 500 + (step.px ?? 0),
      metaKey: !step.up,
    })
    Object.defineProperty(event, 'target', { value: canvas })
    return event
  }
  const seen = (event: Event) => ({
    position: at,
    localPosition: at,
    localRay: { origin: [at[0], at[1] + 10, at[2]], direction: [0, -1, 0] },
    localFrameId: level.id,
    nativeEvent: {
      nativeEvent: event,
      ray: new Ray(new Vector3(at[0], at[1] + 10, at[2]), new Vector3(0, -1, 0)),
      ...Object.fromEntries(
        ['button', 'pointerId', 'clientX', 'clientY'].map((key) => [
          key,
          (event as unknown as Record<string, unknown>)[key],
        ]),
      ),
    },
    stopPropagation() {},
  })
  canvas.addEventListener('pointermove', (event) => emitter.emit('grid:move', seen(event) as never))
  try {
    await settle(renderer)
    await act(async () =>
      emitter.emit(
        `${node.type}:pointerdown` as never,
        { ...seen(native('pointerdown', { at: from })), node } as never,
      ),
    )
    for (const [i, step] of steps.entries()) {
      const event = native('pointermove', step)
      // The page hears of all of them, the canvas once the tool is there.
      await act(async () => window.dispatchEvent(event))
      if (i) await act(async () => canvas.dispatchEvent(native('pointermove', step)))
      await settle(renderer)
    }
    expect(getMovingNode()?.id).toBe(node.id)
    await act(async () => window.dispatchEvent(native('pointerup', steps.at(-1)!, 0)))
    await settle(renderer)
    expect(getMovingNode()).toBeNull()
  } finally {
    globalThis.PointerEvent = previous
    await renderer.unmount()
  }
  return nodes()[node.id as AnyNodeId]!
}

for (const kind of ['duct-fitting', 'pipe-fitting'])
  test(`a ${kind} dragged by its body goes along; pressed again on the way, the key lifts it`, async () => {
    const node = parse(kind, { id: `${kind}_d`, parentId: stage.level.id, position: [0, 1, 0] })
    stage.seed([node])
    useEditor.getState().setSnappingMode('item', 'off')
    const along = { at: [2, 1, 1] as At, px: 40 }
    expect(await dragBody(node, [0, 1, 0], [{ at: [0.5, 1, 0] }, along])).toMatchObject({
      position: [2, 1, 1],
    })
    stage.seed([node])
    const up = { ...along, px: 40 - TUNING.run.risePxPerMetre }
    const lifted = await dragBody(
      node,
      [0, 1, 0],
      [{ at: [0.5, 1, 0] }, { ...along, up: true }, along, up],
    )
    expect(lifted).toMatchObject({ position: [2, 2, 1] })
  })

test('a kind that stores an outline and says where it goes is moved by its body', async () => {
  const kind = 'plugin:patch'
  const { schema } = nodeRegistry.get('pipe-segment')!
  registerNode({
    kind,
    schemaVersion: 1,
    schema: (schema as unknown as { safeExtend: typeof schema.extend }).safeExtend({
      id: objectId(kind),
      type: nodeType(kind),
      polygon: (nodeRegistry.get('ceiling')!.schema.shape as unknown as Record<string, never>)
        .polygon,
    }),
    category: 'site',
    defaults: () => ({}),
    capabilities: { selectable: { hitVolume: 'bbox' } },
    placement: { goesOn: [{ facing: 'up', takes: 'load' }], pose: 'vertical', parent: 'level' },
  } as never)
  const polygon = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ]
  const node = parse(kind, {
    parentId: stage.level.id,
    polygon,
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  })
  stage.seed([node])
  useEditor.getState().setSnappingMode('item', 'off')
  const after = await dragBody(node, [0.5, 0, 0.5], [{ at: [1.5, 0, 0.5] }, { at: [2.5, 0, 1.5] }])
  expect((after as unknown as { polygon: number[][] }).polygon).toEqual(
    polygon.map(([x, z]) => [x! + 2, z! + 1]),
  )
})
