import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from 'bun:test'
import {
  type AngleHandle,
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  BuildingNode,
  type CanonicalHandleDescriptor,
  ColumnNode,
  clearSceneHistory,
  type ExtentHandle,
  type FloorplanPalette,
  LevelNode,
  nodeRegistry,
  type PointHandle,
  registerNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act, createElement } from 'react'
import { createRoot as createDomRoot } from 'react-dom/client'
import { Object3D } from 'three'
import { GROUP_MOVE_DRAG_LABEL } from '../../lib/contextual-help'
import { withGizmoHandles } from '../../lib/gizmo-handles'
import { documentFrameMatrix } from '../../lib/handle-frame'
import useEditor from '../../store/use-editor'
import useInteractionScope from '../../store/use-interaction-scope'
import { sceneLayout } from '../../store/view-layout'
import { compiledNode } from '../../test-utils/compiled-node'
import { FloorplanHandleLayer } from '../editor-2d/floorplan-handle-layer'
import { FloorplanRenderProvider } from '../editor-2d/floorplan-render-context'
import { NodeArrowHandles } from './node-arrow-handles'

// Real descriptors of all four kinds, pressed and dragged on the mounted plan
// layer and the mounted 3D rig with real DOM events: a release commits one
// undo step, a real Escape restores authored state, and previews neither write
// the store, nor enumerate the scene, nor materialise the compiled stand-in.

const LEVEL = 'level_mounted' as const
let actions = 0
const extent: ExtentHandle<AnyNode> = {
  kind: 'extent',
  axis: 'x',
  anchor: 'center',
  min: 0.1,
  currentValue: (n) => (n as ColumnNode).width,
  apply: (_n, width) => ({ width }) as Partial<AnyNode>,
  placement: { position: (n) => [(n as ColumnNode).width / 2 + 0.3, 0.02, 0] },
}
const angle: AngleHandle<AnyNode> = {
  kind: 'angle',
  axis: 'angular',
  shape: 'rotate',
  apply: (n, delta) => ({ rotation: (n as ColumnNode).rotation - delta }) as Partial<AnyNode>,
  placement: { position: () => [0.8, 0.02, 0.8] },
}
const point: PointHandle<AnyNode> = {
  kind: 'point',
  apply: (_n, position) => ({ position: [...position] }) as Partial<AnyNode>,
  placement: { position: () => [0, 0.02, -1] },
}
const action: CanonicalHandleDescriptor = {
  kind: 'action',
  onActivate: (node) => {
    actions++
    useScene.getState().updateNode(node.id as AnyNodeId, { name: `pressed ${actions}` } as never)
  },
  placement: { position: () => [-1, 0.02, 0] },
}
const descriptors = { extent, angle, point, action, gizmo: angle } as const
type Kind = keyof typeof descriptors

const column = () => useScene.getState().nodes[columnId] as ColumnNode
let columnId = '' as AnyNodeId
let restoreRegistry = () => {}
let previousEditor: ReturnType<typeof useEditor.getState>
let previousViewer: ReturnType<typeof useViewer.getState>
let previousScene: ReturnType<typeof useScene.getState>
const dom = new Window()
const saved = new Map<string, unknown>()

beforeAll(() => {
  for (const key of [
    'window',
    'document',
    'IS_REACT_ACT_ENVIRONMENT',
    'PointerEvent',
    'KeyboardEvent',
  ])
    saved.set(key, Reflect.get(globalThis, key))
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
  })
  // Pointer moves are coalesced per animation frame: run frames at once.
  Object.assign(dom, {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    },
    cancelAnimationFrame: () => {},
  })
})
afterAll(() => {
  for (const [key, value] of saved) Reflect.set(globalThis, key, value)
})

beforeEach(() => {
  previousEditor = useEditor.getState()
  previousViewer = useViewer.getState()
  previousScene = useScene.getState()
  restoreRegistry = nodeRegistry._snapshot()
  registerNode({
    kind: 'column',
    elementBase: true,
    schemaVersion: 4,
    schema: ColumnNode,
    category: 'structure',
    defaults: () => ColumnNode.parse({}),
    capabilities: {},
    floorplan: () => ({ kind: 'group', children: [] }),
    handles: [extent, angle, point, action],
  } as unknown as AnyNodeDefinition)
  const building = BuildingNode.parse({ id: 'building_mounted', children: [LEVEL] })
  const level = LevelNode.parse({ id: LEVEL, parentId: building.id })
  const node = ColumnNode.parse({ parentId: LEVEL, position: [0, 0, 0], rotation: 0, width: 0.4 })
  columnId = node.id as AnyNodeId
  ;(level as { children: string[] }).children = [node.id]
  useScene
    .getState()
    .setScene({ [building.id]: building, [level.id]: level, [node.id]: node }, [building.id])
  clearSceneHistory()
  useViewer
    .getState()
    .setSelection({ buildingId: building.id, levelId: LEVEL, selectedIds: [columnId] })
  useEditor.setState({
    mode: 'select',
    tool: null,
    viewLayouts: { edit: sceneLayout('split') },
  } as never)
  useScene.getState().invalidateHydration()
})
afterEach(() => {
  useScene.document.transient.clearAll()
  restoreRegistry()
  useEditor.setState(previousEditor, true)
  useViewer.setState(previousViewer, true)
  useScene.setState(previousScene, true)
})

/** Expectations shared by both views for one press-drag on one descriptor kind. */
async function exercise(
  kind: Kind,
  view: '2d' | '3d',
  press: (at: [number, number]) => Promise<void>,
  move: (to: [number, number]) => Promise<void>,
  release: () => Promise<void>,
  cancel: () => Promise<void>,
  handleAt: [number, number],
  to: [number, number],
  frame: () => void = () => {},
) {
  const fixture = compiledNode(columnId, 'column', LEVEL)
  try {
    if (kind === 'action') {
      const before = column()
      await press(handleAt)
      expect(actions).toBeGreaterThan(0)
      expect(column()).not.toBe(before)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      return
    }
    // Escape restores authored state and leaves no history.
    const authored = column()
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    const enumerations = useScene.document.diagnostics.nodeEnumerations
    await press(handleAt)
    // Scene scans: an enumeration of a node record (the store's or a preview view of it).
    let scans = 0
    const values = Object.values
    const spy = spyOn(Object, 'values').mockImplementation(((record: object) => {
      if (record && typeof record === 'object' && LEVEL in record && columnId in record) scans++
      return values(record)
    }) as typeof Object.values)
    try {
      for (let tick = 1; tick <= 10; tick++) {
        await move([
          handleAt[0] + ((to[0] - handleAt[0]) * tick) / 10,
          handleAt[1] + ((to[1] - handleAt[1]) * tick) / 10,
        ])
        await act(async () => frame())
      }
    } finally {
      spy.mockRestore()
    }
    stop()
    expect(writes).toBe(0)
    expect(scans).toBe(0)
    expect(useScene.document.diagnostics.nodeEnumerations).toBe(enumerations)
    expect(fixture.materializations()).toBe(0)
    expect(column()).toBe(authored)
    expect(
      useLiveTransforms.getState().get(columnId) ?? useLiveNodeOverrides.getState().get(columnId),
    ).toBeDefined()
    await cancel()
    expect(column()).toBe(authored)
    expect(useLiveTransforms.getState().get(columnId)).toBeUndefined()
    expect(useLiveNodeOverrides.getState().get(columnId)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    // A release commits one undo step that undo takes back.
    await press(handleAt)
    await move(to)
    await release()
    expect(column()).not.toEqual(authored)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(column()).toEqual(authored)
  } finally {
    fixture.dispose()
  }
}

const palette = {
  endpointHandleFill: '#fff',
  endpointHandleStroke: '#000',
  endpointHandleHoverStroke: '#00f',
  measurementLabelBackground: '#fff',
  measurementLabelText: '#000',
  measurementStroke: '#000',
} as unknown as FloorplanPalette

describe('mounted plan layer', () => {
  test.each(Object.keys(descriptors) as Kind[])('%s', async (kind) => {
    configureGizmo(kind)
    const container = dom.document.createElement('div')
    dom.document.body.append(container)
    const root = createDomRoot(container as unknown as HTMLElement)
    await act(async () => {
      root.render(
        createElement(
          'svg',
          null,
          createElement(
            'g',
            { 'data-floorplan-scene': '' },
            createElement(FloorplanRenderProvider, {
              palette,
              hatchPatternId: 'hatch',
              sceneRotationDeg: 0,
              getSceneRotationDeg: () => 0,
              unitsPerPixel: 0.01,
              children: createElement(FloorplanHandleLayer),
            }),
          ),
        ),
      )
    })
    // The plan maps client pixels to plan metres 1:1 here (identity screen matrix).
    const scene = dom.document.querySelector('g[data-floorplan-scene]') as unknown as SVGGElement
    const svg = scene.ownerSVGElement as unknown as SVGSVGElement
    Object.assign(scene, { getScreenCTM: () => ({ inverse: () => ({}) }) })
    Object.assign(svg, {
      createSVGPoint: () => ({
        x: 0,
        y: 0,
        matrixTransform() {
          return { x: this.x, y: this.y }
        },
      }),
    })
    const index =
      kind === 'gizmo' ? 1 : (['extent', 'angle', 'point', 'action'] as const).indexOf(kind)
    const glyph = () => {
      const group = container.querySelector(`[data-node-id="${columnId}"]`)!
      const handle = group.children[index]!
      // The drag target: the last child path of a glyph, or the glyph group for dots.
      return (handle.querySelector('[style*="cursor"]') ?? handle) as unknown as Element
    }
    const pointer = (
      type: string,
      target: { dispatchEvent(event: never): boolean },
      [x, y]: [number, number],
    ) =>
      act(async () => {
        target.dispatchEvent(
          new dom.PointerEvent(type, {
            bubbles: true,
            button: 0,
            buttons: 1,
            clientX: x,
            clientY: y,
          }) as never,
        )
      })
    const handleAt: Record<Kind, [number, number]> = {
      extent: [0.5, 0],
      angle: [0.8, 0.8],
      point: [0, -1],
      action: [-1, 0],
      gizmo: [0.8, 0.8],
    }
    const to: Record<Kind, [number, number]> = {
      extent: [1, 0.2],
      angle: [-0.8, 0.8],
      point: [0.6, -0.4],
      action: [-1, 0],
      gizmo: [-0.8, 0.8],
    }
    try {
      await exercise(
        kind,
        '2d',
        (at) => pointer('pointerdown', glyph(), at),
        (at) => pointer('pointermove', dom, at),
        () => pointer('pointerup', dom, [0, 0]),
        () =>
          act(async () => {
            dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape' }) as never)
          }),
        handleAt[kind],
        to[kind],
      )
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})

describe('mounted 3D rig', () => {
  test.each(Object.keys(descriptors) as Kind[])('%s', async (kind) => {
    configureGizmo(kind)
    const { createRoot, extend } = await import('@react-three/fiber')
    const three = await import('three')
    jest.useFakeTimers()
    const level = new Object3D()
    const node = new Object3D()
    level.add(node)
    sceneRegistry.nodes.set(LEVEL, level)
    sceneRegistry.nodes.set(columnId, node)
    useEditor.setState({ isFloorplanHovered: false } as never)
    extend(three as never)
    const gl = {
      render: () => {},
      setSize: () => {},
      setPixelRatio: () => {},
      // In-world labels (drei Html) mount beside the canvas element.
      domElement: Object.assign(dom.document.createElement('canvas'), {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      }),
    }
    const host = dom.document.createElement('div')
    host.append(gl.domElement)
    dom.document.body.append(host)
    // A top-down orthographic camera: client (x, y) px is world (x − 50, y − 50) m.
    const camera = new three.OrthographicCamera(-50, 50, 50, -50, 0.1, 500)
    camera.position.set(0, 100, 0)
    camera.up.set(0, 0, -1)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
    const root = createRoot({} as HTMLCanvasElement)
    await root.configure({
      gl: gl as never,
      camera,
      frameloop: 'never',
      size: { width: 100, height: 100, top: 0, left: 0 },
    })
    let store: ReturnType<typeof root.render> | undefined
    await act(async () => {
      store = root.render(
        createElement(
          'group',
          null,
          createElement('primitive', { object: level }),
          createElement(NodeArrowHandles),
        ),
      )
    })
    const handles = () => {
      const found: Object3D[] = []
      level.traverse((object) => {
        const handlers = (object as { __r3f?: { handlers?: Record<string, unknown> } }).__r3f
          ?.handlers
        if (handlers?.onPointerDown) found.push(object)
      })
      return found
    }
    const toClient = ([x, z]: [number, number]): [number, number] => [x + 50, z + 50]
    const handleAt: Record<Kind, [number, number]> = {
      extent: [0.5, 0],
      angle: [0.8, 0.8],
      point: [0, -1],
      action: [-1, 0],
      gizmo: [0.8, 0.8],
    }
    const to: Record<Kind, [number, number]> = {
      extent: [1, 0.2],
      angle: [-0.8, 0.8],
      point: [0.6, -0.4],
      action: [-1, 0],
      gizmo: [-0.8, 0.8],
    }
    const index =
      kind === 'gizmo' ? 1 : (['extent', 'angle', 'point', 'action'] as const).indexOf(kind)
    const press = async (at: [number, number]) => {
      const [clientX, clientY] = toClient(at)
      const target = handles()[index]!
      const ray = new three.Raycaster()
      ray.setFromCamera(
        new three.Vector2((clientX / 100) * 2 - 1, -(clientY / 100) * 2 + 1),
        camera,
      )
      await act(async () => {
        ;(
          target as unknown as { __r3f: { handlers: { onPointerDown: (e: unknown) => void } } }
        ).__r3f.handlers.onPointerDown({
          button: 0,
          pointerId: 1,
          stopPropagation: () => {},
          ray: ray.ray,
          nativeEvent: new dom.PointerEvent('pointerdown', { button: 0, clientX, clientY }),
        })
      })
    }
    const move = (at: [number, number]) =>
      act(async () => {
        const [clientX, clientY] = toClient(at)
        dom.dispatchEvent(
          new dom.PointerEvent('pointermove', { buttons: 1, clientX, clientY }) as never,
        )
        jest.advanceTimersByTime(20)
      })
    try {
      expect(handles()).toHaveLength(kind === 'gizmo' ? 2 : 4)
      // A pasted object is carried as a selection: its own handles step aside until it is set down.
      const shown = handles().length
      expect(shown).toBeGreaterThan(0)
      const scope = useInteractionScope.getState()
      await act(async () =>
        scope.begin({ kind: 'handle-drag', nodeId: columnId, handle: GROUP_MOVE_DRAG_LABEL }),
      )
      expect(handles()).toHaveLength(0)
      await act(async () => scope.end())
      expect(handles()).toHaveLength(shown)
      await exercise(
        kind,
        '3d',
        press,
        move,
        () =>
          act(async () => {
            dom.dispatchEvent(new dom.PointerEvent('pointerup', {}) as never)
          }),
        () =>
          act(async () => {
            dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape' }) as never)
          }),
        handleAt[kind],
        to[kind],
        // Run the rig's frame loop each tick: its per-frame pose reads must not scan the scene.
        () => store?.getState().advance(performance.now()),
      )
    } finally {
      await act(async () => root.unmount())
      jest.runOnlyPendingTimers()
      jest.useRealTimers()
      sceneRegistry.nodes.delete(LEVEL)
      sceneRegistry.nodes.delete(columnId)
      host.remove()
    }
  })
})

test('what stands in a compiled node keeps its handles on the canvas, where the node is', async () => {
  const { createRoot, extend } = await import('@react-three/fiber')
  const three = await import('three')
  extend(three as never)
  jest.useFakeTimers()
  // A compiled node has only a stand-in, which is on no canvas; its storey is a mounted group.
  const host = ColumnNode.parse({ parentId: LEVEL, position: [2, 0, 3] })
  const { nodes, rootNodeIds } = useScene.getState()
  useScene.getState().setScene(
    {
      ...nodes,
      [host.id]: { ...host, children: [columnId] } as unknown as AnyNode,
      [LEVEL]: { ...nodes[LEVEL as AnyNodeId]!, children: [host.id] } as AnyNode,
      [columnId]: { ...column(), parentId: host.id, position: [1, 0, 0] } as AnyNode,
    },
    rootNodeIds,
  )
  const fixture = compiledNode(host.id, 'column', LEVEL)
  const level = new Object3D()
  sceneRegistry.nodes.set(LEVEL, level)
  sceneRegistry.nodes.set(columnId, new Object3D())
  useEditor.setState({ isFloorplanHovered: false } as never)
  const root = createRoot({} as HTMLCanvasElement)
  try {
    expect(sceneRegistry.nodes.get(host.id)).toBe(fixture.object)
    await root.configure({
      gl: { render() {}, setSize() {}, setPixelRatio() {} } as never,
      frameloop: 'never',
      size: { width: 100, height: 100, top: 0, left: 0 },
    })
    let store: ReturnType<typeof root.render> | undefined
    await act(async () => {
      store = root.render(
        createElement(
          'group',
          null,
          createElement('primitive', { object: level }),
          createElement(NodeArrowHandles),
        ),
      )
    })
    await act(async () => store?.getState().advance(performance.now()))
    const rig = level.children[0]
    expect(rig?.children.length).toBeGreaterThan(0)
    const at = documentFrameMatrix(columnId)
    level.updateWorldMatrix(true, true)
    expect(rig!.matrixWorld.elements[12]).toBeCloseTo(at.elements[12]!)
    expect(rig!.matrixWorld.elements[14]).toBeCloseTo(at.elements[14]!)
    expect(fixture.materializations()).toBe(0)
  } finally {
    await act(async () => root.unmount())
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
    sceneRegistry.nodes.delete(LEVEL)
    sceneRegistry.nodes.delete(columnId)
    fixture.dispose()
  }
})

function configureGizmo(kind: Kind) {
  if (kind !== 'gizmo') return
  const def = nodeRegistry.get('column')!
  registerNode({
    ...def,
    handles: [],
    capabilities: { movable: { axes: ['x', 'z'] }, rotatable: { axes: ['y'] } },
  })
  const handles = withGizmoHandles(column(), [])
  expect(handles).toHaveLength(2)
  expect(handles[1]).toMatchObject({ kind: 'angle', shape: 'rotate' })
}
