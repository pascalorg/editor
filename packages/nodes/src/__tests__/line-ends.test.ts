import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BeamNode,
  clearSceneHistory,
  createSceneApi,
  FenceGateNode,
  FenceNode,
  GROUND_SUPPORT_ID,
  initializeWallLayout,
  LevelNode,
  nodeRegistry,
  registerNode,
  SlabNode,
  spatialGridManager,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  drawingSnapTargets,
  editByHand,
  isMagneticSnapActive,
  snapDrawnPoint,
  useAlignmentGuides,
  useEditor,
  useFloorplanMode,
  useHandleReadout,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import {
  createDrawingFamilyController,
  type DrawingDefinition,
} from '../../../editor/src/lib/drawing-family'
import { joinedEndSnapper } from '../../../editor/src/lib/joined-end-snap'
import { beamDefinition } from '../beam/definition'
import { fenceDefinition } from '../fence/definition'
import { fenceGateDefinition } from '../fence-feature/definition'
import { slabDefinition } from '../slab/definition'
import { wallDefinition } from '../wall/definition'
import { planHandleDrag } from './plan-handle-drag'

type Point = [number, number]
const LEVEL = 'level_ends'
const saved = { scene: useScene.getState(), editor: useEditor.getState() }
let restore: () => void

const snapping = (mode: 'grid' | 'lines' | 'angles' | 'off') =>
  useEditor.setState(({ snappingModeByContext: modes }) => ({
    gridSnapStep: 0.5,
    snappingModeByContext: Object.fromEntries(
      Object.keys(modes).map((key) => [key, mode]),
    ) as typeof modes,
  }))
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  for (const def of [
    beamDefinition,
    fenceDefinition,
    fenceGateDefinition,
    slabDefinition,
    wallDefinition,
  ])
    registerNode(def as never)
  snapping('off')
})
afterEach(() => {
  useScene.document.transient.clearAll()
  useLiveNodeOverrides.getState().clearAll()
  useInteractionScope.getState().end()
  spatialGridManager.clear()
  restore()
  useScene.setState(saved.scene)
  useEditor.setState(saved.editor)
})

const line = { parentId: LEVEL }
const fence = (id: string, start: Point, end: Point, data = {}) =>
  FenceNode.parse({ ...line, id: `fence_${id}`, start, end, ...data })
const wall = (id: string, start: Point, end: Point, data = {}) =>
  WallNode.parse({ ...line, id: `wall_${id}`, start, end, thickness: 0.2, ...data })
const now = <T extends AnyNode = FenceNode>(id: string) =>
  useScene.getState().nodes[id as AnyNodeId] as T
const steps = () => useScene.temporal.getState().pastStates.length
const notes = () => useHandleReadout.getState().items.map(({ text }) => text)

function seed(...nodes: AnyNode[]) {
  initializeWallLayout(nodes.filter((node): node is WallNode => node.type === 'wall'))
  const levels = [LEVEL, 'level_other'].map((id) =>
    LevelNode.parse({
      id,
      children: nodes.filter(({ parentId }) => parentId === id).map(({ id }) => id),
    }),
  )
  useScene.setState({
    nodes: Object.fromEntries([...levels, ...nodes].map((node) => [node.id, node])),
    rootNodeIds: levels.map(({ id }) => id),
    readOnly: false,
  } as never)
  for (const node of nodes)
    if (node.type === 'slab') spatialGridManager.handleNodeCreated(node, LEVEL)
  clearSceneHistory()
}
function drop(id: string, field: string, from: Point, to: Point, alt = false) {
  const drag = planHandleDrag(id, field, from)
  drag.move(to, alt)
  drag.release()
}
const near = (point: readonly number[], to: readonly number[]) =>
  point.forEach((value, i) => {
    expect(value).toBeCloseTo(to[i]!, 6)
  })

describe('a fence end lands where one would be drawn', () => {
  const beside = () => [
    fence('a', [-2, 0], [1.5, 0]),
    fence('c', [2, -1.2], [5, -1.2]),
    fence('bent', [0, 3], [4, 3], { curveOffset: 1 }),
    wall('w', [-4, 6], [4, 6]),
  ]
  const places: Point[] = [
    [2.05, -1.12],
    [1.97, -1.27],
    [3.1, -1.1],
    [2.03, 2.05],
    [2.4, 5.8],
    [2.4, 0.2],
  ]
  test.each(['grid', 'lines', 'angles', 'off'] as const)('with snapping on %s', (mode) => {
    snapping(mode)
    for (const place of places) {
      seed(...beside().slice(1))
      useEditor.setState({ mode: 'build', tool: 'fence' })
      useViewer.setState({ selection: { ...useViewer.getState().selection, levelId: LEVEL } })
      const drawn = snapDrawnPoint(place, [-2, 0])
      useEditor.setState({ mode: 'select', tool: null })
      seed(...beside())
      drop('fence_a', 'end', [1.5, 0], place)
      near(now('fence_a').end, drawn)
    }
  })

  test('near the end of another fence it joins that fence, and follows it from then on', () => {
    snapping('lines')
    seed(...beside())
    drop('fence_a', 'end', [1.5, 0], [2.05, -1.12])
    expect(now('fence_a').end).toEqual([2, -1.2])
    drop('fence_c', 'start', [2, -1.2], [2.6, -0.4])
    expect(now('fence_a').end).toEqual(now('fence_c').start)
  })

  test('and so does a wall at the end of another wall', () => {
    snapping('lines')
    seed(wall('a', [-13, 0], [-9, 0]), wall('b', [-7, 1], [-7, 4]))
    drop('wall_a', 'end', [-9, 0], [-7.02, 0.98])
    expect(now<WallNode>('wall_a').end).toEqual([-7, 1])
    drop('wall_b', 'start', [-7, 1], [-6, 0.4])
    expect(now<WallNode>('wall_b').start).toEqual([-6, 0.4])
    expect(now<WallNode>('wall_a').end).toEqual([-6, 0.4])
  })

  test('but not at the end of a hidden one, which then stays where it is', () => {
    snapping('grid')
    const hidden = wall('b', [-7, 1], [-7, 4], { visible: false })
    seed(wall('a', [-13, 0], [-9, 0]), hidden)
    drop('wall_a', 'end', [-9, 0], [-7.02, 0.98])
    expect(now<WallNode>('wall_a').end).toEqual([-7, 1])
    drop('wall_a', 'end', [-7, 1], [-6, 0.4])
    expect(now<WallNode>('wall_a').end).toEqual([-6, 0.5])
    expect(now<WallNode>('wall_b').start).toEqual([-7, 1])
  })

  test('beside a wall the grid holds, and so does the 15° ray', () => {
    snapping('grid')
    seed(...beside())
    drop('fence_a', 'end', [1.5, 0], [2.4, 5.8])
    near(now('fence_a').end, [2.5, 6])
    snapping('angles')
    seed(...beside())
    drop('fence_a', 'end', [1.5, 0], [2.4, 5.8])
    const [x, z] = now('fence_a').end
    const turn = Math.atan2(z, x + 2) / (Math.PI / 12)
    expect(turn).toBeCloseTo(Math.round(turn), 6)
  })
})

describe('what a fence stands on', () => {
  const deck = (id: string, elevation: number) =>
    SlabNode.parse({
      ...line,
      id: `slab_${id}`,
      elevation,
      polygon: [
        [-6, -6],
        [6, -6],
        [6, 6],
        [-6, 6],
      ],
    })
  test.each([GROUND_SUPPORT_ID, 'slab_low'])('stays %s when it is reshaped by hand', (support) => {
    const under = () => [
      deck('low', 0.4),
      deck('high', 1.2),
      fence('a', [-2, 0], [2, 0], { supportSlabId: support }),
    ]
    seed(...under())
    editByHand([{ id: 'fence_a' as AnyNodeId, data: { end: [3, 0] } as never }])
    expect(now('fence_a').end).toEqual([3, 0])
    expect(now('fence_a').supportSlabId).toBe(support)
    seed(...under())
    drop('fence_a', 'end', [2, 0], [3, 1])
    expect(now('fence_a').end).toEqual([3, 1])
    expect(now('fence_a').supportSlabId).toBe(support)
  })
})

describe('the fences at a dragged end', () => {
  const corner = (data = {}) => [fence('a', [-2, 0], [2, 0]), fence('b', [2, 0], [2, 3], data)]
  test('come along when they are hidden', () => {
    seed(...corner({ visible: false }))
    drop('fence_a', 'end', [2, 0], [3, 1])
    expect(now('fence_b').start).toEqual([3, 1])
  })

  test('a closed loop comes along', () => {
    const loop: Point[] = [
      [2, 0],
      [4, 1],
      [4, -1],
      [2, 0],
    ]
    seed(fence('a', [-2, 0], [2, 0]), fence('loop', [2, 0], [2, 0], { path: loop }))
    drop('fence_a', 'end', [2, 0], [3, 1])
    expect(now('fence_a').end).toEqual([3, 1])
    expect(now('fence_loop').path).toEqual([[3, 1], ...loop.slice(1, 3), [3, 1]])
  })

  test('the length and the angle to them show, and whether they follow', () => {
    seed(...corner())
    const drag = planHandleDrag('fence_a', 'start', [-2, 0])
    drag.move([-3, 0])
    expect(notes()[0]).toContain('5')
    expect(notes()).toContain('90°')
    drag.escape()
    const joined = planHandleDrag('fence_a', 'end', [2, 0])
    joined.move([3, 0])
    expect(notes()).toContain('Alt to detach')
    joined.move([3, 0], true)
    expect(notes()).toContain('Detaching corner')
    joined.escape()
  })

  test('drawn onto its other end, a fence stays as it was', () => {
    seed(...corner())
    drop('fence_a', 'end', [2, 0], [-2, 0])
    expect(now('fence_a').end).toEqual([2, 0])
    expect(steps()).toBe(0)
  })
})

test.each([
  ['fence', fence],
  ['wall', wall],
] as const)('a %s end someone else changed the corner of is let go, and says why', (kind, make) => {
  seed(make('a', [0, 0], [4, 0]), make('b', [4, 0], [4, 3]))
  const drag = planHandleDrag(`${kind}_a`, 'end', [4, 0])
  drag.move([5, 0.5])
  useScene.document.transact({ origin: 'remote', history: 'ignore' }, (tx) =>
    tx.updateNodes([
      ...(kind === 'wall' ? [{ id: `${kind}_a` as AnyNodeId, data: { links: [] } }] : []),
      {
        id: `${kind}_b` as AnyNodeId,
        data: { start: [3, 0], ...(kind === 'wall' && { links: [] }) } as never,
      },
    ]),
  )
  drag.release()
  expect(now(`${kind}_a`).end).toEqual([4, 0])
  expect(useFloorplanMode.getState().notice?.message).toContain('Someone else')
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
  drop(`${kind}_a`, 'end', [4, 0], [5, 0.5])
  expect(now(`${kind}_a`).end).toEqual([5, 0.5])
  expect(now(`${kind}_b`).start).toEqual([3, 0])
})

test('a gate keeps its place, or the fence does not go there', () => {
  seed(
    fence('a', [-2, 0], [2, 0], { children: ['fence-gate_g'] }),
    FenceGateNode.parse({ id: 'fence-gate_g', parentId: 'fence_a', center: 3, width: 1 }),
  )
  drop('fence_a', 'end', [2, 0], [0.5, 0])
  expect(now<FenceGateNode>('fence-gate_g').center).toBeCloseTo(1.95)
  expect(steps()).toBe(1)
  drop('fence_a', 'end', [0.5, 0], [-1.5, 0])
  expect(now('fence_a').end).toEqual([0.5, 0])
})

test('a beam keeps its ends its own', () => {
  const beam = (id: string, start: Point, end: Point) =>
    BeamNode.parse({ ...line, id: `beam_${id}`, start, end })
  seed(beam('a', [0, 0], [4, 0]), beam('b', [4, 0], [4, 3]))
  drop('beam_a', 'end', [4, 0], [5, 1])
  expect(now<BeamNode>('beam_a').end).toEqual([5, 1])
  expect(now<BeamNode>('beam_b').start).toEqual([4, 0])
  expect(notes()).toEqual([])
})

test('no two handles of a fence share a place', () => {
  seed(fence('a', [0, 0], [4, 0]))
  const scene = createSceneApi(useScene)
  const node = now('fence_a')
  const places = (nodeRegistry.forNode(node)!.handles as (n: AnyNode, s: unknown) => any[])(
    node,
    scene,
  ).flatMap((handle) =>
    handle.visible?.(node, scene) === false ? [] : [handle.placement.position(node, scene)],
  ) as number[][]
  expect(places.length).toBeGreaterThan(5)
  for (const [index, place] of places.entries())
    for (const other of places.slice(index + 1))
      expect(Math.hypot(...place.map((value, axis) => value - other[axis]!))).toBeGreaterThan(0.12)
})

describe('what an end catches', () => {
  const lined = () => useAlignmentGuides.getState().guides.length

  const lines = [
    ['fence', fence],
    ['wall', wall],
    [
      'beam',
      (id: string, start: Point, end: Point) =>
        BeamNode.parse({ ...line, id: `beam_${id}`, start, end }),
    ],
  ] as const
  /** Where a line of each kind drawn from the middle of the storey ends, by its own tool. */
  const drawnEnd: Record<string, (to: Point, alt: boolean) => readonly number[]> = {
    fence: (to, alt) => (alt ? to : snapDrawnPoint(to, [0, 0])),
    wall: (raw, alt) =>
      joinedEndSnapper('wall', LEVEL)({ raw, points: [[0, 0]], alt, directed: true }).point,
    beam: (to, alt) => {
      const drawing = createDrawingFamilyController({
        node: BeamNode.parse({ ...line, id: 'beam_drawn', start: [0, 0], end: [1, 0] }),
        definition: beamDefinition.placement as DrawingDefinition,
        onPreview() {},
      })
      const at = ([x, z]: Point) => ({
        point: [x, 0, z] as [number, number, number],
        gridStep: 0,
        magnetic: isMagneticSnapActive(),
        alt,
        targets: drawingSnapTargets(LEVEL),
      })
      drawing.click(at([0, 0]))
      drawing.move(at(to))
      const [x, , z] = drawing.preview()!.cursor!
      drawing.cancel()
      return [x, z]
    },
  }
  /** Where the end of a line of a kind lands, dragged and drawn. */
  const landings = (kind: string, make: (typeof lines)[number][1], to: Point, alt = false) => {
    // Another of its kind, two that cross, and a wall.
    const others = [
      make('other', [4, 2], [8, 2]),
      make('across', [5, 6], [9, 10]),
      make('back', [5, 10], [9, 6]),
      wall('w', [-6, -4], [8, -4]),
    ]
    seed(make('a', [0, 0], [2, 0]), ...others)
    drop(`${kind}_a`, 'end', [2, 0], to, alt)
    const dragged = now(`${kind}_a`).end
    seed(...others)
    useEditor.setState({ mode: 'build', tool: kind })
    useViewer.setState({ selection: { ...useViewer.getState().selection, levelId: LEVEL } })
    const drawn = drawnEnd[kind]!(to, alt)
    useEditor.setState({ mode: 'select', tool: null })
    return [dragged, drawn]
  }

  test.each(lines)(
    'off means off for a %s: no side, middle, crossing or structure',
    (kind, make) => {
      for (const to of [
        [6, 2.03],
        [6.7, 2.04],
        [7.03, 8.02],
        [2, -3.95],
        [8.03, -4.02],
      ] as Point[])
        if (kind !== 'wall' || to[0] !== 8.03)
          for (const at of landings(kind, make, to)) near(at, to)
    },
  )

  test.each(lines)('off, a %s still joins an end 5 cm away, unless Alt frees it', (kind, make) => {
    for (const at of landings(kind, make, [4.03, 2.03])) near(at, [4, 2])
    for (const at of landings(kind, make, [4.03, 2.03], true)) near(at, [4.03, 2.03])
    for (const at of landings(kind, make, [4.05, 2.04])) near(at, [4.05, 2.04])
  })

  test.each(['grid', 'angles'] as const)(
    'on %s a fence keeps off what a wall keeps off',
    (mode) => {
      snapping(mode)
      const deck = SlabNode.parse({
        ...line,
        id: 'slab_deck',
        polygon: [
          [3, 5],
          [9, 5],
          [9, 9],
          [3, 9],
        ],
      })
      const end = (kind: string, make: typeof fence | typeof wall, to: Point) => {
        seed(
          make('a', [0, 0], [2, 0], { thickness: 0.08 }),
          make('b', [3, 2], [9, 2], { thickness: 0.08 }),
          deck,
        )
        drop(`${kind}_a`, 'end', [2, 0], to)
        return now(`${kind}_a`).end
      }
      for (const to of [
        [6.1, 2.06],
        [6.1, 2.2],
        [6.1, 4.92],
        [6.1, 4.8],
      ] as Point[])
        near(end('fence', fence, to), end('wall', wall, to))
    },
  )

  test.each([
    ['fence', fence],
    ['wall', wall],
  ] as const)('nothing hidden or on another storey: a %s', (kind, make) => {
    snapping('lines')
    seed(
      make('a', [0, 0], [4, 0]),
      make('hidden', [5, 1], [8, 1], { visible: false }),
      make('below', [5.03, 2], [8, 2], { parentId: 'level_other' }),
    )
    drop(`${kind}_a`, 'end', [4, 0], [5.06, 1.06])
    expect(now(`${kind}_a`).end).toEqual([5.06, 1.06])
    expect(lined()).toBe(0)
  })

  test('along the side of a wall it still stops level with a corner', () => {
    snapping('lines')
    seed(wall('a', [0, 0], [4, 0]), wall('host', [-6, 4], [12, 4]), wall('far', [6, 8], [6, 11]))
    drop('wall_a', 'end', [4, 0], [6.01, 3.9])
    near(now<WallNode>('wall_a').end, [6, 4])
  })

  test('no line is left on screen once Alt is held', () => {
    snapping('lines')
    seed(fence('a', [0, 0], [4, 0]), fence('b', [6, 3], [9, 3]))
    const drag = planHandleDrag('fence_a', 'end', [4, 0])
    drag.move([6.03, 1])
    expect(lined()).toBeGreaterThan(0)
    drag.move([6.03, 1], true)
    expect(lined()).toBe(0)
    drag.escape()
  })

  test('is gathered once: a move of the pointer reads no storey again', () => {
    snapping('lines')
    seed(fence('a', [0, 0], [4, 0]), fence('b', [4, 0], [4, 3]), wall('w', [8, 0], [8, 4]))
    const drag = planHandleDrag('fence_a', 'end', [4, 0])
    drag.move([5, 1])
    const reads = spyOn(useScene.document, 'byParent')
    for (const x of [5.2, 5.4, 5.6]) drag.move([x, 1])
    expect(reads).toHaveBeenCalledTimes(0)
    reads.mockRestore()
    drag.escape()
  })
})

describe('where nothing would be left of a line', () => {
  test('the drag stays at the last place it could go, still joined', () => {
    seed(fence('a', [-2, 0], [2, 0]), fence('b', [2, 0], [2, 3]))
    const drag = planHandleDrag('fence_a', 'end', [2, 0])
    drag.move([2, 2])
    drag.move([2, 3])
    drag.release()
    expect(now('fence_a').end).toEqual([2, 2])
    expect(now('fence_b').start).toEqual([2, 2])
  })

  test.each([
    ['moves the fence that came along', { start: [10, 0], end: [10, 3] }, [10, 0]],
    ['takes that fence away', null, undefined],
  ] as const)('someone else %s: the release writes over nothing of theirs', (_, theirs, start) => {
    seed(fence('a', [0, 0], [4, 0]), fence('b', [4, 0], [4, 3]))
    const drag = planHandleDrag('fence_a', 'end', [4, 0])
    drag.move([4, 2])
    drag.move([0, 0])
    if (theirs) useScene.getState().updateNode('fence_b' as AnyNodeId, theirs as never)
    else useScene.getState().deleteNode('fence_b' as AnyNodeId)
    drag.release()
    expect(now('fence_b')?.start).toEqual(start as never)
    expect(now('fence_a').end).toEqual([4, 0])
  })

  test('nothing asks for another release when there is nothing left to place', () => {
    seed(fence('a', [0, 0], [4, 0]), fence('b', [4, 0], [4, 3]))
    const drag = planHandleDrag('fence_a', 'end', [4, 0])
    drag.move([4, 2])
    drag.move([0, 0])
    useScene.getState().updateNode('fence_b' as AnyNodeId, { end: [4, 2] } as never)
    drag.release()
    expect(usePlacementPreview.getState().reason ?? null).toBeNull()
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
    expect(now('fence_a').end).toEqual([4, 0])
    expect(now('fence_b').start).toEqual([4, 0])
  })

  test('a wall says why it may not go there, and nothing changes', () => {
    seed(wall('a', [-2, 0], [2, 0]), wall('b', [2, 0], [2, 3]))
    const drag = planHandleDrag('wall_a', 'end', [2, 0])
    drag.move([2, 3])
    expect(usePlacementPreview.getState().reason).toContain('disappear')
    drag.release()
    expect(steps()).toBe(0)
  })

  test('a curve of two points keeps its length', () => {
    const path: Point[] = [
      [0, 0],
      [4, 0],
    ]
    seed(fence('a', [0, 0], [4, 0], { path }))
    const drag = planHandleDrag('fence_a', 'path.1', [4, 0])
    drag.move([1, 0])
    drag.move([0, 0])
    drag.release()
    expect(now('fence_a').path).toEqual([
      [0, 0],
      [1, 0],
    ])
  })
})

test('the angle shows to whatever line an end meets', () => {
  const angles = (...others: AnyNode[]) => {
    seed(fence('a', [0, 0], [4, 0]), ...others)
    const drag = planHandleDrag('fence_a', 'end', [4, 0])
    drag.move([4, 0.001], true)
    const shown = notes().filter((text) => text.includes('°'))
    drag.escape()
    return shown
  }
  expect(angles(wall('w', [4, -2], [4, 3]))).toEqual(['90°'])
  const path: Point[] = [
    [0, 0],
    [0, 3],
    [2, 5],
  ]
  expect(angles(fence('b', [0, 0], [2, 5], { path }))).toHaveLength(1)
})
