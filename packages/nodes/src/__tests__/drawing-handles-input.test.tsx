import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  BeamNode,
  BuildingNode,
  emitter,
  type FloorplanPalette,
  LevelNode,
  nodeRegistry,
  registerNode,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  DrawingFamilyMoveTool,
  DrawingFamilyTool,
  sceneLayout,
  useEditor,
  useInteractionScope,
  useKeyboard,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import * as three from 'three'
import { NodeArrowHandles } from '../../../editor/src/components/editor/node-arrow-handles'
import {
  FloorplanHandleLayer,
  planHandleDescriptors,
} from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { FloorplanRenderProvider } from '../../../editor/src/components/editor-2d/floorplan-render-context'
import { DrawingFamilyPlanPreview } from '../../../editor/src/components/tools/families/drawing-family-tool'
import { registryMoveDisabled } from '../../../editor/src/lib/node-action-movement'
import useWallSnapIndicator from '../../../editor/src/store/use-wall-snap-indicator'
import { beamDefinition } from '../beam/definition'
import { columnDefinition } from '../column/definition'
import { slabDefinition } from '../slab/definition'
import { wallDefinition } from '../wall/definition'

const dom = new Window()
const level = LevelNode.parse({ id: 'level_draw_handles', parentId: 'building_draw_handles' })
const building = BuildingNode.parse({ id: 'building_draw_handles', children: [level.id] })
const square = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
] as [number, number][]
let restore: () => void
let globals: Record<string, unknown>
let previous: {
  editor: ReturnType<typeof useEditor.getState>
  viewer: ReturnType<typeof useViewer.getState>
  scene: ReturnType<typeof useScene.getState>
}
beforeEach(() => {
  globals = Object.fromEntries(
    ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'PointerEvent', 'KeyboardEvent'].map((k) => [
      k,
      Reflect.get(globalThis, k),
    ]),
  )
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
  })
  Object.assign(dom, {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    },
    cancelAnimationFrame() {},
  })
  previous = {
    editor: useEditor.getState(),
    viewer: useViewer.getState(),
    scene: useScene.getState(),
  }
  restore = nodeRegistry._snapshot()
  registerNode(slabDefinition)
  registerNode(wallDefinition)
  registerNode(columnDefinition)
  registerNode(beamDefinition)
  useScene.getState().setScene({ [building.id]: building, [level.id]: level }, [building.id])
  useScene.getState().invalidateHydration()
  useEditor.setState({
    mode: 'select',
    tool: null,
    workspaceMode: 'edit',
    viewLayouts: { edit: sceneLayout('split') },
  })
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
})
afterEach(() => {
  useScene.document.transient.clearAll()
  restore()
  useInteractionScope.getState().end()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  for (const [k, v] of Object.entries(globals)) Reflect.set(globalThis, k, v)
})
function Keyboard() {
  useKeyboard()
  return null
}
async function mountPlan() {
  const container = dom.document.createElement('div')
  dom.document.body.append(container)
  const root = createRoot(container as unknown as HTMLElement)
  await act(async () =>
    root.render(
      <>
        <Keyboard />
        <DrawingFamilyMoveTool headless />
        <DrawingFamilyMoveTool />
        <svg>
          <g data-floorplan-scene="">
            <FloorplanRenderProvider
              palette={{} as FloorplanPalette}
              hatchPatternId="hatch"
              sceneRotationDeg={0}
              getSceneRotationDeg={() => 0}
              unitsPerPixel={0.01}
            >
              <FloorplanHandleLayer />
            </FloorplanRenderProvider>
          </g>
        </svg>
      </>,
    ),
  )
  const scene = container.querySelector('[data-floorplan-scene]')!
  Object.assign(scene, { getScreenCTM: () => ({ inverse: () => ({}) }) })
  Object.assign(scene.parentElement!, {
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: this.x, y: this.y }
      },
    }),
  })
  return {
    container,
    dispose: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}
const pointer = (type: string, target: { dispatchEvent(e: never): boolean }, x = 0, y = 0) =>
  act(async () => {
    target.dispatchEvent(
      new dom.PointerEvent(type, {
        bubbles: true,
        button: 0,
        clientX: x,
        clientY: y,
        altKey: false,
      }) as never,
    )
  })
function select(node: SlabNode | BeamNode) {
  useScene.getState().createNode(node, level.id)
  useViewer.getState().setSelection({ selectedIds: [node.id] })
  useScene.temporal.getState().clear()
}
for (const role of ['base', 'platform', 'sunken'] as const)
  test(`${role} plates have no move handle or Move action`, async () => {
    const node = SlabNode.parse({ parentId: level.id, polygon: square, plateRole: role })
    select(node)
    const mounted = await mountPlan()
    try {
      expect(
        planHandleDescriptors(node, false).filter((h) => h.kind === 'point' && h.mover),
      ).toHaveLength(0)
      expect(registryMoveDisabled(node)).toBe(true)
      expect(mounted.container.querySelectorAll('circle')).toHaveLength(0)
    } finally {
      await mounted.dispose()
    }
  })
test('plan double click deletes one corner and undo restores it; pointer detail stays zero', async () => {
  const node = SlabNode.parse({ parentId: level.id, polygon: square })
  select(node)
  const mounted = await mountPlan()
  try {
    const glyph = () => mounted.container.querySelector(`[data-node-id="${node.id}"]`)!.children[0]!
    for (let i = 0; i < 2; i++) {
      await pointer('pointerdown', glyph())
      await pointer('pointerup', dom)
    }
    await act(async () => {
      glyph().dispatchEvent(new dom.MouseEvent('dblclick', { bubbles: true, detail: 2 }) as never)
    })
    expect((useScene.document.get(node.id) as SlabNode).polygon).toHaveLength(3)
    useScene.temporal.getState().undo()
    expect((useScene.document.get(node.id) as SlabNode).polygon).toEqual(square)
  } finally {
    await mounted.dispose()
  }
})
test('hole drawing hides the mounted plan handles', async () => {
  const node = SlabNode.parse({ parentId: level.id, polygon: square })
  select(node)
  useInteractionScope
    .getState()
    .begin({ kind: 'reshaping', nodeId: node.id, reshape: 'hole', holeIndex: -1, driver: 'tool' })
  const mounted = await mountPlan()
  try {
    expect(mounted.container.querySelector('[data-floorplan-handle-layer]')).toBeNull()
  } finally {
    await mounted.dispose()
  }
})
test('mounted beam endpoint catches a wall in grid mode and cannot collapse onto its other end', async () => {
  const node = BeamNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] })
  select(node)
  useScene
    .getState()
    .createNode(
      WallNode.parse({ parentId: level.id, start: [2.13, 1.17], end: [5.13, 1.17] }),
      level.id,
    )
  const mounted = await mountPlan()
  try {
    const glyph = mounted.container.querySelector(`[data-node-id="${node.id}"]`)!.children[0]!
    await pointer('pointerdown', glyph)
    await pointer('pointermove', dom, 2.14, 1.18)
    expect(useLiveNodeOverrides.getState().get(node.id)).toMatchObject({ start: [2.13, 1.17] })
    await pointer('pointerup', dom)
    const moved = useScene.document.get(node.id) as BeamNode
    await pointer(
      'pointerdown',
      mounted.container.querySelector(`[data-node-id="${node.id}"]`)!.children[0]!,
      moved.start[0],
      moved.start[1],
    )
    await pointer('pointermove', dom, 4, 0)
    await pointer('pointerup', dom)
    const final = useScene.document.get(node.id) as BeamNode
    expect(
      Math.hypot(final.end[0] - final.start[0], final.end[1] - final.start[1]),
    ).toBeGreaterThanOrEqual(0.05)
  } finally {
    await mounted.dispose()
  }
})

test('3D double click deletes a corner through the mounted hit mesh', async () => {
  const { createRoot: createThreeRoot, extend } = await import('@react-three/fiber')
  extend(three as never)
  const node = SlabNode.parse({ parentId: level.id, polygon: square })
  select(node)
  const parent = new three.Object3D(),
    object = new three.Object3D()
  parent.add(object)
  sceneRegistry.nodes.set(level.id, parent)
  sceneRegistry.nodes.set(node.id, object)
  useEditor.setState({ isFloorplanHovered: false })
  const canvas = dom.document.createElement('canvas')
  const host = dom.document.createElement('div')
  host.append(canvas)
  dom.document.body.append(host)
  const root = createThreeRoot({} as HTMLCanvasElement)
  const camera = new three.OrthographicCamera(-5, 5, 5, -5, 0.1, 500)
  camera.position.set(0, 100, 0)
  camera.up.set(0, 0, -1)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  await root.configure({
    gl: { render() {}, setSize() {}, setPixelRatio() {}, domElement: canvas } as never,
    camera,
    frameloop: 'never',
    size: { width: 100, height: 100, top: 0, left: 0 },
  })
  await act(async () => {
    root.render(
      <>
        <Keyboard />
        <primitive object={parent} />
        <NodeArrowHandles />
      </>,
    )
  })
  try {
    const targets: three.Object3D[] = []
    parent.traverse((o) => {
      if (
        (o as unknown as { __r3f?: { handlers?: { onPointerDown?: unknown } } }).__r3f?.handlers
          ?.onPointerDown
      )
        targets.push(o)
    })
    const handlers = (
      targets[0] as unknown as { __r3f: { handlers: Record<string, (e: unknown) => void> } }
    ).__r3f.handlers
    expect(handlers.onDoubleClick).toBeDefined()
    await act(async () =>
      handlers.onDoubleClick!({
        stopPropagation() {},
        nativeEvent: new dom.MouseEvent('dblclick', { detail: 2 }),
      }),
    )
    expect((useScene.document.get(node.id) as SlabNode).polygon).toHaveLength(3)
  } finally {
    await act(async () => root.unmount())
    sceneRegistry.nodes.delete(level.id)
    sceneRegistry.nodes.delete(node.id)
    host.remove()
  }
})

test('split slab movement has one pointer owner, rigid previews, detachment and duplicate finalization', async () => {
  const node = SlabNode.parse({
    parentId: level.id,
    polygon: square,
    autoFromWalls: true,
    metadata: { isNew: true },
  })
  select(node)
  // Seed an existing derived outline; fresh-node ingress deliberately detaches copies.
  useScene.setState({ nodes: { ...useScene.getState().nodes, [node.id]: node } })
  expect((useScene.document.get(node.id) as SlabNode).autoFromWalls).toBe(true)
  useEditor.getState().setMovingNode(node)
  const mounted = await mountPlan()
  const svg = mounted.container.querySelector('svg')!
  Object.assign(svg, {
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
    }),
  })
  try {
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    await pointer('pointermove', dom, 1, 1)
    await pointer('pointermove', dom, 3, 2)
    expect(useLiveTransforms.getState().get(node.id)).toMatchObject({ position: [2, 0, 1] })
    expect(useLiveNodeOverrides.getState().get(node.id)).toBeUndefined()
    await act(async () =>
      emitter.emit('grid:move', {
        position: [40, 0, 40],
        localPosition: [40, 0, 40],
        nativeEvent: new dom.PointerEvent('pointermove', {
          clientX: 3,
          clientY: 2,
          altKey: false,
        }) as never,
      }),
    )
    expect(useLiveTransforms.getState().get(node.id)).toMatchObject({ position: [2, 0, 1] })
    expect(writes).toBe(0)
    stop()
    await pointer('pointerup', dom, 3, 2)
    expect(useScene.document.get(node.id)).toMatchObject({
      polygon: [
        [2, 1],
        [6, 1],
        [6, 5],
        [2, 5],
      ],
      autoFromWalls: false,
    })
    expect(useScene.document.get(node.id)?.metadata.isNew).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  } finally {
    await mounted.dispose()
  }
})
test('slab corner and edge use wall snaps without rebuilding targets on every preview and clear the beacon', async () => {
  const node = SlabNode.parse({ parentId: level.id, polygon: square })
  select(node)
  useScene
    .getState()
    .createNode(
      WallNode.parse({ parentId: level.id, start: [2.13, 1.17], end: [5.13, 1.17] }),
      level.id,
    )
  const mounted = await mountPlan()
  const targets = spyOn(useScene.document, 'byParent')
  try {
    const glyph = () => mounted.container.querySelector(`[data-node-id="${node.id}"]`)!.children[0]!
    await pointer('pointerdown', glyph())
    await pointer('pointermove', dom, 2.14, 1.18)
    expect(useLiveNodeOverrides.getState().get(node.id)).toMatchObject({
      polygon: [
        [2.13, 1.17],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    const queries = targets.mock.calls.length
    for (let i = 0; i < 5; i++) await pointer('pointermove', dom, 2.14 + i * 0.001, 1.18)
    expect(targets.mock.calls.length).toBe(queries)
    expect(useWallSnapIndicator.getState().point).not.toBeNull()
    await pointer('pointercancel', dom)
    expect(useWallSnapIndicator.getState().point).toBeNull()
    const edge = mounted.container.querySelector(`[data-node-id="${node.id}"]`)!.children[1]!
    await pointer('pointerdown', edge, 1, 0)
    await pointer('pointermove', dom, 1, 1.16)
    expect(useWallSnapIndicator.getState().point).not.toBeNull()
    await pointer('pointerup', dom)
    expect(useWallSnapIndicator.getState().point).toBeNull()
  } finally {
    targets.mockRestore()
    await mounted.dispose()
  }
})

test('mounted area plan preview closes its outline', async () => {
  useEditor.setState({ tool: 'slab', mode: 'build', viewLayouts: { edit: sceneLayout('2d') } })
  const container = dom.document.createElement('div')
  dom.document.body.append(container)
  const root = createRoot(container as unknown as HTMLElement)
  await act(async () =>
    root.render(
      <>
        <Keyboard />
        <DrawingFamilyTool headless />
        <svg>
          <DrawingFamilyPlanPreview />
        </svg>
      </>,
    ),
  )
  try {
    for (const [x, z] of [
      [0, 0],
      [4, 0],
      [4, 4],
    ])
      await act(async () =>
        emitter.emit('grid:click', {
          position: [x!, 0, z!],
          localPosition: [x!, 0, z!],
          nativeEvent: { altKey: false } as never,
        }),
      )
    expect(container.querySelector('polygon')).not.toBeNull()
    expect(container.querySelector('polyline')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

test('beam endpoint drag exposes angle mode and snaps its direction', async () => {
  const node = BeamNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] })
  select(node)
  useEditor.setState({
    snappingModeByContext: { ...useEditor.getState().snappingModeByContext, wall: 'angles' },
  })
  const mounted = await mountPlan()
  try {
    await pointer(
      'pointerdown',
      mounted.container.querySelector(`[data-node-id="${node.id}"]`)!.children[0]!,
    )
    await pointer('pointermove', dom, 2, 1)
    const start = (useLiveNodeOverrides.getState().get(node.id) as Partial<BeamNode>).start!
    expect(Math.atan2(start[1], start[0] - 4)).toBeCloseTo((5 * Math.PI) / 6)
    await pointer('pointerup', dom)
  } finally {
    await mounted.dispose()
  }
})
