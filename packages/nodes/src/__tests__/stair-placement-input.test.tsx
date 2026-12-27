import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  BuildingNode,
  emitter,
  LevelNode,
  nodeRegistry,
  registerNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  spatialGridManager,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  PlacementFamilyTool,
  sceneLayout,
  useAlignmentGuides,
  useEditor,
  useInteractionScope,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { z } from 'zod'
import { builtinPlugin } from '../index'
import { click as clickOn } from './press-click'

// The stair on the shared placement and move, driven the way a person does it, in both views.

const building = BuildingNode.parse({ id: 'building_s' })
const level = LevelNode.parse({ id: 'level_s', parentId: building.id, level: 0, height: 3 })
const upper = LevelNode.parse({ id: 'level_u', parentId: building.id, level: 1, height: 3 })

/** A deck whose edges a stair reaches for: 4 × 3 m, 0.6 m high, around the origin. */
const deckDefinition = {
  kind: 'testdeck',
  schemaVersion: 1,
  schema: z.object({ type: z.literal('testdeck') }).passthrough(),
  category: 'site',
  defaults: () => ({}),
  capabilities: {
    surfaces: {
      top: {
        height: () => 0.6,
        boundary: () => [
          [-2, -1.5],
          [2, -1.5],
          [2, 1.5],
          [-2, 1.5],
        ],
      },
    },
  },
} as unknown as AnyNodeDefinition
const deck = {
  id: 'deck_1',
  object: 'node',
  type: 'testdeck',
  parentId: level.id,
  position: [0, 0, 0],
  rotation: [0, 0, 0],
  visible: true,
  metadata: {},
} as unknown as AnyNode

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
  registerNode(deckDefinition)
  scene([building, level, upper])
})

afterEach(async () => {
  await mounted?.unmount()
  mounted = null
  restore()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  useInteractionScope.getState().end()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  usePlacementPreview.getState().clear()
  for (const [key, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

function scene(nodes: AnyNode[]) {
  const byParent = (id: string) => nodes.filter((node) => node.parentId === id).map(({ id }) => id)
  useScene
    .getState()
    .setScene(
      Object.fromEntries(
        nodes.map((node) => [
          node.id,
          'children' in node ? { ...node, children: byParent(node.id) } : node,
        ]),
      ) as never,
      [building.id],
    )
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useViewer.setState({ unit: 'metric', metricNotation: 'meters' })
  useEditor.setState({
    mode: 'build',
    tool: 'stair',
    phase: 'structure',
    workspaceMode: 'edit',
    gridSnapStep: 0.5,
    snappingModeByContext: { ...previous.editor.snappingModeByContext, polygon: 'lines' },
    continuationByContext: { ...previous.editor.continuationByContext, point: 'single' },
    toolDefaults: {},
  } as never)
}

function Keyboard() {
  useKeyboard()
  return null
}
const key = (value: string, extra = {}) =>
  act(async () =>
    window.dispatchEvent(
      Object.assign(new Event('keydown', { cancelable: true }), { key: value, ...extra }),
    ),
  )
const event = (x: number, z: number, extra = {}) =>
  ({
    position: [x, 0, z],
    localPosition: [x, 0, z],
    nativeEvent: { altKey: false, target: new Element(), ...extra },
  }) as never
const click = (x: number, z: number, extra = {}) =>
  act(async () => clickOn('grid:click', event(x, z, extra)))
const move = (x: number, z: number, extra = {}) =>
  act(async () => emitter.emit('grid:move', event(x, z, extra)))
const mount = async (view: '2d' | '3d') => {
  useEditor.setState({
    isFloorplanHovered: view === '2d',
    viewLayouts: { edit: sceneLayout(view) },
  })
  await mounted?.unmount()
  mounted = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
}
const stairs = () => useScene.document.byKind('stair') as StairNode[]
const partsOf = (stair: StairNode) =>
  stair.children.map((id) => useScene.document.get(id) as StairSegmentNode)
const steps = () => useScene.temporal.getState().pastStates.length
const ghost = () => usePlacementPreview.getState()
const flight = (extra: Partial<StairSegmentNode> = {}) =>
  StairSegmentNode.parse({
    id: 'sseg_old',
    parentId: 'stair_old',
    segmentType: 'stair',
    width: 1,
    length: 4.5,
    height: 3,
    stepCount: 17,
    ...extra,
  })
const standing = (extra: Partial<StairNode> = {}) =>
  StairNode.parse({
    id: 'stair_old',
    parentId: level.id,
    position: [8, 0, 8],
    fromLevelId: level.id,
    toLevelId: upper.id,
    slabOpeningMode: 'destination',
    railingMode: 'left',
    children: ['sseg_old'],
    ...extra,
  })

for (const view of ['2d', '3d'] as const) {
  test(`${view}: one click puts down a stair with its flight, selected, in one undo step`, async () => {
    await mount(view)
    let writes = 0
    const stop = useScene.subscribe((state, before) => {
      if (state.nodes !== before.nodes) writes++
    })
    await move(3, 4)
    const drawn = ghost().node as StairNode
    expect(drawn.position).toEqual([3, 0, 4])
    expect(ghost().contextNodes.map(({ id }) => id as string)).toEqual(drawn.children)
    expect(writes).toBe(0)
    await click(3, 4)
    stop()
    const [stair] = stairs()
    expect(stairs()).toHaveLength(1)
    expect(stair).toMatchObject({
      parentId: level.id,
      position: [3, 0, 4],
      stairType: 'straight',
      fromLevelId: level.id,
      toLevelId: upper.id,
      slabOpeningMode: 'destination',
      railingMode: 'both',
      uniformRisers: true,
    })
    expect(stair!.structure?.type).toBe('wood-stringers')
    // What is saved is what was drawn, and holds nothing of the surface it was pointed at.
    expect(stair).not.toHaveProperty('surfaceBinding')
    const [part] = partsOf(stair!)
    expect(partsOf(stair!)).toHaveLength(1)
    expect(part!.height).toBeCloseTo(3, 6)
    expect(part!.stepCount).toBe(stair!.stepCount)
    expect(ghost().node).toBeNull()
    expect(useEditor.getState()).toMatchObject({ mode: 'select', tool: null })
    expect(useViewer.getState().selection.selectedIds).toEqual([stair!.id])
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect(stairs()).toHaveLength(0)
    expect(useScene.document.byKind('stair-segment')).toHaveLength(0)
  })

  test(`${view}: R turns it once by 45° per press, T back; Cmd+R is the browser's`, async () => {
    await mount(view)
    await move(3, 4)
    const start = (ghost().node as StairNode).rotation
    const turned = () => (ghost().node as StairNode).rotation - start
    await key('r')
    expect(turned()).toBeCloseTo(Math.PI / 4, 6)
    await key('r', { metaKey: true })
    expect(turned()).toBeCloseTo(Math.PI / 4, 6)
    await key('t')
    expect(turned()).toBeCloseTo(0, 6)
    await key('r')
    await click(3, 4)
    expect(stairs()[0]!.rotation - start).toBeCloseTo(Math.PI / 4, 6)
  })

  test(`${view}: C keeps the tool for the next one; Escape clears, then leaves`, async () => {
    await mount(view)
    await move(3, 4)
    await key('c')
    expect(useEditor.getState().continuationByContext.point).toBe('repeat')
    await click(3, 4)
    await move(9, 4)
    await click(9, 4)
    expect(stairs()).toHaveLength(2)
    expect(steps()).toBe(2)
    expect(new Set(stairs().flatMap(({ children }) => children)).size).toBe(2)
    await move(3, 9)
    await key('Escape')
    expect(ghost().node).toBeNull()
    expect(useEditor.getState().tool).toBe('stair')
    await key('Escape')
    expect(useEditor.getState().tool).toBeNull()
    expect(stairs()).toHaveLength(2)
  })

  test(`${view}: its high end takes a deck's edge, fitted to it, unless Alt holds it free`, async () => {
    scene([building, level, upper, deck])
    await mount(view)
    // Below the deck's near edge, facing it.
    while (Math.abs(((ghost().node as StairNode | null)?.rotation ?? 9) % (Math.PI * 2)) > 1e-6) {
      if (ghost().node) await key('r')
      await move(0.3, -6)
    }
    await move(0.3, -6)
    expect((ghost().node as StairNode).destinationSurfaceId).toBeUndefined()
    await move(0.3, -2.1)
    const fitted = ghost().node as StairNode
    expect(fitted).toMatchObject({
      destinationSurfaceId: deck.id,
      slabOpeningMode: 'none',
      totalRise: 0.6,
      stepCount: 4,
      railingMode: 'both',
    })
    await move(0.3, -2.1, { altKey: true })
    expect((ghost().node as StairNode).destinationSurfaceId).toBeUndefined()
    await move(0.3, -2.1)
    await click(0.3, -2.1)
    const [stair] = stairs()
    const [part] = partsOf(stair!)
    expect(stair).toMatchObject({ destinationSurfaceId: deck.id, toLevelId: level.id })
    expect(part).toMatchObject({ height: 0.6, stepCount: 4 })
    // Its run ends on the edge.
    expect(stair!.position[2] + part!.length).toBeCloseTo(-1.5, 6)
    expect(steps()).toBe(1)
  })

  test(`${view}: moved onto a deck it keeps its guards, its flight with it, in one undo`, async () => {
    scene([building, level, upper, deck, standing(), flight()])
    const before = [stairs()[0], partsOf(stairs()[0]!)[0]]
    useEditor.setState({ mode: 'select', tool: null } as never)
    useEditor.getState().setMovingNode(stairs()[0] as never)
    await mount(view)
    let writes = 0
    const stop = useScene.subscribe((state, prior) => {
      if (state.nodes !== prior.nodes) writes++
    })
    await move(8, 8)
    await move(0.3, -2.1)
    expect(useLiveNodeOverrides.getState().get('sseg_old' as AnyNodeId)).toMatchObject({
      height: 0.6,
      stepCount: 4,
    })
    // Off the edge again it climbs what it did.
    await move(9, 9)
    expect(useLiveNodeOverrides.getState().get('sseg_old' as AnyNodeId)).toBeUndefined()
    await move(0.3, -2.1)
    expect(writes).toBe(0)
    await click(0.3, -2.1)
    stop()
    expect(stairs()[0]).toMatchObject({
      destinationSurfaceId: deck.id,
      totalRise: 0.6,
      railingMode: 'left',
      slabOpeningMode: 'none',
    })
    expect(partsOf(stairs()[0]!)[0]).toMatchObject({ height: 0.6, stepCount: 4 })
    expect(useViewer.getState().selection.selectedIds).toEqual(['stair_old' as never])
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect([stairs()[0], partsOf(stairs()[0]!)[0]]).toEqual(before as never)
  })

  test(`${view}: a move let go with Escape leaves the stair as it stood`, async () => {
    scene([building, level, upper, standing({ position: [8, 0.25, 8] }), flight()])
    const before = stairs()[0]!
    useEditor.setState({ mode: 'select', tool: null } as never)
    useEditor.getState().setMovingNode(before as never)
    await mount(view)
    await move(8, 8)
    await move(4, 5)
    await key('Escape')
    expect(stairs()[0]).toEqual(before)
    expect(useLiveTransforms.getState().get(before.id as AnyNodeId)).toBeUndefined()
    useEditor.getState().setMovingNode(before as never)
    await mount(view)
    await move(8, 8)
    await click(4, 5)
    // Its own height above the floor goes with it.
    expect(stairs()[0]!.position).toEqual([4, 0.25, 5])
    expect(steps()).toBe(1)
  })
}

test('over the top storey it brings the next floor with it, says so, and undo takes both', async () => {
  scene([building, level])
  await mount('3d')
  await move(3, 4)
  const notice = nodeRegistry.get('stair')!.placementNotice!
  const drawn = ghost()
  const nodes = {
    ...useScene.getState().nodes,
    ...Object.fromEntries([drawn.node!, ...drawn.contextNodes].map((node) => [node.id, node])),
  }
  expect(notice(drawn.node as never, { nodes, sceneNodes: useScene.getState().nodes })?.line).toBe(
    'Adds Floor 1 above',
  )
  // Wherever it goes, it proposes the same floor, and that one is made.
  const proposed = (drawn.node as StairNode).toLevelId
  await move(4, 4)
  expect((ghost().node as StairNode).toLevelId).toBe(proposed)
  await click(3, 4)
  const levels = useScene.document.byKind('level')
  expect(levels).toHaveLength(2)
  expect(stairs()[0]!.toLevelId).toBe(proposed)
  expect(stairs()[0]!.toLevelId).toBe(levels.find(({ id }) => id !== level.id)!.id)
  expect(steps()).toBe(1)
  useScene.temporal.getState().undo()
  expect(useScene.document.byKind('level')).toHaveLength(1)
})

test('sizing its flight for a preview never copies the scene', async () => {
  scene([building, level, upper])
  const { nodes } = useScene.getState()
  let listed = 0
  const watched = new Proxy(nodes, {
    ownKeys(target) {
      // A kind lookup is served by the store's index; anything else lists the scene.
      if (!new Error().stack!.includes('queryNodes')) listed++
      return Reflect.ownKeys(target)
    },
  })
  const { sizeNewFlight } = await import('../stair/placement')
  const placed = StairNode.parse({ id: 'stair_new', parentId: level.id, position: [0, 0, 0] })
  expect(sizeNewFlight(placed, watched)).toMatchObject({ height: 3 })
  expect(listed).toBe(0)
})

test('a level with no height to climb refuses it and says why', async () => {
  scene([building, { ...level, height: 0 } as never])
  await mount('3d')
  await move(3, 4)
  expect(ghost().valid).toBe(false)
  expect(ghost().reason).toBe('This level has no height to climb.')
  await click(3, 4)
  expect(stairs()).toHaveLength(0)
})

test('it stands on the floor pointed at, not on a loft that hangs over it', async () => {
  const slab = (id: string, elevation: number) =>
    SlabNode.parse({
      id,
      parentId: level.id,
      elevation,
      polygon: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    })
  const floors = [slab('slab_floor', 0.1), slab('slab_loft', 2)]
  scene([building, level, upper, ...floors])
  for (const floor of floors) spatialGridManager.handleNodeCreated(floor, level.id)
  await mount('3d')
  await act(async () => {
    emitter.emit('node:move', {
      node: useScene.document.get('slab_floor'),
      position: [4, 0.1, 4],
      localPosition: [4, 0.1, 4],
      normal: [0, 1, 0],
      stopPropagation() {},
      nativeEvent: {},
    } as never)
  })
  expect(ghost().node).toMatchObject({ position: [4, 0, 4], supportSlabId: 'slab_floor' })
  spatialGridManager.clear()
})

test('it lines up by its whole run from the first point, not by its foot', async () => {
  // A wall end level with where the run arrives.
  const wall = WallNode.parse({
    id: 'wall_a',
    parentId: level.id,
    start: [7, 9],
    end: [10, 9],
    thickness: 0.1,
  })
  scene([building, level, upper, wall])
  await mount('3d')
  await move(3, 4)
  const drawn = ghost().node as StairNode
  const run = (ghost().contextNodes[0] as StairSegmentNode).length
  const reach = Math.cos(drawn.rotation) * run
  useAlignmentGuides.getState().clear()
  await key('Escape')
  // Its foot lines up with nothing; its arrival is 4 cm short of the wall's near face.
  await move(3, 8.95 - reach - 0.04)
  expect((ghost().node as StairNode).position[2] + reach).toBeCloseTo(8.95, 6)
  expect(useAlignmentGuides.getState().guides.length).toBeGreaterThan(0)
})

test('with snapping off a deck leaves it where it is pointed', async () => {
  scene([building, level, upper, deck])
  await mount('3d')
  while (Math.abs(((ghost().node as StairNode | null)?.rotation ?? 9) % (Math.PI * 2)) > 1e-6) {
    if (ghost().node) await key('r')
    await move(0.3, -6)
  }
  await move(0.3, -2.1)
  expect((ghost().node as StairNode).destinationSurfaceId as string).toBe(deck.id)
  await act(async () => useEditor.getState().setSnappingMode('polygon', 'off'))
  await move(0.33, -2.13)
  expect((ghost().node as StairNode).destinationSurfaceId).toBeUndefined()
  expect((ghost().node as StairNode).position).toEqual([0.33, 0, -2.13])
})
