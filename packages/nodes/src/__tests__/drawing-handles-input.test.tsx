import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  BeamNode,
  BuildingNode,
  createSceneApi,
  DoorNode,
  emitter,
  type FloorplanPalette,
  getWallMidpointHandlePoint,
  LevelNode,
  nodeRegistry,
  normalizeRoofSegmentTrim,
  type PointHandle,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  DrawingFamilyMoveTool,
  DrawingFamilyTool,
  sceneLayout,
  useEditor,
  useHandleGroup,
  useInteractionScope,
  useKeyboard,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import * as three from 'three'
import { NodeArrowHandles } from '../../../editor/src/components/editor/node-arrow-handles'
import {
  FloorplanHandleLayer,
  planHandleDescriptors,
} from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { FloorplanRegistryActionMenu } from '../../../editor/src/components/editor-2d/floorplan-registry-action-menu'
import { FloorplanRenderProvider } from '../../../editor/src/components/editor-2d/floorplan-render-context'
import { DrawingFamilyPlanPreview } from '../../../editor/src/components/tools/families/drawing-family-tool'
import { cancelActiveTool } from '../../../editor/src/hooks/use-keyboard'
import { curveReshapeScope } from '../../../editor/src/lib/interaction/scope'
import { registryMoveDisabled } from '../../../editor/src/lib/node-action-movement'
import { useHandleReadout } from '../../../editor/src/store/use-handle-readout'
import useWallSnapIndicator from '../../../editor/src/store/use-wall-snap-indicator'
import { beamDefinition } from '../beam/definition'
import { columnDefinition } from '../column/definition'
import { doorDefinition } from '../door/definition'
import { roofDefinition } from '../roof/definition'
import { roofSegmentDefinition } from '../roof-segment/definition'
import { slabDefinition } from '../slab/definition'
import { wallDefinition } from '../wall/definition'
import { windowDefinition } from '../window/definition'
import { click as clickOn } from './press-click'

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
    ['window', 'document', 'Node', 'IS_REACT_ACT_ENVIRONMENT', 'PointerEvent', 'KeyboardEvent'].map(
      (k) => [k, Reflect.get(globalThis, k)],
    ),
  )
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    Node: dom.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
  })
  Object.assign(dom, {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0)
      return 0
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
async function mountPlan(overlay?: ReactNode) {
  const container = dom.document.createElement('div')
  dom.document.body.append(container)
  const root = createRoot(container as unknown as HTMLElement)
  await act(async () =>
    root.render(
      <>
        {overlay}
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
        buttons: type === 'pointerup' ? 0 : 1,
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
test('a side dragged from its middle adds a corner there; Escape takes it back, keeps the selection', async () => {
  const node = SlabNode.parse({ parentId: level.id, polygon: square })
  select(node)
  useEditor.getState().setSnappingMode('polygon', 'off')
  const mounted = await mountPlan()
  // What clears the selection in the plan is a click that reaches the page.
  let clicks = 0
  const clicked = () => clicks++
  dom.document.addEventListener('click', clicked)
  const now = () => (useScene.document.get(node.id) as SlabNode).polygon
  const middle = () =>
    [...mounted.container.querySelectorAll(`[data-node-id="${node.id}"] > g`)].find((glyph) => {
      const dot = glyph.querySelector('circle')
      return Number(dot?.getAttribute('cx')) === 2 && Number(dot?.getAttribute('cy')) === 0
    })!
  const releaseAndClick = async () => {
    await pointer('pointerup', dom, 2, -1)
    await act(async () => void dom.document.body.click())
  }
  try {
    await pointer('pointerdown', middle(), 2, 0)
    await pointer('pointermove', dom, 2, -9)
    await pointer('pointermove', dom, 2, -1)
    expect(useLiveNodeOverrides.getState().get(node.id)).toEqual({
      polygon: [square[0]!, [2, -1], ...square.slice(1)],
    })
    await act(async () =>
      window.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape' }) as never),
    )
    // The button is let go well after the key.
    await new Promise((resolve) => setTimeout(resolve, 350))
    await releaseAndClick()
    expect(now()).toEqual(square)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(clicks).toBe(0)

    await pointer('pointerdown', middle(), 2, 0)
    await pointer('pointermove', dom, 2, -9)
    await pointer('pointermove', dom, 2, -1)
    await releaseAndClick()
    expect(now()).toEqual([square[0]!, [2, -1], ...square.slice(1)])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(now()).toEqual(square)
  } finally {
    dom.document.removeEventListener('click', clicked)
    await mounted.dispose()
  }
})
test('the plan menu leaves the end handles of a short vertical wall free, and goes while one is dragged', async () => {
  // A metre is 40 px; the menu measures 160 by 44.
  const wall = (length: number) =>
    WallNode.parse({ parentId: level.id, start: [0, 0], end: [0, length] })
  const [short, long] = [wall(3), wall(12)]
  useScene.getState().createNodes([
    { node: short, parentId: level.id },
    { node: long, parentId: level.id },
  ])
  useEditor.setState({ isFloorplanHovered: true })
  const frames: FrameRequestCallback[] = []
  const native = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame }
  Object.assign(globalThis, {
    requestAnimationFrame: (cb: FrameRequestCallback) => frames.push(cb),
    cancelAnimationFrame() {},
  })
  const mounted = await mountPlan(<FloorplanRegistryActionMenu />)
  const scene = mounted.container.querySelector('[data-floorplan-scene]')!
  Object.assign(scene.parentElement!, {
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: this.x * 40, y: this.y * 40 }
      },
    }),
  })
  const frame = () =>
    act(async () => {
      for (const run of frames.splice(0)) run(0)
    })
  const shown = () => dom.document.querySelector('.fixed.z-30') as unknown as HTMLElement | null
  const menuTop = async (id: string) => {
    await act(async () => useViewer.getState().setSelection({ selectedIds: [id as never] }))
    await frame()
    const menu = shown()!
    Object.assign(menu, { getBoundingClientRect: () => ({ width: 160, height: 44 }) })
    await frame()
    return Number.parseFloat(menu.style.top)
  }
  try {
    // The upper end is 60 px over the middle, where the menu would be.
    expect(await menuTop(short.id)).toBe(0)
    // Room enough: over the middle.
    expect(await menuTop(long.id)).toBe(240)
    const grip = mounted.container.querySelector(
      `[data-floorplan-handle-layer] [data-node-id="${long.id}"]`,
    )!.children[0]!
    await pointer('pointerdown', grip)
    await pointer('pointermove', dom, 1, 1)
    await frame()
    expect(shown()).toBeNull()
    await pointer('pointerup', dom)
    await frame()
    expect(shown()).not.toBeNull()
  } finally {
    await mounted.dispose()
    Object.assign(globalThis, {
      requestAnimationFrame: native.raf,
      cancelAnimationFrame: native.caf,
    })
    useEditor.setState({ isFloorplanHovered: false })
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

type Press = { onPointerDown?: (event: unknown) => void; onDoubleClick?: (event: unknown) => void }

/** The 3D handles over a scene seen from above: 10 m across 100 px, x to the right, z down. */
async function mountSpace(parentId: string, nodeId: string, tool?: ReactNode) {
  const { createRoot: createThreeRoot, extend } = await import('@react-three/fiber')
  extend(three as never)
  const parent = new three.Object3D(),
    object = new three.Object3D()
  parent.add(object)
  sceneRegistry.nodes.set(parentId, parent)
  sceneRegistry.nodes.set(nodeId, object)
  useEditor.setState({ isFloorplanHovered: false })
  const canvas = dom.document.createElement('canvas')
  Object.assign(canvas, {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  })
  const root = createThreeRoot({} as HTMLCanvasElement)
  const camera = new three.OrthographicCamera(-5, 5, 5, -5, 0.1, 500)
  camera.position.set(0, 100, 0)
  camera.up.set(0, 0, -1)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  Object.assign(camera, { manual: true })
  await root.configure({
    gl: { render() {}, setSize() {}, setPixelRatio() {}, domElement: canvas } as never,
    camera,
    frameloop: 'never',
    size: { width: 100, height: 100, top: 0, left: 0 },
  })
  await act(async () => {
    root.render(
      <>
        <primitive object={parent} />
        <NodeArrowHandles />
        {tool}
      </>,
    )
  })
  return {
    /** The handles that stand in the frame's object (the scene's own by default). */
    grips(frame: three.Object3D = parent) {
      const found: Press[] = []
      frame.traverse((o) => {
        const handlers = (o as unknown as { __r3f?: { handlers?: Press } }).__r3f?.handlers
        if (handlers?.onPointerDown) found.push(handlers)
      })
      return found
    },
    async dispose() {
      await act(async () => root.unmount())
      sceneRegistry.nodes.delete(parentId)
      sceneRegistry.nodes.delete(nodeId)
    },
  }
}
const at = (clientX: number, clientY: number) => ({
  button: 0,
  buttons: 1,
  clientX,
  clientY,
  altKey: true,
})
const grab = (grip: Press, x: number, y: number) =>
  act(async () =>
    grip.onPointerDown!({
      button: 0,
      stopPropagation() {},
      nativeEvent: new dom.PointerEvent('pointerdown', at(x, y)),
    }),
  )
const drag = (type: 'pointermove' | 'pointerup', x: number, y: number) =>
  act(async () => {
    dom.dispatchEvent(new dom.PointerEvent(type, at(x, y)) as never)
  })

function roofScene(data: Partial<RoofSegmentNode> = {}) {
  registerNode(roofDefinition)
  registerNode(roofSegmentDefinition)
  const roof = RoofNode.parse({ id: 'roof_handles', parentId: level.id })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_handles',
    parentId: roof.id,
    width: 8,
    depth: 6,
    ...data,
  })
  useScene.getState().createNodes([
    { node: roof, parentId: level.id },
    { node: segment, parentId: roof.id },
  ])
  return { roof, segment }
}
const selectOnly = (id: string) => {
  useViewer.getState().setSelection({ selectedIds: [id as never] })
  useScene.temporal.getState().clear()
}
const steps = () => useScene.temporal.getState().pastStates.length
const segmentNow = () => useScene.document.get('rseg_handles') as RoofSegmentNode
const trimOf = () => normalizeRoofSegmentTrim(segmentNow())
const openTrim = (open: boolean) =>
  act(async () =>
    useHandleGroup.setState({ active: open ? { nodeId: 'rseg_handles', group: 'trim' } : null }),
  )

test('a roof just drawn is selected with its handles up in both views, its tool ready for the next plane', async () => {
  registerNode(roofDefinition)
  registerNode(roofSegmentDefinition)
  useEditor.setState({ mode: 'build', tool: 'roof' })
  const plan = await mountPlan()
  const roofs = () => useScene.document.byKind('roof') as RoofNode[]
  // Their renderers would register the nodes as they mount.
  const made: string[] = []
  const stop = useScene.subscribe(({ nodes }) => {
    for (const id of Object.keys(nodes)) {
      if (sceneRegistry.nodes.has(id)) continue
      sceneRegistry.nodes.set(id, new three.Object3D())
      made.push(id)
    }
  })
  const space = await mountSpace(level.id, 'roof_drawn', <DrawingFamilyTool />)
  const click = (x: number, z: number) =>
    act(async () =>
      clickOn('grid:click', {
        position: [x, 0, z],
        localPosition: [x, 0, z],
        nativeEvent: { altKey: true } as never,
      }),
    )
  try {
    await click(0, 0)
    await click(4, 3)
    const [roof] = roofs()
    expect(useViewer.getState().selection.selectedIds).toEqual([roof!.id])
    expect(
      plan.container.querySelectorAll(`[data-node-id="${roof!.id}"] [data-plan-point]`).length,
    ).toBe(1)
    expect(space.grips().length).toBeGreaterThanOrEqual(2)
    await click(4, 0)
    await click(8, 3)
    expect(roofs()).toHaveLength(1)
    expect(roofs()[0]!.children).toHaveLength(2)
    // The plane is selected now, with the segment's own handles.
    expect(space.grips(sceneRegistry.nodes.get(roof!.id)).length).toBeGreaterThan(4)
  } finally {
    stop()
    for (const id of made) sceneRegistry.nodes.delete(id)
    await space.dispose()
    await plan.dispose()
  }
})

test('a selected roof shows its handles in both views, and moves from them', async () => {
  const { roof } = roofScene()
  selectOnly(roof.id)
  const plan = await mountPlan()
  const space = await mountSpace(level.id, roof.id)
  try {
    const handles = plan.container.querySelector(`[data-node-id="${roof.id}"]`)!
    const dot = handles.querySelector('circle')!.parentElement!
    const [x, z] = ['cx', 'cy'].map((key) => Number(dot.children[0]!.getAttribute(key)))
    // In front of the footprint, not at its corner or its middle.
    expect(x).toBeCloseTo(0)
    expect(z).toBeGreaterThan(3)
    await pointer('pointerdown', dot, x, z)
    await act(async () => {
      dom.dispatchEvent(
        new dom.PointerEvent('pointermove', {
          buttons: 1,
          clientX: x! + 1,
          clientY: z! + 2,
          altKey: true,
        }) as never,
      )
    })
    await pointer('pointerup', dom)
    const moved = useScene.document.get(roof.id) as RoofNode
    expect(moved.position[0]).toBeCloseTo(1)
    expect(moved.position[2]).toBeCloseTo(2)
    expect(steps()).toBe(1)
    expect(space.grips().length).toBeGreaterThanOrEqual(2)
  } finally {
    await space.dispose()
    await plan.dispose()
  }
})

test('an open trim group swaps the segment arrows for its own; a drag is one undo step', async () => {
  const { roof, segment } = roofScene()
  selectOnly(segment.id)
  const { grips, dispose } = await mountSpace(roof.id, segment.id)
  try {
    const plain = grips().length
    await openTrim(true)
    // Four sides and four corners; a leg's arrow waits for its corner to be cut.
    expect(grips()).toHaveLength(8)
    await grab(grips()[0]!, 10, 50)
    await drag('pointermove', 25, 50)
    expect(steps()).toBe(0)
    expect(trimOf().left).toBe(0)
    await drag('pointerup', 25, 50)
    expect(trimOf().left).toBeCloseTo(1.5, 5)
    expect(steps()).toBe(1)
    // The group stays open for the next side.
    expect(grips()).toHaveLength(8)
    await openTrim(false)
    expect(grips()).toHaveLength(plain)
  } finally {
    await openTrim(false)
    await dispose()
  }
})

test('a wall shortened in 3D past its window keeps it on the wall, and stops where it needs the space', async () => {
  registerNode(doorDefinition)
  registerNode(windowDefinition)
  const own = WallNode.parse({ id: 'wall_open', start: [-4, 0], end: [4, 0], parentId: level.id })
  const on = { parentId: own.id, wallId: own.id }
  useScene.getState().createNodes([
    { node: own, parentId: level.id },
    {
      node: DoorNode.parse({ ...on, id: 'door_open', position: [1, 1.05, 0], width: 0.9 }),
      parentId: own.id,
    },
    {
      node: WindowNode.parse({ ...on, id: 'window_open', position: [2.5, 1.5, 0], width: 1.2 }),
      parentId: own.id,
    },
  ])
  selectOnly(own.id)
  const { grips, dispose } = await mountSpace(level.id, own.id)
  const line = () => useLiveNodeOverrides.getState().get(own.id) as Partial<WallNode> | undefined
  const along = (id: string) =>
    (useLiveTransforms.getState().get(id)?.position ??
      (useScene.document.get(id as never) as WindowNode).position)[0]
  const pull = (type: string, x: number) =>
    act(async () => {
      dom.dispatchEvent(
        new dom.PointerEvent(type, { button: 0, buttons: 1, clientX: x, clientY: 50 }) as never,
      )
    })
  try {
    // The grip of the wall's far end is the one that moves only that end.
    const count = grips().length
    let end = -1
    for (let i = 0; i < count && end < 0; i++) {
      await grab(grips()[i]!, 90, 50)
      await pull('pointermove', 95)
      if (line()?.end?.[0] && line()!.end![0] > 4.2 && (line()!.start?.[0] ?? -4) === -4) end = i
      await act(async () =>
        window.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape' }) as never),
      )
      await pull('pointerup', 95)
    }
    expect(end).toBeGreaterThanOrEqual(0)
    expect(steps()).toBe(0)
    await grab(grips()[end]!, 90, 50)
    // 2.5 m of wall left: the window slides back onto it. 1.5 m: it and the door need 2.1 m.
    await pull('pointermove', 35)
    expect(line()!.end![0]).toBeCloseTo(-1.5)
    expect(along('window_open')).toBeCloseTo(1.9)
    await pull('pointermove', 25)
    expect(line()!.end![0]).toBeCloseTo(-1.9, 3)
    const seen = [along('door_open'), along('window_open')]
    expect(seen[1]).toBeCloseTo(1.5, 3)
    expect(useHandleReadout.getState().stop?.reason).toBe('Window needs this space.')
    await pull('pointerup', 25)
    expect((useScene.document.get(own.id) as WallNode).end[0]).toBeCloseTo(-1.9, 3)
    expect(along('door_open')).toBeCloseTo(seen[0]!, 6)
    expect(along('window_open')).toBeCloseTo(seen[1]!, 6)
    expect(steps()).toBe(1)
  } finally {
    await dispose()
  }
})

test('Escape during a 3D handle drag keeps the click of the release from clearing the selection', async () => {
  const { roof, segment } = roofScene()
  selectOnly(segment.id)
  const { grips, dispose } = await mountSpace(roof.id, segment.id)
  let clicks = 0
  const clicked = () => clicks++
  dom.document.addEventListener('click', clicked)
  try {
    await openTrim(true)
    await grab(grips()[0]!, 10, 50)
    await drag('pointermove', 25, 50)
    await act(async () =>
      window.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape' }) as never),
    )
    await new Promise((resolve) => setTimeout(resolve, 350))
    await drag('pointerup', 25, 50)
    await act(async () => void dom.document.body.click())
    expect(clicks).toBe(0)
    expect(trimOf().left).toBe(0)
    expect(steps()).toBe(0)
    // A new press is its own gesture, and its click counts.
    dom.dispatchEvent(new dom.PointerEvent('pointerdown') as never)
    dom.dispatchEvent(new dom.PointerEvent('pointerup') as never)
    dom.document.body.click()
    expect(clicks).toBe(1)
    // Let go where no click follows, the next press still keeps its own.
    await grab(grips()[0]!, 10, 50)
    await drag('pointermove', 25, 50)
    await act(async () =>
      window.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape' }) as never),
    )
    await drag('pointerup', 25, 50)
    dom.dispatchEvent(new dom.PointerEvent('pointerdown') as never)
    dom.document.body.click()
    expect(clicks).toBe(2)
  } finally {
    dom.document.removeEventListener('click', clicked)
    await openTrim(false)
    await dispose()
  }
})

const cut = {
  frontLeft: 1,
  frontLeftX: 1,
  frontLeftZ: 1,
  backRight: 1,
  backRightX: 1,
  backRightZ: 1,
}

test('a leg dragged to nothing stays in hand to the release, whatever corners are cut', async () => {
  for (const trim of [cut, { backRight: 1, backRightX: 1, backRightZ: 1 }]) {
    const { roof, segment } = roofScene({ trim } as never)
    selectOnly(segment.id)
    const { grips, dispose } = await mountSpace(roof.id, segment.id)
    try {
      await openTrim(true)
      const arrows = grips().length
      // The last corner's X leg: a metre in from the right side, at the back.
      const leg = grips().at(-2)!
      await grab(leg, 80, 20)
      await drag('pointermove', 95, 20)
      // Both its legs are gone from the roof, and it is still the one in hand.
      expect(grips()).toHaveLength(arrows - 1)
      await drag('pointermove', 85, 20)
      expect(useLiveNodeOverrides.getState().get(segment.id)).toMatchObject({
        trim: { backRightX: expect.closeTo(0.5) },
      })
      await drag('pointermove', 95, 20)
      await drag('pointerup', 95, 20)
      expect(trimOf()).toMatchObject({ backRight: 0, backRightX: 0, backRightZ: 0 })
      expect(trimOf().frontLeft).toBe('frontLeft' in trim ? 1 : 0)
      expect(steps()).toBe(1)
    } finally {
      await openTrim(false)
      await dispose()
      useScene.getState().deleteNode(roof.id)
    }
  }
})

test('a double click on a corner makes it whole, in either view', async () => {
  const { roof, segment } = roofScene({ trim: cut } as never)
  selectOnly(segment.id)
  const { grips, dispose } = await mountSpace(roof.id, segment.id)
  const plan = await mountPlan()
  try {
    await openTrim(true)
    // Its corner and its two legs answer; the sides do not.
    const corners = grips().filter((grip) => grip.onDoubleClick)
    expect(corners).toHaveLength(grips().length - 4)
    await act(async () => corners[0]!.onDoubleClick!({ stopPropagation() {} }))
    expect(trimOf()).toMatchObject({ frontLeft: 0, frontLeftX: 0, frontLeftZ: 0, backRight: 1 })
    expect(steps()).toBe(1)
    await act(async () => useScene.temporal.getState().undo())

    // The plan draws the same open group, and nothing of the segment's own arrows.
    const arrows = [...plan.container.querySelectorAll(`[data-node-id="${segment.id}"] > g`)]
    expect(arrows).toHaveLength(12)
    const back = arrows.at(-3)!.querySelector('path[pointer-events="fill"]')!
    await act(async () => {
      back.dispatchEvent(new dom.MouseEvent('dblclick', { bubbles: true }) as never)
    })
    expect(trimOf()).toMatchObject({ frontLeft: 1, backRight: 0, backRightX: 0, backRightZ: 0 })
    expect(steps()).toBe(1)
  } finally {
    await openTrim(false)
    await plan.dispose()
    await dispose()
  }
})

test('a roof plane turns in plan by the step, and freely while Alt is held', async () => {
  const { segment } = roofScene()
  selectOnly(segment.id)
  const plan = await mountPlan()
  try {
    const arrow = () =>
      plan.container.querySelector(`[data-node-id="${segment.id}"] path[pointer-events="stroke"]`)!
    const turn = async (altKey: boolean) => {
      await pointer('pointerdown', arrow(), 5, 0)
      const [x, z] = [5 * Math.cos(0.35), 5 * Math.sin(0.35)]
      await act(async () => {
        dom.dispatchEvent(
          new dom.PointerEvent('pointermove', {
            buttons: 1,
            clientX: x,
            clientY: z,
            altKey,
          }) as never,
        )
      })
      const { rotation } = useLiveTransforms.getState().get(segment.id)!
      await pointer('pointercancel', dom)
      return -rotation
    }
    expect(await turn(false)).toBeCloseTo(Math.PI / 12)
    expect(await turn(true)).toBeCloseTo(0.35)
  } finally {
    await plan.dispose()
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
    // The side's arrow, taken where it stands clear of the middle.
    const edge = mounted.container.querySelector(
      `[data-node-id="${node.id}"] [pointer-events="fill"]`,
    )!
    await pointer('pointerdown', edge, 2, 0)
    await pointer('pointermove', dom, 2, 1.16)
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
        clickOn('grid:click', {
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

test('in the plan a wall has one dot at each end, a quiet one to bend it, and arrows past its ends', async () => {
  const wall = WallNode.parse({ parentId: level.id, start: [-2, 0], end: [2, 0] })
  useScene.getState().createNode(wall, level.id)
  selectOnly(wall.id)
  const plan = await mountPlan()
  try {
    const own = plan.container.querySelector(`[data-node-id="${wall.id}"]`)!
    const dots = [...own.querySelectorAll('[data-plan-point]')].map((dot) => [
      dot.getAttribute('data-plan-point'),
      Math.round(Number(dot.getAttribute('cx')) * 10) / 10,
    ])
    expect(dots).toEqual([
      ['point', -2],
      ['point', 2],
      ['quiet', 0],
    ])
    const past = [...own.querySelectorAll('g[transform]')].flatMap((arrow) => {
      const [x, , turn] = arrow
        .getAttribute('transform')!
        .match(/-?\d[\d.]*(?:e-\d+)?/g)!
        .map(Number)
      return Math.abs(x!) > 2
        ? [[Math.sign(x!), Math.round(Math.cos((turn! * Math.PI) / 180))]]
        : []
    })
    expect(past.sort((a, b) => a[0]! - b[0]!)).toEqual([
      [-1, -1],
      [1, 1],
    ])
  } finally {
    await plan.dispose()
  }
})

test('asked to curve, a wall offers only its bend, clear of the arrow at its foot, and Escape gives the rest back', async () => {
  const wall = WallNode.parse({
    id: 'wall_curving',
    parentId: level.id,
    start: [-2, 0],
    end: [2, 0],
    height: 3,
    thickness: 0.2,
  })
  useScene.getState().createNode(wall, level.id)
  selectOnly(wall.id)
  const now = () => useScene.document.get(wall.id) as WallNode
  const { handles } = nodeRegistry.forNode(wall)!
  const bend = (typeof handles === 'function' ? handles(wall) : handles!).find(
    (handle) => handle.kind === 'point' && handle.field === 'curveOffset',
  )!
  const [, height] = (bend as PointHandle<WallNode>).placement.position(
    wall,
    createSceneApi(useScene),
  )
  expect(height).toBeGreaterThan(1)
  expect(height).toBeLessThan(2)

  const space = await mountSpace(level.id, wall.id)
  const object = sceneRegistry.nodes.get(wall.id)!
  object.position.set(-2, 0, 0)
  object.updateWorldMatrix(true, true)
  const curve = () =>
    act(async () => useInteractionScope.getState().begin(curveReshapeScope(wall.id, 'tool')))
  try {
    const all = space.grips().length
    await curve()
    expect(space.grips()).toHaveLength(1)
    await act(async () => void cancelActiveTool())
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
    expect(useViewer.getState().selection.selectedIds).toEqual([wall.id])
    expect(space.grips()).toHaveLength(all)

    await curve()
    await grab(space.grips()[0]!, 50, 50)
    await drag('pointermove', 50, 58)
    await drag('pointerup', 50, 58)
    expect(Math.abs(now().curveOffset ?? 0)).toBeCloseTo(0.8)
    expect(steps()).toBe(1)
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
    expect(space.grips()).toHaveLength(all)
  } finally {
    await space.dispose()
  }
})

test('a wall reshapes from its own handles in 3D: an end, its bend and its thickness, one undo each', async () => {
  // It runs down the page: its own space is turned from the level's.
  const wall = WallNode.parse({
    id: 'wall_space',
    parentId: level.id,
    start: [1, -2],
    end: [1, 2],
    height: 3,
    thickness: 0.2,
  })
  useScene.getState().createNode(wall, level.id)
  selectOnly(wall.id)
  const now = () => useScene.document.get(wall.id) as WallNode
  const px = (metres: number) => (metres + 5) * 10
  const space = await mountSpace(level.id, wall.id)
  const object = sceneRegistry.nodes.get(wall.id)!
  object.position.set(1, 0, -2)
  object.rotation.y = -Math.PI / 2
  object.updateWorldMatrix(true, true)
  try {
    const [, end, bend, thicker] = space.grips()
    await grab(end!, px(1), px(2))
    await drag('pointermove', px(2.5), px(3))
    expect(useLiveNodeOverrides.getState().get(wall.id)?.end).toEqual([
      expect.closeTo(2.5),
      expect.closeTo(3),
    ])
    expect(now().end).toEqual([1, 2])
    await drag('pointerup', px(2.5), px(3))
    expect(now().end).toEqual([expect.closeTo(2.5), expect.closeTo(3)])
    expect(steps()).toBe(1)
    await act(async () => useScene.temporal.getState().undo())
    expect(now().end).toEqual([1, 2])

    await grab(bend!, px(1), px(0))
    await drag('pointermove', px(1.8), px(0))
    await drag('pointerup', px(1.8), px(0))
    expect(Math.abs(now().curveOffset ?? 0)).toBeCloseTo(0.8)
    // Bent the way it was dragged.
    expect(getWallMidpointHandlePoint(now()).x).toBeCloseTo(1.8)
    await act(async () => useScene.temporal.getState().undo())

    // Face a of a wall running down the page looks left.
    await grab(thicker!, px(0.8), px(-1))
    await drag('pointermove', px(0.6), px(-1))
    await drag('pointerup', px(0.6), px(-1))
    expect(now().thickness).toBeCloseTo(0.6)
  } finally {
    await space.dispose()
  }
})
