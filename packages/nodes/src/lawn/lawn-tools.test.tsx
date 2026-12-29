import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  createSceneApi,
  emitter,
  LawnNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import {
  DRAWING_OUTLINE_EXTENSION_KEY,
  DrawingFamilyMoveTool,
  type DrawingOutlineExtension,
  sceneLayout,
  useDrawingFamilyPreview,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { runHandleGesture } from '../../../editor/src/components/editor/handles/handle-gesture'
import { FloorplanRegisteredToolLayer } from '../../../editor/src/components/editor-2d/floorplan-registered-tool-layer'
import { click as clickOn } from '../__tests__/press-click'
import { useLawnAuthoring } from './brush'
import { lawnDefinition } from './definition'

type Point = [number, number]
const site = SiteNode.parse({ id: 'site_lawn_tools' })
const building = BuildingNode.parse({ id: 'building_lawn_tools', parentId: site.id })
const level = LevelNode.parse({ id: 'level_lawn_tools', parentId: building.id })
site.children = [building.id]
building.children = [level.id]
const square: Point[] = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]
const lawnOutline = lawnDefinition.extensions![
  DRAWING_OUTLINE_EXTENSION_KEY
] as DrawingOutlineExtension
let planBrushMounts = 0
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
  registerNode({
    ...lawnDefinition,
    extensions: {
      ...lawnDefinition.extensions,
      // Only a mounted stroke reads the brush, so the test sees which plan tool owns input.
      [DRAWING_OUTLINE_EXTENSION_KEY]: {
        ...lawnOutline,
        brush: {
          ...lawnOutline.brush!,
          radius: () => {
            planBrushMounts++
            return 0.5
          },
        },
      } satisfies DrawingOutlineExtension,
    },
  } as typeof lawnDefinition)
  planBrushMounts = 0
  setScene()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useEditor.setState({
    mode: 'build',
    tool: 'lawn',
    workspaceMode: 'edit',
    viewLayouts: { edit: sceneLayout('2d') },
    continuationByContext: { ...previous.editor.continuationByContext, point: 'once' },
    toolDefaults: {},
  })
  for (const context of ['item', 'structural', 'polygon'] as const)
    useEditor.getState().setSnappingMode(context, 'off')
  useLawnAuthoring.setState({ mode: 'area' })
})
afterEach(() => {
  restore()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  useInteractionScope.getState().end()
  useLawnAuthoring.setState({ mode: 'area' })
  for (const [key, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

function setScene(...extra: AnyNode[]) {
  const nodes: AnyNode[] = [
    { ...site, children: [building.id, ...extra.map((node) => node.id)] } as AnyNode,
    building,
    level,
    ...extra,
  ]
  useScene.getState().setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), [site.id])
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
}

const grid = (x: number, z: number, extra = {}) =>
  ({
    position: [x, 0, z],
    localPosition: [x, 0, z],
    nativeEvent: { altKey: true, ...extra },
  }) as never
const click = (x: number, z: number, extra = {}) =>
  act(async () => clickOn('grid:click', grid(x, z, extra)))
/** The plan layer in a real DOM: its outline preview is SVG. */
async function mountPlan() {
  const dom = new Window()
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'navigator',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const before = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  for (const key of keys)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'window' ? dom : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom[key],
    })
  const container = dom.document.createElement('div')
  const root = createRoot(container as unknown as HTMLElement)
  await act(async () =>
    root.render(
      <svg>
        <FloorplanRegisteredToolLayer />
      </svg>,
    ),
  )
  return {
    async unmount() {
      await act(async () => root.unmount())
      keys.forEach((key, index) => {
        const descriptor = before[index]
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
      })
      await dom.happyDOM.close()
    },
  }
}
const lawns = () => useScene.document.byKind('lawn') as LawnNode[]
const history = () => useScene.temporal.getState().pastStates.length

test('2D: area mode draws a lawn outline end to end; paint mode hands the plan to the brush', async () => {
  const renderer = await mountPlan()
  try {
    for (const [x, z] of [
      [1, 1],
      [5, 1],
      [5, 4],
    ] satisfies Point[])
      await click(x, z)
    expect(planBrushMounts).toBe(0)
    await click(1, 1)
    expect(lawns()).toHaveLength(1)
    expect(lawns()[0]).toMatchObject({
      parentId: site.id,
      outline: [
        [1, 1],
        [5, 1],
        [5, 4],
      ],
    })
    expect(history()).toBe(1)

    // Paint mode: the readiness gate gives the plan to the lawn's brush, so clicks draw nothing.
    useEditor.setState({ mode: 'build', tool: 'lawn' })
    await act(async () => useLawnAuthoring.setState({ mode: 'brush' }))
    await act(async () => {})
    expect(planBrushMounts).toBeGreaterThan(0)
    for (const [x, z] of [
      [7, 7],
      [9, 7],
      [9, 9],
      [7, 7],
    ] satisfies Point[])
      await click(x, z)
    expect(lawns()).toHaveLength(1)
    expect(useDrawingFamilyPreview.getState().preview?.points.length ?? 0).toBe(0)
  } finally {
    await renderer.unmount()
  }
})

test('2D: an outline the renderer cannot build is refused with a translated reason', async () => {
  const renderer = await mountPlan()
  try {
    // Entirely outside the 30 m Site: no lawn ground remains.
    for (const [x, z] of [
      [40, 40],
      [44, 40],
      [44, 44],
    ] satisfies Point[])
      await click(x, z)
    expect(useDrawingFamilyPreview.getState().preview?.reason).toBe(
      'No lawn ground remains inside this outline. Keep it clear of buildings, paving and other ground.',
    )
    await click(40, 40)
    expect(lawns()).toHaveLength(0)
    expect(history()).toBe(0)
  } finally {
    await renderer.unmount()
  }
})

function cornerDrag(lawn: LawnNode, index: number, to: Point) {
  const handle = lawnDefinition.handles!(lawn)[index * 3]!
  if (handle.kind !== 'point') throw new Error('Expected a corner handle')
  const sceneApi = createSceneApi(useScene)
  const running = runHandleGesture<Point>(
    {
      overrideId: lawn.id,
      move: ([x, z]) =>
        handle.apply(lawn, [x, 0, z], sceneApi, {
          altKey: true,
          shiftKey: false,
          ctrlKey: false,
          metaKey: false,
        }) as Partial<AnyNode>,
    },
    { nodeId: lawn.id, onEnd() {} },
  )
  running.preview(to)
  return running
}

test('outline handles preview without writes and refuse boundaries the renderer cannot build', () => {
  const lawn = LawnNode.parse({ id: 'lawn_handles', parentId: site.id, outline: square })
  setScene(lawn)
  const before = useScene.getState().nodes
  const grown = cornerDrag(lawn, 1, [5, 0])
  expect(useScene.getState().nodes).toBe(before)
  expect(usePlacementPreview.getState().valid).toBe(true)
  grown.commit()
  expect(lawns()[0]!.outline[1]).toEqual([5, 0])
  expect(history()).toBe(1)
  useScene.temporal.getState().undo()

  // Dragging a corner across the opposite edge crosses the outline.
  const crossed = cornerDrag(lawns()[0]!, 2, [-2, 2])
  expect(usePlacementPreview.getState().valid).toBe(false)
  expect(usePlacementPreview.getState().reason).toBe(
    'This outline cannot make a lawn. Keep its edges from crossing and give it some area.',
  )
  crossed.commit()
  expect(lawns()[0]!.outline).toEqual(square)
  expect(history()).toBe(0)
})

async function moveLawn(lawn: LawnNode, to: Point) {
  useEditor.setState({ tool: null, mode: 'select', viewLayouts: { edit: sceneLayout('3d') } })
  useEditor.getState().setMovingNode(lawn)
  useEditor.getState().setPlacementDragMode(true)
  const renderer = await create(<DrawingFamilyMoveTool />)
  await act(async () => emitter.emit('grid:move', grid(2, 2)))
  await act(async () => emitter.emit('grid:move', grid(...to)))
  await act(async () => window.dispatchEvent(Object.assign(new Event('pointerup'), { button: 0 })))
  return renderer
}

test('moving a lawn carries its outline and Site-space strokes together in one undo step', async () => {
  const strokes = [{ radiusM: 0.5, effect: 'bare', strength: 1, points: [[1, 1]] }] as const
  const lawn = LawnNode.parse({ id: 'lawn_move', parentId: site.id, outline: square, strokes })
  setScene(lawn)
  const renderer = await moveLawn(lawn, [3, 4])
  try {
    expect(lawns()[0]!.outline[0]).toEqual([1, 2])
    expect(lawns()[0]!.strokes[0]!.points).toEqual([[2, 3]])
    expect(history()).toBe(1)
    useScene.temporal.getState().undo()
    expect(lawns()[0]!.outline).toEqual(square)
    expect(lawns()[0]!.strokes).toEqual(lawn.strokes)
  } finally {
    await renderer.unmount()
  }
})

test('a move onto ground with no lawn left is refused, never saved as an empty lawn', async () => {
  const lawn = LawnNode.parse({ id: 'lawn_move_off', parentId: site.id, outline: square })
  setScene(lawn)
  const renderer = await moveLawn(lawn, [42, 42])
  try {
    expect(usePlacementPreview.getState().valid).toBe(false)
    expect(usePlacementPreview.getState().reason).toBe(
      'No lawn ground remains inside this outline. Keep it clear of buildings, paving and other ground.',
    )
    expect(lawns()[0]!.outline).toEqual(square)
    expect(history()).toBe(0)
  } finally {
    await renderer.unmount()
  }
})
