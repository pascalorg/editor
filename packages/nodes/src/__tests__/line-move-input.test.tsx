import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  DuctSegmentNode,
  emitter,
  FenceGateNode,
  FenceNode,
  fenceWithFeatures,
  getPipeTrapPorts,
  HedgeNode,
  LevelNode,
  LinesetNode,
  LiquidLineNode,
  nodeRegistry,
  PipeFittingNode,
  PipeSegmentNode,
  PipeTrapNode,
  registerNode,
  resolveFenceFeatures,
  sceneRegistry,
  TUNING,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  duplicateNodeAndPickUp,
  getMovingNode,
  MoveTool,
  sceneLayout,
  useEditor,
  useHandleReadout,
  useInteractionScope,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { Group } from 'three'
import { FloorplanRegisteredToolLayer } from '../../../editor/src/components/editor-2d/floorplan-registered-tool-layer'
import { duplicateNodesToLevel } from '../../../editor/src/lib/scene-clipboard'
import { builtinPlugin } from '../index'
import { pipeGrade } from '../pipe-segment/slope'
import { linkedPortFixture } from './linked-ports'
import { click as clickOn } from './press-click'

// Ducts, pipes and fences picked up with Move, in both views: one mover, their own grip's.

type Point = [number, number, number]
const building = BuildingNode.parse({ id: 'building_l' })
const level = LevelNode.parse({ id: 'level_l', parentId: building.id, level: 0, height: 3 })
const VIEWS = ['3d', '2d'] as const

let mounted: { unmount(): Promise<void> } | null = null
let restore: () => void
let globals: PropertyDescriptorMap
let previous: {
  editor: ReturnType<typeof useEditor.getState>
  viewer: ReturnType<typeof useViewer.getState>
  scene: ReturnType<typeof useScene.getState>
}

beforeEach(() => {
  previous = {
    editor: useEditor.getState(),
    viewer: useViewer.getState(),
    scene: useScene.getState(),
  }
  globals = Object.fromEntries(
    ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame', 'Element'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ]),
  )
  globalThis.Element = class {
    closest() {
      return useEditor.getState().isFloorplanHovered ? this : null
    }
  } as never
  globalThis.window = Object.assign(new EventTarget(), {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
  }) as unknown as Window & typeof globalThis
  globalThis.document = { body: { style: {} } } as unknown as Document
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes) registerNode(definition as never)
})

afterEach(async () => {
  await mounted?.unmount()
  mounted = null
  sceneRegistry.nodes.delete(level.id)
  restore()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  useInteractionScope.getState().end()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  for (const [key, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

type Snap = 'off' | 'grid' | 'lines'

function scene(content: AnyNode[], snap: Snap = 'off') {
  const nodes = [building, level, ...content]
  const byParent = (id: string) => nodes.filter((node) => node.parentId === id).map(({ id }) => id)
  const graph = Object.fromEntries(
    nodes.map((node) => [
      node.id,
      'children' in node ? { ...node, children: byParent(node.id) } : node,
    ]),
  ) as Record<string, AnyNode>
  useScene.getState().setScene(linkedPortFixture(graph) as never, [building.id])
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  const modes = useEditor.getState().snappingModeByContext
  useEditor.setState({
    mode: 'select',
    tool: null,
    phase: 'structure',
    workspaceMode: 'edit',
    gridSnapStep: 0.5,
    placementDragMode: false,
    snappingModeByContext: Object.fromEntries(Object.keys(modes).map((key) => [key, snap])),
    toolDefaults: {},
  } as never)
}

function Keyboard() {
  useKeyboard()
  return null
}
const key = (value: string, type = 'keydown') =>
  act(async () =>
    window.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { key: value })),
  )
const event = (x: number, z: number, extra = {}, ray?: { origin: Point; direction: Point }) =>
  ({
    position: [x, 0, z],
    localPosition: [x, 0, z],
    localRay: ray,
    nativeEvent: {
      altKey: false,
      target: new Element(),
      stopPropagation() {},
      ...extra,
    },
  }) as never
const move = (x: number, z: number, extra = {}, ray?: { origin: Point; direction: Point }) =>
  act(async () => emitter.emit('grid:move', event(x, z, extra, ray)))
const click = (x: number, z: number, extra = {}, ray?: { origin: Point; direction: Point }) =>
  act(async () => clickOn('grid:click', event(x, z, extra, ray)))

async function mount(view: (typeof VIEWS)[number]) {
  useEditor.setState({
    isFloorplanHovered: view === '2d',
    viewLayouts: { edit: sceneLayout(view) },
  } as never)
  await act(async () => {
    mounted = await create(
      <>
        <Keyboard />
        {view === '3d' ? <MoveTool /> : <FloorplanRegisteredToolLayer />}
      </>,
    )
  })
}
/** Move pressed on a node, the pointer then coming in at its middle. */
async function pickUp(id: string, view: (typeof VIEWS)[number], [x, z]: [number, number]) {
  useEditor.getState().setMovingNode(useScene.getState().nodes[id as AnyNodeId]! as never)
  await mount(view)
  // The click that pressed the button is not the one that puts it down.
  await new Promise((resolve) => setTimeout(resolve, 160))
  await move(x, z)
}

const steps = () => useScene.temporal.getState().pastStates.length
const now = <T extends AnyNode>(id: string) => useScene.getState().nodes[id as AnyNodeId] as T
const all = () => structuredClone(useScene.getState().nodes) as Record<string, AnyNode>
const shown = (id: string) => useLiveNodeOverrides.getState().get(id as AnyNodeId) as never
const clean = () => {
  expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  expect(useLiveTransforms.getState().transforms.size).toBe(0)
  expect(useHandleReadout.getState().drafts).toEqual([])
}
function near(actual: readonly number[] | undefined, expected: readonly number[]) {
  expect(actual).toHaveLength(expected.length)
  for (const [axis, value] of expected.entries()) expect(actual![axis]).toBeCloseTo(value, 6)
}

/** Put down at a place: what was shown is what is stored, in one step that undo takes back. */
async function putDown(id: string, x: number, z: number, extra = {}) {
  const before = all()
  await move(x, z, extra)
  const live = structuredClone(shown(id)) as Record<string, unknown>
  await click(x, z, extra)
  expect(getMovingNode()).toBeNull()
  for (const field of ['start', 'end', 'path'])
    if (live?.[field]) expect(now(id)).toHaveProperty(field, live[field])
  expect(steps()).toBe(1)
  clean()
  const after = all()
  useScene.temporal.getState().undo()
  expect(all()).toEqual(before)
  useScene.temporal.getState().redo()
  expect(all()).toEqual(after)
}

async function cancelled(id: string, x: number, z: number) {
  const before = all()
  await move(x, z)
  expect(shown(id)).toBeDefined()
  await act(async () => emitter.emit('tool:cancel'))
  expect(getMovingNode()).toBeNull()
  expect(all()).toEqual(before)
  expect(steps()).toBe(0)
  expect(useScene.temporal.getState().isTracking).toBe(true)
  clean()
}

const fence = (id: string, data: Record<string, unknown>) =>
  FenceNode.parse({ id: `fence_${id}`, parentId: level.id, height: 1.2, ...data })
/** A yard: a south side with a gate, meeting an east side and a wavy west one at its ends. */
const yard = () => [
  fence('south', { start: [0, 0], end: [4, 0] }),
  FenceGateNode.parse({ id: 'fence-gate_a', parentId: 'fence_south', center: 2, width: 1 }),
  fence('east', { start: [4, 0], end: [4, 4] }),
  fence('west', {
    start: [0, 4],
    end: [0, 0],
    path: [
      [0, 4],
      [-0.6, 2],
      [0, 0],
    ],
  }),
]

describe.each(VIEWS)('a fence moved in %s', (view) => {
  test('slides square to itself, the fences it meets following its ends', async () => {
    scene(yard())
    await pickUp('fence_south', view, [2, 0])
    await putDown('fence_south', 2.7, 0.8)
    near(now<FenceNode>('fence_south').start, [0, 0.8])
    near(now<FenceNode>('fence_south').end, [4, 0.8])
    near(now<FenceNode>('fence_east').start, [4, 0.8])
    near(now<FenceNode>('fence_east').end, [4, 4])
    const west = now<FenceNode>('fence_west')
    near(west.start, [0, 4])
    near(west.end, [0, 0.8])
    // Only its end follows: the rest of its line stays where it was drawn.
    expect(west.path!.slice(0, 2)).toEqual([
      [0, 4],
      [-0.6, 2],
    ])
    near(west.path!.at(-1), [0, 0.8])
    // The gate stays where it was along its fence.
    const gate = now<FenceGateNode>('fence-gate_a')
    expect([gate.parentId, gate.center]).toEqual(['fence_south', 2])
  })

  /** A side joined at a right angle to another one that has a 1 m gate this far along. */
  const gated = (center: number, width = 1) => [
    fence('a', { start: [0, 0], end: [4, 0] }),
    fence('b', { start: [4, 0], end: [4, 4] }),
    FenceGateNode.parse({ id: 'fence-gate_b', parentId: 'fence_b', center, width, name: 'Yard' }),
  ]
  const standing = (id: string, gate: string) => {
    const host = now<FenceNode>(id)
    return resolveFenceFeatures(fenceWithFeatures(host, [now(gate)])).map((one) => one.id)
  }

  test('turned, the gate of the fence it shortens slides along and stays', async () => {
    scene(gated(3.2))
    await pickUp('fence_a', view, [2, 0])
    await key('t')
    const turned = shown('fence_b') as FenceNode
    const slid = (shown('fence-gate_b') as FenceGateNode).center
    expect(
      Math.hypot(turned.end[0] - turned.start[0], turned.end[1] - turned.start[1]),
    ).toBeLessThan(3.7)
    expect(slid).toBeLessThan(3.2)
    await putDown('fence_a', 2, 0)
    expect(now<FenceGateNode>('fence-gate_b').center).toBe(slid)
    expect(standing('fence_b', 'fence-gate_b')).toEqual(['fence-gate_b'])
  })

  test('where a gate has no room left it says which and writes nothing', async () => {
    scene(gated(2, 3))
    await pickUp('fence_a', view, [2, 0])
    const before = all()
    await move(2, 2)
    expect(useHandleReadout.getState().stop?.reason).toBe('Yard needs this space.')
    await click(2, 2)
    expect(all()).toEqual(before)
    expect(getMovingNode()?.id).toBe('fence_a')
    // The other way there is room, and the gate stays where it is in the yard.
    await putDown('fence_a', 2, -1)
    near([now<FenceGateNode>('fence-gate_b').center], [3])
  })

  test('cancelled, nothing is left of it', async () => {
    scene(yard())
    await pickUp('fence_south', view, [2, 0])
    await cancelled('fence_south', 2, 1.3)
  })

  test('curved, it goes any way and keeps its shape', async () => {
    scene([
      fence('arc', { start: [0, 0], end: [4, 0], curveOffset: 0.9 }),
      FenceGateNode.parse({ id: 'fence-gate_b', parentId: 'fence_arc', center: 2, width: 1 }),
    ])
    await pickUp('fence_arc', view, [2, 0])
    await putDown('fence_arc', 3.2, 1.1)
    const arc = now<FenceNode>('fence_arc')
    near(arc.start, [1.2, 1.1])
    near(arc.end, [5.2, 1.1])
    expect(arc.curveOffset).toBe(0.9)
    expect(now<FenceGateNode>('fence-gate_b').parentId).toBe('fence_arc')
  })

  test('drawn through points, it takes them all along', async () => {
    const path: [number, number][] = [
      [0, 0],
      [2, 1],
      [4, 0],
    ]
    scene([fence('wave', { start: path[0], end: path[2], path })])
    await pickUp('fence_wave', view, [2, 1 / 3])
    await putDown('fence_wave', 2.5, 1 / 3 - 0.7)
    const wave = now<FenceNode>('fence_wave')
    near(wave.start, [0.5, -0.7])
    near(wave.end, [4.5, -0.7])
    for (const [i, [x, z]] of path.entries()) near(wave.path![i], [x + 0.5, z - 0.7])
  })
})

const duct = (id: string, path: Point[], data = {}) =>
  DuctSegmentNode.parse({
    id: `duct-segment_${id}`,
    parentId: level.id,
    path,
    shape: 'round',
    diameter: 0.15,
    ...data,
  })
/** Two runs joined end to end at (4, 0). */
const ducts = () => [
  duct('a', [
    [0, 2, 0],
    [4, 2, 0],
  ]),
  duct('b', [
    [4, 2, 0],
    [4, 2, 4],
  ]),
]

/** Two runs in line, joined at (4, 0). */
const straightDucts = () => [
  ducts()[0]!,
  duct('c', [
    [4, 2, 0],
    [8, 2, 0],
  ]),
]

describe.each(VIEWS)('a duct moved in %s', (view) => {
  test('the run joined to it stretches after it', async () => {
    scene(ducts())
    await pickUp('duct-segment_a', view, [2, 0])
    await putDown('duct-segment_a', 2, 0.1)
    near(now<DuctSegmentNode>('duct-segment_a').path[0], [0, 2, 0.1])
    near(now<DuctSegmentNode>('duct-segment_a').path[1], [4, 2, 0.1])
    near(now<DuctSegmentNode>('duct-segment_b').path[0], [4, 2, 0.1])
    near(now<DuctSegmentNode>('duct-segment_b').path[1], [4, 2, 4])
  })

  test('far from its joint, two elbows and a run bridge it', async () => {
    scene(straightDucts())
    await pickUp('duct-segment_a', view, [2, 0])
    const before = Object.keys(all())
    await putDown('duct-segment_a', 2, -1.5)
    const added = Object.values(all()).filter(({ id }) => !before.includes(id))
    expect(added.map(({ type }) => type).sort()).toEqual([
      'duct-fitting',
      'duct-fitting',
      'duct-segment',
    ])
    expect(added.every(({ parentId }) => parentId === level.id)).toBe(true)
    near(now<DuctSegmentNode>('duct-segment_a').path[0], [0, 2, -1.5])
    near(now<DuctSegmentNode>('duct-segment_c').path[1], [8, 2, 0])
  })

  test('cancelled, nothing is left of it, nor of what it would have added', async () => {
    scene(straightDucts())
    await pickUp('duct-segment_a', view, [2, 0])
    await cancelled('duct-segment_a', 2, -1.5)
  })
})

const elbow = (id: string, position: Point, yaw: number) =>
  PipeFittingNode.parse({
    ...nodeRegistry.get('pipe-fitting')!.defaults(),
    id: `pipe-fitting_${id}`,
    parentId: level.id,
    position,
    rotation: [0, yaw, 0],
  })
const pipe = (id: string, path: Point[], data = {}) =>
  PipeSegmentNode.parse({
    ...nodeRegistry.get('pipe-segment')!.defaults(),
    id: `pipe-segment_${id}`,
    parentId: level.id,
    path,
    ...data,
  })
const southLeg = () => [
  pipe('south', [
    [0.07, 1, 0],
    [3.93, 1, 0],
  ]),
  elbow('se', [4, 1, 0], 0),
]
/** An open branch: the south-east elbow turns into a free run falling 8 cm along z. */
const slopedBranch = () => [
  ...southLeg(),
  pipe('branch', [
    [4, 1, 0.07],
    [4, 0.92, 3.93],
  ]),
]
/** A closed vent loop draining to its north-west corner: the west and north legs fall 8 cm. */
const ventLoop = () => [
  ...southLeg(),
  pipe('east', [
    [4, 1, 0.07],
    [4, 1, 3.93],
  ]),
  elbow('ne', [4, 1, 4], -Math.PI / 2),
  pipe('north', [
    [0.07, 0.92, 4],
    [3.93, 1, 4],
  ]),
  elbow('nw', [0, 0.92, 4], Math.PI),
  pipe('west', [
    [0, 1, 0.07],
    [0, 0.92, 3.93],
  ]),
  elbow('sw', [0, 1, 0], Math.PI / 2),
]

/** A run on an elbow that sits on a trap, which stays where it is. */
const trapped = () => {
  const at = (position: Point) =>
    PipeTrapNode.parse({
      ...nodeRegistry.get('pipe-trap')!.defaults(),
      id: 'pipe-trap_t',
      parentId: level.id,
      position,
    })
  const [x, y, z] = getPipeTrapPorts(at([0, 0, 0])).find(({ id }) => id === 'outlet')!.position
  return [
    at([3.93 - x, 1 - y, -z]),
    elbow('se', [4, 1, 0], 0),
    pipe('branch', [
      [4, 1, 0.07],
      [4, 0.92, 3.93],
    ]),
  ]
}

test('a fitting moved without Alt where its joints cannot follow says so and writes nothing', async () => {
  const [trap, corner] = trapped()
  scene([
    trap!,
    corner!,
    pipe('branch', [
      [4, 1, 0.07],
      [4, 1, 3.93],
    ]),
    elbow('ne', [4, 1, 4], Math.PI),
  ])
  await pickUp('pipe-fitting_ne', '3d', [4, 4])
  const before = all()
  await move(5, 4, { altKey: true })
  expect(usePlacementPreview.getState().valid).toBe(true)
  await move(5.5, 4)
  expect(usePlacementPreview.getState().valid).toBe(false)
  expect(useLiveNodeOverrides.getState().overrides.has('pipe-segment_branch')).toBe(false)
  expect(useLiveNodeOverrides.getState().overrides.has('pipe-fitting_se')).toBe(false)
  await click(5.5, 4)
  expect(all()).toEqual(before)
  await move(5.5, 4, { altKey: true })
  await click(5.5, 4, { altKey: true })
  near(now<PipeFittingNode>('pipe-fitting_ne').position, [5.5, 1, 4])
  expect(steps()).toBe(1)
})

describe.each(VIEWS)('a pipe moved in %s', (view) => {
  test('let go of Alt where its joints cannot follow, it says so and writes nothing', async () => {
    scene(trapped())
    await pickUp('pipe-segment_branch', view, [4, 2])
    const before = all()
    await move(5, 2, { altKey: true })
    expect((shown('pipe-segment_branch') as PipeSegmentNode).path[0]![0]).toBeCloseTo(5, 6)
    await move(6, 2)
    expect(useHandleReadout.getState().edit).toMatchObject({ refused: true })
    expect(useHandleReadout.getState().stop?.reason).toBeTruthy()
    await click(6, 2)
    expect(all()).toEqual(before)
    expect(steps()).toBe(0)
    expect(getMovingNode()?.id).toBe('pipe-segment_branch')
    // Alt again takes it alone, from where the pointer is.
    await putDown('pipe-segment_branch', 5, 2, { altKey: true })
  })

  test('its joints follow and keep every grade', async () => {
    scene(slopedBranch())
    await pickUp('pipe-segment_south', view, [2, 0])
    await putDown('pipe-segment_south', 2, 0.5)
    near(now<PipeSegmentNode>('pipe-segment_south').path[0], [0.07, 1, 0.5])
    near(now<PipeSegmentNode>('pipe-segment_south').path[1], [3.93, 1, 0.5])
    near(now<PipeFittingNode>('pipe-fitting_se').position, [4, 1, 0.5])
    const { path } = now<PipeSegmentNode>('pipe-segment_branch')
    near(path[0], [4, 1, 0.57])
    expect(pipeGrade(path[0]!, path[1]!)).toBeCloseTo(pipeGrade([4, 1, 0.07], [4, 0.92, 3.93])!, 9)
  })

  test('along a leg of a loop, the whole loop comes along', async () => {
    scene(ventLoop())
    await pickUp('pipe-segment_south', view, [2, 0])
    await putDown('pipe-segment_south', 2.5, 0)
    for (const node of ventLoop())
      if (node.type === 'pipe-fitting') {
        const [x, y, z] = node.position
        near(now<PipeFittingNode>(node.id).position, [x + 0.5, y, z])
      } else
        for (const [i, [x, y, z]] of node.path.entries())
          near(now<PipeSegmentNode>(node.id).path[i], [x + 0.5, y, z])
  })

  test('where it would change a grade it says so and stays in hand', async () => {
    scene(ventLoop())
    await pickUp('pipe-segment_south', view, [2, 0])
    const before = all()
    await move(2, 0.5)
    await click(2, 0.5)
    expect(all()).toEqual(before)
    expect(getMovingNode()?.id).toBe('pipe-segment_south')
    await cancelled('pipe-segment_south', 2, 0.5)
  })
})

describe.each(VIEWS)('what a line moves by in %s', (view) => {
  test('Alt takes it alone, any way, and lets go of what it was joined to', async () => {
    scene(yard())
    await pickUp('fence_south', view, [2, 0])
    await putDown('fence_south', 2.7, 0.83, { altKey: true })
    near(now<FenceNode>('fence_south').start, [0.7, 0.83])
    near(now<FenceNode>('fence_east').start, [4, 0])

    await mounted!.unmount()
    scene(ducts())
    await pickUp('duct-segment_a', view, [2, 0])
    await putDown('duct-segment_a', 2.3, 0.1, { altKey: true })
    near(now<DuctSegmentNode>('duct-segment_a').path[0], [0.3, 2, 0.1])
    near(now<DuctSegmentNode>('duct-segment_b').path[0], [4, 2, 0])
    for (const id of ['duct-segment_a', 'duct-segment_b'])
      expect(now<DuctSegmentNode>(id).links.map(({ mode }) => mode)).toEqual(['free'])

    // Free of its loop, no grade is in its way.
    await mounted!.unmount()
    scene(ventLoop())
    await pickUp('pipe-segment_south', view, [2, 0])
    await putDown('pipe-segment_south', 2, 0.5, { altKey: true })
    near(now<PipeFittingNode>('pipe-fitting_se').position, [4, 1, 0])
  })

  test('Alt pressed and let go with the pointer at rest shows at once', async () => {
    scene(yard())
    await pickUp('fence_south', view, [2, 0])
    await move(2.7, 0.8)
    near((shown('fence_south') as FenceNode).start, [0, 0.8])
    expect(shown('fence_east')).toBeDefined()
    await key('Alt')
    near((shown('fence_south') as FenceNode).start, [0.7, 0.8])
    expect(shown('fence_east')).toBeUndefined()
    await key('Alt', 'keyup')
    near((shown('fence_south') as FenceNode).start, [0, 0.8])
  })

  test('on a wall it slides along it, and Alt takes it off', async () => {
    const wall = WallNode.parse({
      id: 'wall_h',
      parentId: level.id,
      start: [0, 0],
      end: [6, 0],
      height: 2.5,
    })
    const hung = () => [
      wall,
      duct(
        'hung',
        [
          [1, 1, 0.2],
          [3, 1, 0.2],
        ],
        {
          wallAttachment: {
            wallId: wall.id,
            side: 'front',
            startUV: [1, 1],
            endUV: [3, 1],
            offset: 0.2,
          },
        },
      ),
    ]
    scene(hung())
    sceneRegistry.nodes.set(level.id, new Group())
    await pickUp('duct-segment_hung', view, [2, 0.2])
    // Seen from the front, 1.6 m up the wall; on the plan the pointer has no height.
    const ray =
      view === '3d' ? { origin: [3.5, 1.6, 5] as Point, direction: [0, 0, -1] as Point } : undefined
    await move(3.5, 2, {}, ray)
    await click(3.5, 2, {}, ray)
    const run = now<DuctSegmentNode>('duct-segment_hung')
    const y = ray ? 1.6 : 1
    near(run.path[0], [2.5, y, 0.2])
    near(run.path[1], [4.5, y, 0.2])
    near(run.wallAttachment!.startUV, [2.5, y])
    near(run.wallAttachment!.endUV, [4.5, y])

    await mounted!.unmount()
    scene(hung())
    await pickUp('duct-segment_hung', view, [2, 0.2])
    await putDown('duct-segment_hung', 3.5, 2, { altKey: true })
    const off = now<DuctSegmentNode>('duct-segment_hung')
    near(off.path[0], [2.5, 1, 2])
    expect(off.wallAttachment).toBeUndefined()
  })

  test('on the grid and on what it nears, as the snapping mode says', async () => {
    scene([fence('a', { start: [0, 0], end: [4, 0] })], 'grid')
    await pickUp('fence_a', view, [2, 0])
    await move(2, 0.8)
    near((shown('fence_a') as FenceNode).start, [0, 1])
    await mounted!.unmount()

    scene(
      [
        fence('a', { start: [0, 0], end: [4, 0], curveOffset: 0.4 }),
        fence('b', { start: [6, 1], end: [9, 1] }),
      ],
      'lines',
    )
    await pickUp('fence_a', view, [2, 0])
    // Its far end 0.2 m from the other fence's.
    await move(3.8, 1)
    near((shown('fence_a') as FenceNode).end, [6, 1])
    await mounted!.unmount()

    scene(
      [
        duct('a', [
          [0, 2, 0.1],
          [4, 2, 0.1],
        ]),
      ],
      'grid',
    )
    await pickUp('duct-segment_a', view, [2, 0.1])
    await move(2, 0.8)
    near((shown('duct-segment_a') as DuctSegmentNode).path[0]!, [0, 2, 0.6])
    await mounted!.unmount()

    // Its end 5 cm short of level with the other's start.
    scene(
      [
        duct('a', [
          [0, 2, 0],
          [4, 2, 0],
        ]),
        duct('b', [
          [6, 2, 5],
          [9, 2, 5],
        ]),
      ],
      'lines',
    )
    await pickUp('duct-segment_a', view, [2, 0])
    await move(3.95, 2)
    const lined = (shown('duct-segment_a') as DuctSegmentNode).path[1]![0]
    expect(Math.abs(lined - 5.95)).toBeGreaterThan(0.01)
    expect(Math.abs(lined - 5.95)).toBeLessThanOrEqual(TUNING.line.align)
  })

  test.each(['fence_south', 'duct-segment_a', 'pipe-segment_south'])(
    'a copy of %s is placed alone, or leaves nothing',
    async (id) => {
      for (const place of [true, false]) {
        await mounted?.unmount()
        scene([...yard(), ...ducts(), ...slopedBranch()])
        const before = all()
        duplicateNodeAndPickUp(now(id))
        await mount(view)
        await new Promise((resolve) => setTimeout(resolve, 160))
        await move(9, 9)
        if (!place) {
          await act(async () => emitter.emit('tool:cancel'))
          expect(all()).toEqual(before)
          expect(steps()).toBe(0)
          continue
        }
        await click(9, 9)
        const added = Object.values(all()).filter((node) => !before[node.id])
        const copy = added.find(({ type }) => type === now(id).type) as FenceNode & DuctSegmentNode
        const [a, b] = copy.path ?? [copy.start, copy.end]
        near([(a![0] + b![0]) / 2, (a!.at(-1)! + b!.at(-1)!) / 2], [9, 9])
        expect(copy.metadata).not.toHaveProperty('isNew')
        expect(copy.visible).toBe(true)
        // Its gate comes along, where it was on it.
        const { children: held = [] } = now<FenceNode>(id)
        expect(added).toHaveLength(1 + held.length)
        for (const child of held) {
          const { id: _id, parentId: _parent, ...same } = now<FenceGateNode>(child)
          expect(copy.children.map((key) => now(key))).toContainEqual(
            expect.objectContaining({ ...same, parentId: copy.id }),
          )
        }
        for (const [key, node] of Object.entries(before))
          if (key !== level.id) expect(now(key)).toEqual(node)
        expect(steps()).toBe(1)
        useScene.temporal.getState().undo()
        expect(all()).toEqual(before)
      }
    },
  )

  test('dragged by its press it lands on the release', async () => {
    scene(yard())
    useEditor.setState({ placementDragMode: true, placementDragPointer: { pointerId: 7 } } as never)
    // Pressed on its side arrow, away from its middle: it moves as far as the pointer does.
    await pickUp('fence_south', view, [3, 0.4])
    await move(3, 1.4)
    await act(async () =>
      window.dispatchEvent(
        Object.assign(new Event('pointerup', { cancelable: true }), {
          button: 0,
          buttons: 0,
          pointerId: 7,
        }),
      ),
    )
    expect(getMovingNode()).toBeNull()
    near(now<FenceNode>('fence_south').start, [0, 1])
    expect(steps()).toBe(1)
  })
})

test('a fence copied with others keeps its gate', () => {
  scene(yard())
  const [south] = duplicateNodesToLevel(['fence_south', 'fence_east'], level.id)!.pastedIds
  const copy = now<FenceNode>(south!)
  expect(copy.children.map((id) => now(id))).toMatchObject([
    { type: 'fence-gate', center: 2, parentId: copy.id },
  ])
})

describe.each(VIEWS)('a refrigerant line in %s', (view) => {
  const lines = [
    ['lineset', LinesetNode],
    ['liquid-line', LiquidLineNode],
  ] as const
  const line = ([kind, schema]: (typeof lines)[number]) =>
    schema.parse({
      id: `${kind}_a`,
      parentId: level.id,
      path: [
        [0, 1, 0],
        [4, 1, 0],
      ],
    })

  test.each(lines)('a %s comes to the pointer, wherever Move was pressed', async (...kind) => {
    const { id } = line(kind)
    scene([line(kind)])
    // The button is far from the line: the pointer comes over the view metres away from it.
    await pickUp(id, view, [9, 5])
    await putDown(id, 3, 1.2)
    near(now<LinesetNode>(id).path[0], [1, 1, 1.2])
    near(now<LinesetNode>(id).path[1], [5, 1, 1.2])
  })

  test.each(lines)('so does a copy of a %s', async (...kind) => {
    const { id } = line(kind)
    scene([line(kind)])
    await act(async () => duplicateNodeAndPickUp(now(id)))
    const copy = getMovingNode()!.id
    await mount(view)
    await new Promise((resolve) => setTimeout(resolve, 160))
    await move(9, 5)
    await move(3, 1.2)
    await click(3, 1.2)
    expect(now<LinesetNode>(id).path[0]).toEqual([0, 1, 0])
    near(now<LinesetNode>(copy).path[0], [1, 1, 1.2])
    expect(steps()).toBe(1)
    clean()
  })

  test('a hedge moves whole and undoes in one step', async () => {
    const hedge = HedgeNode.parse({
      id: 'hedge_m',
      parentId: level.id,
      path: [
        [0, 0],
        [4, 0],
      ],
    })
    scene([hedge])
    await pickUp(hedge.id, view, [2, 0])
    await putDown(hedge.id, 3, 2)
    near(now<HedgeNode>(hedge.id).path[0], [1, 2])
    near(now<HedgeNode>(hedge.id).path[1], [5, 2])
  })
})
