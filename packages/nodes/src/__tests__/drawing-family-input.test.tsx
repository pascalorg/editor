import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  BeamNode,
  BuildingNode,
  ColumnNode,
  emitter,
  type FenceNode,
  HedgeNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  PipeSegmentNode,
  registerNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  spatialGridManager,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  DrawingFamilyMoveTool,
  DrawingFamilyTool,
  EDITOR_LAYER,
  SelectionManager,
  sceneLayout,
  useDrawingFamilyPreview,
  useDrawingOutline,
  useEditor,
  useInteractionScope,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { CompilerStandIn, RenderCompiler } from '@pascal-app/viewer/engine'
import { Html } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import { Group } from 'three'
import { z } from 'zod'
import { GeometryPreview } from '../../../editor/src/components/tools/families/family-geometry-preview'
import { continuationContextOf } from '../../../editor/src/lib/continuation'
import { createDrawingFamilyController } from '../../../editor/src/lib/drawing-family'
import useAlignmentGuides from '../../../editor/src/store/use-alignment-guides'
import useWallSnapIndicator from '../../../editor/src/store/use-wall-snap-indicator'
import { beamDefinition } from '../beam/definition'
import { useBeamDraft } from '../beam/draft-settings'
import BeamPreview from '../beam/preview'
import { columnDefinition } from '../column/definition'
import { fenceDefinition } from '../fence/definition'
import { hedgeDefinition } from '../hedge/definition'
import { levelDefinition } from '../level/definition'
import { roofDefinition } from '../roof/definition'
import { roofSegmentDefinition } from '../roof-segment/definition'
import { slabDefinition } from '../slab/definition'
import { wallDefinition } from '../wall/definition'
import { click as clickOn } from './press-click'

const building = BuildingNode.parse({ id: 'building_draw' })
const level = LevelNode.parse({ id: 'level_draw', parentId: building.id, height: 3.2 })
let restore: () => void
let globals: PropertyDescriptorMap
let previous: {
  editor: ReturnType<typeof useEditor.getState>
  viewer: ReturnType<typeof useViewer.getState>
  scene: ReturnType<typeof useScene.getState>
}
let html: ReturnType<typeof spyOn>
beforeEach(() => {
  html = spyOn(Html as unknown as { render: () => null }, 'render').mockImplementation(() => null)
  previous = {
    editor: useEditor.getState(),
    viewer: useViewer.getState(),
    scene: useScene.getState(),
  }
  globals = Object.fromEntries(
    ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ]),
  )
  globalThis.window = Object.assign(new EventTarget(), {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
  }) as unknown as Window & typeof globalThis
  globalThis.document = { body: { style: {} } } as unknown as Document
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  registerNode(beamDefinition)
  registerNode(slabDefinition)
  registerNode(wallDefinition)
  registerNode(columnDefinition)
  useScene.getState().setScene({ [building.id]: building, [level.id]: level }, [building.id])
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useViewer.setState({ unit: 'metric', metricNotation: 'meters' })
  useEditor.setState({
    mode: 'build',
    tool: 'beam',
    phase: 'structure',
    workspaceMode: 'edit',
    viewLayouts: { edit: sceneLayout('3d') },
    continuationByContext: { ...previous.editor.continuationByContext, point: 'repeat' },
    toolDefaults: {},
  })
})
afterEach(() => {
  html.mockRestore()
  restore()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  useInteractionScope.getState().end()
  for (const [key, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})
function Keyboard() {
  useKeyboard()
  return null
}
const key = (value: string) =>
  act(async () =>
    window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: value })),
  )
const grid = (x: number, z: number, extra = {}) =>
  ({
    position: [x, 0, z],
    localPosition: [x, 0, z],
    nativeEvent: { altKey: false, ...extra },
  }) as never
const click = (x: number, z: number, extra = {}) =>
  act(async () => clickOn('grid:click', grid(x, z, extra)))
const move = (x: number, z: number, extra = {}) =>
  act(async () => emitter.emit('grid:move', grid(x, z, extra)))
const mount = (view: '2d' | '3d') => {
  useEditor.setState({ viewLayouts: { edit: sceneLayout(view) } })
  return create(
    <>
      <Keyboard />
      <DrawingFamilyTool headless={view === '2d'} />
    </>,
  )
}

for (const view of ['2d', '3d'] as const)
  test(`${view}: undo right after drawing takes it back while the tool is in hand; mid-draft it drops the draft`, async () => {
    useBeamDraft.setState({ preset: '(2)2x10', material: 'pressure-treated' })
    const renderer = await mount(view)
    const beams = () => useScene.document.byKind('beam')
    const undo = () =>
      act(async () =>
        window.dispatchEvent(
          Object.assign(new Event('keydown', { cancelable: true }), { key: 'z', metaKey: true }),
        ),
      )
    try {
      await click(0, 0)
      await click(3, 0)
      await key('Enter')
      expect(beams()).toHaveLength(1)
      useEditor.setState({ mode: 'build', tool: 'beam' })
      // A pointer over the scene shows where the next one would start; that is no draft.
      await move(5, 5)
      await click(5, 5)
      await move(7, 5)
      await undo()
      expect(beams()).toHaveLength(1)
      expect(useEditor.getState().tool).toBe('beam')
      await move(6, 5)
      await undo()
      expect(beams()).toHaveLength(0)
      expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'beam' })
      // The tool still draws.
      await click(0, 0)
      await click(3, 0)
      expect(beams()).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  })

for (const view of ['2d', '3d'] as const) {
  for (const end of ['last', 'double', 'enter', 'escape'] as const) {
    test(`${view} beam chain finishes by ${end}; each member is one undo step`, async () => {
      useBeamDraft.setState({ preset: '(2)2x10', material: 'pressure-treated' })
      const renderer = await mount(view)
      try {
        await click(0, 0)
        await click(3, 0)
        expect(useScene.document.byKind('beam')).toHaveLength(1)
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        await click(3, 4)
        expect(useScene.document.byKind('beam')).toHaveLength(2)
        await click(6, 4, { detail: 1 })
        if (end === 'double') {
          await click(6, 4, { detail: 2 })
          await act(async () => emitter.emit('grid:double-click', grid(6, 4)))
        }
        if (end === 'last') await click(6, 4)
        if (end === 'enter') await key('Enter')
        if (end === 'escape') {
          await move(9, 9)
          await key('Escape')
        }
        const beams = useScene.document.byKind('beam') as BeamNode[]
        expect(beams.map((n) => [n.start, n.end])).toEqual([
          [
            [0, 0],
            [3, 0],
          ],
          [
            [3, 0],
            [3, 4],
          ],
          [
            [3, 4],
            [6, 4],
          ],
        ])
        expect(beams[0]).toMatchObject({
          parentId: level.id,
          size: '2x10',
          plies: 2,
          material: 'pressure-treated',
        })
        expect(useScene.temporal.getState().pastStates).toHaveLength(3)
        useScene.temporal.getState().undo()
        expect(useScene.document.byKind('beam')).toHaveLength(2)
      } finally {
        await renderer.unmount()
      }
    })
    if (end !== 'escape')
      test(`${view} area finishes by ${end} with one undo step`, async () => {
        useEditor.setState({ tool: 'slab' })
        const renderer = await mount(view)
        try {
          await click(0, 0)
          await click(4, 0)
          await click(4, 3)
          await click(0, 3, { detail: 1 })
          if (end === 'double') {
            await click(0, 3, { detail: 2 })
            await act(async () => emitter.emit('grid:double-click', grid(0, 3)))
          }
          if (end === 'last') await click(0, 3)
          if (end === 'enter') await key('Enter')
          const slab = useScene.document.byKind('slab')[0] as SlabNode
          expect(slab.elevation).toBe(0.05)
          expect(slab.polygon).toEqual([
            [0, 0],
            [4, 0],
            [4, 3],
            [0, 3],
          ])
          expect(useScene.temporal.getState().pastStates).toHaveLength(1)
          useScene.temporal.getState().undo()
          expect(useScene.document.byKind('slab')).toHaveLength(0)
        } finally {
          await renderer.unmount()
        }
      })
  }
  test(`${view} Backspace, ray cycling, typed length, free placement and two-stage Escape`, async () => {
    const renderer = await mount(view)
    try {
      await click(0, 0)
      await key('Backspace')
      await click(0, 0)
      expect(useDrawingFamilyPreview.getState().preview?.points).toEqual([[0, 0, 0]])
      await move(2, 0, { altKey: false })
      await key('Tab')
      const cursor = useDrawingFamilyPreview.getState().preview!.cursor!
      expect(Math.atan2(cursor[2], cursor[0])).toBeCloseTo(Math.PI / 12)
      await key('3')
      await key('m')
      await key('Enter')
      const end = useDrawingFamilyPreview.getState().preview!.points[0]!
      expect(Math.hypot(end[0], end[2])).toBeCloseTo(3)
      await key('Enter')
      expect(useScene.document.byKind('beam')).toHaveLength(1)
      await click(1.123, 2.234, { altKey: true })
      await move(3.456, 4.567, { altKey: true })
      expect(useDrawingFamilyPreview.getState().preview?.cursor).toEqual([3.456, 0, 4.567])
      await key('Escape')
      expect(useEditor.getState().tool).toBe('beam')
      expect(useDrawingFamilyPreview.getState().preview).toBeNull()
      await key('Escape')
      expect(useEditor.getState().tool).toBeNull()
    } finally {
      await renderer.unmount()
    }
  })
  test(`${view} holes draw like the outline and undo atomically`, async () => {
    const slab = SlabNode.parse({
      parentId: level.id,
      polygon: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
    })
    useScene.getState().createNode(slab, level.id)
    useScene.temporal.getState().clear()
    useEditor.setState({ mode: 'select', tool: null })
    useViewer.getState().setSelection({ selectedIds: [slab.id] })
    useInteractionScope
      .getState()
      .begin({ kind: 'reshaping', nodeId: slab.id, reshape: 'hole', holeIndex: -1, driver: 'tool' })
    const renderer = await mount(view)
    try {
      await click(1, 1)
      await click(3, 1)
      await click(3, 3)
      await click(1, 3)
      expect((useScene.document.get(slab.id) as SlabNode).holes).toEqual([])
      await key('Enter')
      expect((useScene.document.get(slab.id) as SlabNode).holes).toEqual([
        [
          [1, 1],
          [3, 1],
          [3, 3],
          [1, 3],
        ],
      ])
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      useScene.temporal.getState().undo()
      expect((useScene.document.get(slab.id) as SlabNode).holes).toEqual([])
    } finally {
      await renderer.unmount()
    }
  })
  for (const kind of ['beam', 'slab'] as const)
    test(`${view} ${kind} drawing previews never write scene state or materialise a stand-in`, async () => {
      useEditor.setState({ tool: kind })
      const standIn = new CompilerStandIn(new RenderCompiler(new Group()), level.id, level.type)
      sceneRegistry.nodes.set(level.id, standIn)
      const materialize = spyOn(standIn, 'materialize')
      const renderer = await mount(view)
      let writes = 0
      const unsubscribe = useScene.subscribe(() => writes++)
      try {
        await click(0, 0)
        for (let i = 1; i < 15; i++) await move(i, i / 3)
        expect(writes).toBe(0)
        expect(materialize).not.toHaveBeenCalled()
        expect(usePlacementPreview.getState().node).toBeDefined()
      } finally {
        unsubscribe()
        await renderer.unmount()
        materialize.mockRestore()
        sceneRegistry.nodes.delete(level.id)
      }
    })
}

for (const view of ['2d', '3d'] as const) {
  test(`${view} navigation is ignored, Backspace preserves selection, and once exits after finishing`, async () => {
    const slab = SlabNode.parse({
      parentId: level.id,
      polygon: [
        [10, 10],
        [12, 10],
        [12, 12],
      ],
    })
    useScene.getState().createNode(slab, level.id)
    useViewer.getState().setSelection({ selectedIds: [slab.id] })
    useEditor.setState({
      continuationByContext: { ...useEditor.getState().continuationByContext, point: 'once' },
    })
    const renderer = await mount(view)
    try {
      await click(1, 1, { ctrlKey: true })
      await click(1, 1, { buttons: 4 })
      expect(useDrawingFamilyPreview.getState().preview).toBeNull()
      await click(0, 0)
      await key('Backspace')
      expect(useScene.document.get(slab.id)).toBeDefined()
      await click(0, 0)
      await click(2, 0)
      await key('Enter')
      expect(useScene.document.byKind('beam')).toHaveLength(1)
      expect(useEditor.getState().tool).toBeNull()
      expect(useEditor.getState().mode).toBe('select')
    } finally {
      await renderer.unmount()
    }
  })
}

test('split projections share one input owner and cannot create a duplicate', async () => {
  useEditor.setState({ viewLayouts: { edit: sceneLayout('split') } })
  const renderer = await create(
    <>
      <Keyboard />
      <DrawingFamilyTool headless />
      <DrawingFamilyTool />
    </>,
  )
  try {
    await click(0, 0)
    await click(3, 0)
    await key('Enter')
    expect(useScene.document.byKind('beam')).toHaveLength(1)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  } finally {
    await renderer.unmount()
  }
})

for (const view of ['2d', '3d'] as const)
  test(`${view} the shared mover preserves geometry and commits once`, async () => {
    const node = BeamNode.parse({ parentId: level.id, start: [1, 2], end: [4, 2] })
    useScene.getState().createNode(node, level.id)
    useScene.temporal.getState().clear()
    useEditor.setState({ mode: 'select', tool: null, viewLayouts: { edit: sceneLayout(view) } })
    useEditor.getState().setMovingNode(node)
    useEditor.getState().setPlacementDragMode(true)
    const renderer = await create(
      <>
        <Keyboard />
        <DrawingFamilyMoveTool headless={view === '2d'} />
      </>,
    )
    try {
      await move(2, 2)
      await move(4, 3)
      expect(useScene.document.get(node.id)).toMatchObject({ start: [1, 2], end: [4, 2] })
      expect(usePlacementPreview.getState().node).toMatchObject({ start: [3, 3], end: [6, 3] })
      await act(async () =>
        window.dispatchEvent(Object.assign(new Event('pointerup'), { button: 0 })),
      )
      expect(useScene.document.get(node.id)).toMatchObject({ start: [3, 3], end: [6, 3] })
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      useScene.temporal.getState().undo()
      expect(useScene.document.get(node.id)).toMatchObject({ start: [1, 2], end: [4, 2] })
    } finally {
      await renderer.unmount()
    }
  })

test('path options close a ring without duplicating its endpoint and constrain typed vertical length', () => {
  const input = (x: number, y: number, z: number) => ({
    point: [x, y, z] as [number, number, number],
    gridStep: 0,
    angleSnap: false,
  })
  const hedge = HedgeNode.parse({
    parentId: level.id,
    path: [
      [0, 0],
      [1, 0],
    ],
  })
  const loop = createDrawingFamilyController({
    node: hedge,
    definition: {
      family: 'draw-along-path',
      options: { ends: 'free', vertical: false, closable: true, single: false },
    },
    onPreview() {},
  })
  loop.click(input(0, 0, 0))
  loop.click(input(3, 0, 0))
  loop.click(input(3, 0, 3))
  loop.move(input(0, 0, 0))
  expect(loop.preview()?.nodes[0]).toMatchObject({
    path: [
      [0, 0],
      [3, 0],
      [3, 3],
    ],
    closed: true,
  })
  loop.click(input(0, 0, 0))
  expect(useScene.document.byKind('hedge')).toHaveLength(1)
  expect(useScene.document.byKind('hedge')[0]).toMatchObject({
    closed: true,
    path: [
      [0, 0],
      [3, 0],
      [3, 3],
    ],
  })
  expect(loop.preview()).toBeNull()
  loop.cancel()
  const pipe = PipeSegmentNode.parse({
    parentId: level.id,
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  })
  const riser = createDrawingFamilyController({
    node: pipe,
    definition: {
      family: 'draw-along-path',
      options: { ends: 'free', vertical: true, closable: false, single: false },
    },
    onPreview() {},
  })
  riser.click(input(2, 1, 3))
  riser.toggleVertical()
  riser.move({ ...input(5, 1, 7), length: 2 })
  expect(riser.preview()?.nodes[0]).toMatchObject({
    path: [
      [2, 1, 3],
      [2, 3, 3],
    ],
  })
  riser.cancel()
})

test('a typed length is kept beside the start of any line, and does not close it', () => {
  const at = (x: number, z: number) => ({
    point: [x, 0, z] as [number, number, number],
    gridStep: 0,
    angleSnap: false,
  })
  const hedge = HedgeNode.parse({
    parentId: level.id,
    path: [
      [0, 0],
      [1, 0],
    ],
  })
  const controller = createDrawingFamilyController({
    node: hedge,
    definition: {
      family: 'draw-along-path',
      options: { ends: 'free', vertical: false, closable: true, single: false },
    },
    onPreview() {},
  })
  controller.click(at(0, 0))
  controller.click(at(4, 0))
  controller.click(at(4, 4))
  controller.click(at(0, 4))
  controller.click({ ...at(0, 1), length: 3.97 })
  controller.finish()
  const [made] = useScene.document.byKind('hedge') as HedgeNode[]
  expect(made!.closed).toBe(false)
  expect(made!.path.at(-1)).toEqual([expect.closeTo(0), expect.closeTo(0.03)] as never)
})

for (const view of ['2d', '3d'] as const)
  test(`${view} single paths finish on the second point and ceiling areas use the level height`, async () => {
    registerNode({
      ...beamDefinition,
      placement: {
        ...beamDefinition.placement!,
        family: 'draw-along-path',
        options: { ends: 'free', vertical: false, closable: false, single: true },
      },
    })
    let renderer = await mount(view)
    try {
      await click(0, 0)
      await click(3, 0)
      expect(useScene.document.byKind('beam')).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
    registerNode({
      ...slabDefinition,
      placement: { family: 'draw-area', options: { holes: true, elevation: 'ceiling' } },
    })
    useEditor.getState().setTool('slab')
    renderer = await mount(view)
    try {
      await click(0, 0)
      await click(3, 0)
      await click(3, 3)
      await key('Enter')
      expect(useScene.document.byKind('slab')[0]).toMatchObject({ elevation: level.height - 0.01 })
    } finally {
      await renderer.unmount()
    }
  })

for (const view of ['2d', '3d'] as const) {
  test(`${view} structural snaps work in default grid and refresh between repeated drawings`, async () => {
    const wall = WallNode.parse({ parentId: level.id, start: [2.13, 1.17], end: [5.13, 1.17] })
    useScene.getState().createNode(wall, level.id)
    const renderer = await mount(view)
    try {
      await click(2.14, 1.18)
      expect(useDrawingFamilyPreview.getState().preview?.points[0]).toEqual([2.13, 0, 1.17])
      await click(8, 4)
      await key('Enter')
      const post = ColumnNode.parse({ parentId: level.id, position: [9.13, 3, 7.17] })
      await act(async () => useScene.getState().createNode(post, level.id))
      await click(9.14, 7.18)
      expect(useDrawingFamilyPreview.getState().preview?.points[0]).toEqual([9.13, 0, 7.17])
    } finally {
      await renderer.unmount()
    }
  })
  test(`${view} recessed placement retains depth and resets tool defaults on exit`, async () => {
    useEditor.setState({
      tool: 'slab',
      toolDefaults: { slab: { recessed: true, elevation: -0.8 } },
    })
    const renderer = await mount(view)
    try {
      await click(0, 0)
      await click(4, 0)
      await click(4, 4)
      await key('Enter')
      expect(useScene.document.byKind('slab')[0]).toMatchObject({ elevation: -0.8, recessed: true })
      await key('Escape')
      expect(useEditor.getState().tool).toBeNull()
    } finally {
      await renderer.unmount()
    }
    expect(useEditor.getState().toolDefaults.slab).toBeUndefined()
  })
  test(`${view} changing how a slab is outlined keeps what its preset chose`, async () => {
    useEditor.setState({
      tool: 'slab',
      toolDefaults: { slab: { recessed: true, elevation: -0.8 } },
    })
    const renderer = await mount(view)
    try {
      await click(0, 0)
      await act(async () => useDrawingOutline.getState().choose('slab', 'rectangle'))
      expect(useDrawingFamilyPreview.getState().preview).toBeNull()
      await click(1, 1)
      expect(useScene.document.byKind('slab')).toHaveLength(0)
      await click(4, 3)
      expect(useScene.document.byKind('slab')[0]).toMatchObject({
        elevation: -0.8,
        recessed: true,
        polygon: [
          [1, 1],
          [4, 1],
          [4, 3],
          [1, 3],
        ],
      })
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      useDrawingOutline.setState({ choice: {} })
      await renderer.unmount()
    }
  })
  test(`${view} a slab takes a room's outline in one click, on its own level only`, async () => {
    const corners: [number, number][] = [
      [0, 0],
      [6, 0],
      [6, 2],
      [2, 2],
      [2, 6],
      [0, 6],
    ]
    const walls = corners.map((start, i) =>
      WallNode.parse({ parentId: level.id, start, end: corners[(i + 1) % corners.length]! }),
    )
    useScene.getState().createNodes(walls.map((node) => ({ node, parentId: level.id })))
    useScene.temporal.getState().clear()
    useEditor.setState({ tool: 'slab' })
    useDrawingOutline.getState().choose('slab', 'room')
    const renderer = await mount(view)
    try {
      await click(9, 9)
      expect(useDrawingFamilyPreview.getState().preview?.reason).toBe(
        'Point inside a room, porch or deck',
      )
      await click(1, 5)
      const [slab] = useScene.document.byKind('slab') as SlabNode[]
      expect(slab!.polygon).toHaveLength(6)
      expect(new Set(slab!.polygon.map(String))).toEqual(new Set(corners.map(String)))
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      useDrawingOutline.setState({ choice: {} })
      await renderer.unmount()
    }
  })
  test(`${view} moving a duplicate previews a rigid transform and cancels without an orphan`, async () => {
    const node = SlabNode.parse({
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
      ],
      metadata: { isNew: true },
    })
    useScene.getState().createNode(node, level.id)
    useEditor.setState({ tool: null, mode: 'select', viewLayouts: { edit: sceneLayout(view) } })
    useEditor.getState().setMovingNode(node)
    const renderer = await create(
      <>
        <Keyboard />
        <DrawingFamilyMoveTool headless={view === '2d'} />
      </>,
    )
    try {
      await move(0, 0)
      await move(2, 1)
      expect(useLiveTransforms.getState().get(node.id)).toBeDefined()
      expect(useLiveNodeOverrides.getState().get(node.id)).toBeUndefined()
      await key('Escape')
      expect(useScene.document.get(node.id)).toBeUndefined()
    } finally {
      await renderer.unmount()
    }
  })
}

for (const view of ['2d', '3d'] as const) {
  test(`${view} stacked slab adds its authored offset once while recessed drafts stay on the level`, async () => {
    const support = spyOn(spatialGridManager, 'getPointedSupportSurface').mockReturnValue({
      slabId: 'slab_support',
      elevation: 1.2,
    } as never)
    useEditor.setState({ tool: 'slab' })
    let renderer = await mount(view)
    try {
      await click(0, 0)
      await click(4, 0)
      await click(4, 4)
      await key('Enter')
      expect((useScene.document.byKind('slab')[0] as SlabNode).elevation).toBeCloseTo(1.25)
    } finally {
      await renderer.unmount()
    }
    useEditor.setState({
      tool: 'slab',
      toolDefaults: { slab: { recessed: true, elevation: -0.8 } },
    })
    renderer = await mount(view)
    try {
      await click(8, 8)
      expect(useDrawingFamilyPreview.getState().preview?.points[0]?.[1]).toBe(0)
    } finally {
      await renderer.unmount()
      support.mockRestore()
    }
  })
  for (const mode of ['grid', 'lines', 'angles'] as const)
    test(`${view} ${mode} preserves structural snaps and clears feedback on cancel`, async () => {
      useEditor.setState({
        snappingModeByContext: { ...useEditor.getState().snappingModeByContext, wall: mode },
      })
      useScene
        .getState()
        .createNode(
          WallNode.parse({ parentId: level.id, start: [2.13, 1.17], end: [5.13, 1.17] }),
          level.id,
        )
      const renderer = await mount(view)
      try {
        await click(0, 0)
        await move(2.14, 1.18)
        expect(useDrawingFamilyPreview.getState().preview?.cursor).toEqual([2.13, 0, 1.17])
        expect(useWallSnapIndicator.getState().point).not.toBeNull()
        await key('Escape')
        expect(useWallSnapIndicator.getState().point).toBeNull()
        expect(useAlignmentGuides.getState().guides).toHaveLength(0)
      } finally {
        await renderer.unmount()
      }
    })
  test(`${view} a leg takes a typed angle, with its length or with the pointer's`, async () => {
    const renderer = await mount(view)
    const placed = () => useDrawingFamilyPreview.getState().preview!.points[0]!
    try {
      await click(0, 0)
      await move(2, 0)
      for (const typed of ['3', 'Tab', '9', '0']) await key(typed)
      const aimed = useDrawingFamilyPreview.getState().preview!.cursor!
      expect([aimed[0], aimed[2]]).toEqual([expect.closeTo(0), expect.closeTo(3)])
      await key('Enter')
      expect([placed()[0], placed()[2]]).toEqual([expect.closeTo(0), expect.closeTo(3)])

      // The angle alone turns the leg; it stays as long as the pointer draws it.
      await move(1, 5)
      for (const typed of ['1', 'Tab', '1', 'Delete', '9', '0', ',', 'Delete']) await key(typed)
      await move(1, 5)
      await key('Enter')
      expect([placed()[0], placed()[2]]).toEqual([
        expect.closeTo(0),
        expect.closeTo(3 + Math.sqrt(5)),
      ])
      expect(useScene.document.byKind('beam')).toHaveLength(2)

      // Nothing typed: Tab steps the ray, as before.
      const from = placed()[2]
      await move(2, from)
      await key('Tab')
      const [x, , z] = useDrawingFamilyPreview.getState().preview!.cursor!
      expect(Math.atan2(z - from, x)).toBeCloseTo(Math.PI / 12)
    } finally {
      await renderer.unmount()
    }
  })
  test(`${view} typed Enter releases the length constraint before ray cycling`, async () => {
    const renderer = await mount(view)
    try {
      await click(0, 0)
      await move(2, 0)
      await key('3')
      await key('Enter')
      await key('Tab')
      const preview = useDrawingFamilyPreview.getState().preview!
      expect(Math.hypot(preview.cursor![0] - 3, preview.cursor![2])).toBeCloseTo(1)
    } finally {
      await renderer.unmount()
    }
  })
}
test('drawing families participate in the continuation shortcut', () => {
  expect(continuationContextOf('beam')).toBe('point')
  expect(continuationContextOf('slab')).toBe('point')
})

for (const view of ['2d', '3d'] as const)
  test(`${view} vertical drawing maps pointer screen Y into rise`, async () => {
    registerNode({
      kind: 'pipe-segment',
      schemaVersion: 4,
      elementBase: true,
      schema: PipeSegmentNode,
      category: 'structure',
      defaults: () =>
        PipeSegmentNode.parse({
          path: [
            [0, 0, 0],
            [1, 0, 0],
          ],
        }),
      capabilities: {},
      snapProfile: 'structural',
      placement: {
        family: 'draw-along-path',
        options: { ends: 'free', vertical: true, closable: false, single: false },
      },
    })
    useEditor.setState({ tool: 'pipe-segment' })
    const renderer = await mount(view)
    try {
      await click(2, 3, { clientY: 100 })
      await key('v')
      await move(2, 3, { clientY: 50 })
      expect(useDrawingFamilyPreview.getState().preview?.cursor).toEqual([2, 0.5, 3])
      await click(2, 3, { clientY: 50 })
      await key('Enter')
      expect(useScene.document.byKind('pipe-segment')[0]).toMatchObject({
        path: [
          [2, 0, 3],
          [2, 0.5, 3],
        ],
      })
    } finally {
      await renderer.unmount()
    }
  })
test('furniture does not masquerade as a structural point target', async () => {
  useScene.getState().createNode(
    ItemNode.parse({
      parentId: level.id,
      position: [2.13, 0, 1.17],
      asset: {
        id: 'chair',
        name: 'Chair',
        category: 'furniture',
        thumbnail: '',
        src: '/chair.glb',
        dimensions: [1, 1, 1],
      },
    }),
    level.id,
  )
  const renderer = await mount('2d')
  try {
    await move(2.14, 1.18)
    expect(useDrawingFamilyPreview.getState().preview?.cursor).toEqual([2, 0, 1])
    expect(useWallSnapIndicator.getState().point).toBeNull()
  } finally {
    await renderer.unmount()
  }
})
test('3D preview geometry uses only the editor layer', async () => {
  const beam = BeamNode.parse({ parentId: level.id, start: [0, 0], end: [3, 0] })
  const slab = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
  })
  const preview = await create(
    <>
      <BeamPreview node={beam} />
      <GeometryPreview node={slab} />
    </>,
  )
  try {
    const masks: number[] = []
    preview.scene.instance.traverse((o) => {
      if ('isMesh' in o) masks.push(o.layers.mask)
    })
    expect(masks.length).toBeGreaterThan(1)
    expect(masks.every((mask) => mask === 1 << EDITOR_LAYER)).toBe(true)
  } finally {
    await preview.unmount()
  }
})

test('mounted 3D drawing outlines stay on the editor layer', async () => {
  const renderer = await mount('3d')
  try {
    await click(0, 0)
    await move(3, 0)
    const masks: number[] = []
    renderer.scene.instance.traverse((object) => {
      if ('isMesh' in object) masks.push(object.layers.mask)
    })
    expect(masks.length).toBeGreaterThan(0)
    expect(masks.every((mask) => mask === 1 << EDITOR_LAYER)).toBe(true)
  } finally {
    await renderer.unmount()
  }
})

for (const kind of ['beam', 'slab'] as const)
  test(`${kind} structural body snaps use the pointer before grid quantization`, async () => {
    useScene
      .getState()
      .createNode(
        WallNode.parse({ parentId: level.id, start: [0, 1.26], end: [10, 1.26], thickness: 0.3 }),
        level.id,
      )
    useEditor.setState({ tool: kind })
    const renderer = await mount('2d')
    try {
      await move(2.7, 1.27)
      expect(useDrawingFamilyPreview.getState().preview?.cursor).toEqual([2.7, 0, 1.26])
    } finally {
      await renderer.unmount()
    }
  })

for (const view of ['2d', '3d'] as const) {
  test(`${view} a rejected path leg can retry from its original anchor`, async () => {
    registerNode({
      ...beamDefinition,
      placement: {
        ...beamDefinition.placement!,
        validate: (node) =>
          Math.hypot(node.end[0] - node.start[0], node.end[1] - node.start[1]) < 2
            ? 'Too short'
            : null,
      },
    })
    const renderer = await mount(view)
    try {
      await click(0, 0)
      await click(1, 0)
      expect(useScene.document.byKind('beam')).toHaveLength(0)
      await click(3, 0)
      expect(useScene.document.byKind('beam')[0]).toMatchObject({ start: [0, 0], end: [3, 0] })
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      await key('Backspace')
      await move(6, 0)
      await key('Escape')
      expect(useScene.document.byKind('beam')).toHaveLength(1)
      expect(useDrawingFamilyPreview.getState().preview).toBeNull()
    } finally {
      await renderer.unmount()
    }
  })
}

for (const view of ['2d', '3d'] as const)
  test(`${view} a curved hedge accumulates points, supports Backspace and commits once`, async () => {
    registerNode(hedgeDefinition)
    const site = SiteNode.parse({ id: 'site_hedge' })
    useScene.getState().createNode(site)
    useScene.getState().updateNode(building.id, { parentId: site.id })
    useScene.temporal.getState().clear()
    useEditor.setState({ tool: 'hedge', toolDefaults: { hedge: { curve: true } } })
    const renderer = await mount(view)
    try {
      await click(0, 0)
      await click(3, 0)
      await click(3, 3)
      expect(useScene.document.byKind('hedge')).toHaveLength(0)
      await key('Backspace')
      await click(4, 4)
      await key('Enter')
      expect(useScene.document.byKind('hedge')).toHaveLength(1)
      expect(useScene.document.byKind('hedge')[0]).toMatchObject({
        path: [
          [0, 0],
          [3, 0],
          [4, 4],
        ],
        closed: false,
        curve: true,
      })
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      useScene.temporal.getState().undo()
      expect(useScene.document.byKind('hedge')).toHaveLength(0)
    } finally {
      await renderer.unmount()
    }
  })

test('a press answered by the ground mesh and then the canvas adds one hedge point', async () => {
  registerNode(hedgeDefinition)
  const site = SiteNode.parse({ id: 'site_hedge' })
  useScene.getState().createNode(site)
  useScene.getState().updateNode(building.id, { parentId: site.id })
  useEditor.setState({ tool: 'hedge' })
  const renderer = await mount('3d')
  const clickBoth = (x: number, z: number) =>
    act(async () => {
      const at = { position: [x, 0, z], localPosition: [x, 0, z] }
      window.dispatchEvent(Object.assign(new Event('pointerdown'), { button: 0 }))
      // Two native events: the mesh answers pointerup, the canvas the click that follows it.
      emitter.emit('node:click', {
        ...at,
        node: site,
        nativeEvent: { nativeEvent: { type: 'pointerup', detail: 0 } },
        stopPropagation() {},
      } as never)
      emitter.emit('grid:click', { ...at, nativeEvent: { type: 'click', detail: 1 } } as never)
    })
  try {
    await clickBoth(0, 0)
    await clickBoth(3, 0)
    expect(useScene.document.byKind('hedge')).toHaveLength(0)
    await clickBoth(3, 3)
    // Over bare canvas no mesh answers, and the click still counts.
    await click(6, 3)
    await key('Enter')
    expect((useScene.document.byKind('hedge')[0] as HedgeNode).path).toEqual([
      [0, 0],
      [3, 0],
      [3, 3],
      [6, 3],
    ])
  } finally {
    await renderer.unmount()
  }
})

test('one press of a drawing tool gives one point, in whatever order and however often it is told of', async () => {
  registerNode(hedgeDefinition)
  const site = SiteNode.parse({ id: 'site_hedge' })
  useScene.getState().createNode(site)
  useScene.getState().updateNode(building.id, { parentId: site.id })
  useEditor.setState({ tool: 'hedge' })
  const renderer = await mount('3d')
  const pressed = (x: number, z: number, told: ('mesh' | 'canvas')[]) =>
    act(async () => {
      const at = { position: [x, 0, z], localPosition: [x, 0, z] }
      window.dispatchEvent(Object.assign(new Event('pointerdown'), { button: 0 }))
      for (const by of told)
        if (by === 'canvas') emitter.emit('grid:click', { ...at, nativeEvent: {} } as never)
        else
          emitter.emit('node:click', {
            ...at,
            node: site,
            nativeEvent: {},
            stopPropagation() {},
          } as never)
    })
  try {
    await pressed(0, 0, ['canvas', 'mesh'])
    await pressed(3, 0, ['mesh', 'canvas', 'canvas'])
    await pressed(3, 3, ['mesh', 'mesh'])
    await key('Enter')
    expect((useScene.document.byKind('hedge')[0] as HedgeNode).path).toEqual([
      [0, 0],
      [3, 0],
      [3, 3],
    ])
  } finally {
    await renderer.unmount()
  }
})

for (const view of ['2d', '3d'] as const)
  test(`${view}: undoing a roof that made its own level goes back to the storey it was drawn on`, async () => {
    const corners = [
      [0, 0],
      [8, 0],
      [8, 6],
      [0, 6],
    ] as const
    const walls = corners.map((start, i) =>
      WallNode.parse({ parentId: level.id, start, end: corners[(i + 1) % 4], height: 3 }),
    )
    registerNode(roofDefinition)
    registerNode(roofSegmentDefinition)
    registerNode(levelDefinition)
    useScene.getState().setScene(
      {
        [building.id]: { ...building, children: [level.id] },
        [level.id]: { ...level, children: walls.map(({ id }) => id) },
        ...Object.fromEntries(walls.map((wall) => [wall.id, wall])),
      } as never,
      [building.id],
    )
    useScene.temporal.getState().clear()
    useEditor.setState({
      mode: 'build',
      tool: 'roof',
      viewLayouts: { edit: sceneLayout(view) },
      continuationByContext: { ...useEditor.getState().continuationByContext, point: 'once' },
    })
    const renderer = await create(
      <>
        <Keyboard />
        <SelectionManager />
        <DrawingFamilyTool headless={view === '2d'} />
      </>,
    )
    const levels = () => useScene.document.byKind('level')
    const storeys = levels().length
    try {
      await click(0, 0)
      await move(8, 6)
      await click(8, 6)
      expect(useScene.document.byKind('roof')).toHaveLength(1)
      expect(levels()).toHaveLength(storeys + 1)
      expect(useViewer.getState().selection.levelId).not.toBe(level.id)
      await act(async () =>
        window.dispatchEvent(
          Object.assign(new Event('keydown', { cancelable: true }), { key: 'z', metaKey: true }),
        ),
      )
      expect(useScene.document.byKind('roof')).toHaveLength(0)
      expect(levels()).toHaveLength(storeys)
      expect(useViewer.getState().selection).toMatchObject({
        buildingId: building.id,
        levelId: level.id,
      })
    } finally {
      await renderer.unmount()
    }
  })

for (const view of ['2d', '3d'] as const)
  describe(`${view} fence`, () => {
    const fences = () => useScene.document.byKind('fence') as FenceNode[]
    const armed = async (mode: string) => {
      registerNode(fenceDefinition)
      useEditor.setState({
        tool: 'fence',
        continuationByContext: { ...previous.editor.continuationByContext, fence: mode as never },
      })
      return mount(view)
    }

    test('takes a typed length and angle, one undo step a leg, and stays in hand', async () => {
      const renderer = await armed('continuous')
      try {
        await click(0, 0)
        await click(4, 0)
        await move(4, 2)
        for (const typed of ['3', 'Tab', '9', '0', 'Enter']) await key(typed)
        expect(fences().map((node) => [node.start, node.end, node.name])).toEqual([
          [[0, 0], [4, 0], 'Fence 1'],
          [[4, 0], [expect.closeTo(4), expect.closeTo(3)], 'Fence 2'],
        ])
        await key('Escape')
        expect(useEditor.getState().tool).toBe('fence')
        useScene.temporal.getState().undo()
        expect(fences()).toHaveLength(1)
        useScene.temporal.getState().undo()
        expect(fences()).toHaveLength(0)
      } finally {
        await renderer.unmount()
      }
    })

    test('drawn one at a time starts anew after each', async () => {
      const renderer = await armed('single')
      try {
        await click(0, 0)
        await click(4, 0)
        expect(useDrawingFamilyPreview.getState().preview?.points ?? []).toEqual([])
        await click(0, 5)
        await click(4, 5)
        expect(fences().map((node) => [node.start, node.end])).toEqual([
          [
            [0, 0],
            [4, 0],
          ],
          [
            [0, 5],
            [4, 5],
          ],
        ])
        expect(useEditor.getState().tool).toBe('fence')
      } finally {
        await renderer.unmount()
      }
    })

    test('bent through its points is one fence; Backspace takes the last point back', async () => {
      const renderer = await armed('curved')
      try {
        await click(0, 0)
        await click(2, 2)
        await click(9, 9)
        await key('Backspace')
        await click(4, 0)
        expect(fences()).toHaveLength(0)
        await key('Enter')
        expect(fences()).toHaveLength(1)
        const path = [
          [0, 0],
          [2, 2],
          [4, 0],
        ]
        expect(fences()[0]).toMatchObject({ path, start: path[0], end: path[2] })
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        expect(useViewer.getState().selection.selectedIds).toEqual([fences()[0]!.id])
      } finally {
        await renderer.unmount()
      }
    })

    test('drawn on a platform keeps to its inset corners and stands on it', async () => {
      const kind = 'test:platform'
      registerNode({
        kind,
        schemaVersion: 1,
        schema: z.object({ type: z.literal(kind) }),
        category: 'site',
        defaults: () => ({}),
        capabilities: {
          surfaces: {
            top: {
              height: 0.4,
              boundary: (_node: unknown, inset = 0) => [
                [inset, inset],
                [4 - inset, inset],
                [4 - inset, 3 - inset],
                [inset, 3 - inset],
              ],
            },
          },
        },
      } as never)
      const deck = { id: 'platform_a', type: kind, parentId: level.id, position: [0, 0, 0] }
      useScene.getState().createNode(deck as never, level.id)
      const renderer = await armed('continuous')
      const snapping = useEditor.getState().snappingModeByContext
      try {
        await act(async () => {
          useEditor.getState().setToolDefaults('fence', { supportSurfaceNodeId: deck.id })
          useEditor.setState({ snappingModeByContext: { ...snapping, wall: 'lines' } })
        })
        await click(0.15, 0.15)
        await click(3.85, 0.15)
        expect(fences()).toHaveLength(1)
        expect(fences()[0]).toMatchObject({
          start: [0.08, 0.08],
          end: [3.92, 0.08],
          supportSurfaceNodeId: deck.id,
        })
        expect(fences()[0]!.supportSlabId).toBeUndefined()
      } finally {
        useEditor.setState({ snappingModeByContext: snapping })
        await renderer.unmount()
      }
    })
  })
