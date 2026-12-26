import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AngleHandle,
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createSceneApi,
  DuctFittingNode,
  DuctSegmentNode,
  type ExtentHandle,
  FenceGateNode,
  FenceNode,
  type FloorplanPalette,
  getFenceControlHandle,
  HedgeNode,
  LevelNode,
  LinesetNode,
  LiquidLineNode,
  nodeRegistry,
  PipeFittingNode,
  PipeSegmentNode,
  type PointHandle,
  registerNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  spatialGridManager,
  TUNING,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  type LineNode,
  linesMeeting,
  pathPointHandles,
  sceneLayout,
  startPlanHandleDrag,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import * as three from 'three'
import { z } from 'zod'
import {
  createAngleDrag,
  createExtentDrag,
  createPointDrag,
} from '../../../editor/src/components/editor/handles/descriptor-drag'
import { NodeArrowHandles } from '../../../editor/src/components/editor/node-arrow-handles'
import {
  FloorplanHandleLayer,
  planHandleDescriptors,
  servesPlanHandles,
} from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { FloorplanRenderProvider } from '../../../editor/src/components/editor-2d/floorplan-render-context'
import { cancelActiveTool } from '../../../editor/src/hooks/use-keyboard'
import { doubleClickHandle } from '../../../editor/src/lib/handle-double-click'
import { curveReshapeScope } from '../../../editor/src/lib/interaction/scope'
import useFloorplanMode from '../../../editor/src/store/use-floorplan-mode'
import { clearHandleReadout, useHandleReadout } from '../../../editor/src/store/use-handle-readout'
import { ductFittingDefinition } from '../duct-fitting/definition'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import { ductSegmentDefinition } from '../duct-segment/definition'
import { fenceDefinition } from '../fence/definition'
import { fenceGateDefinition } from '../fence-feature/definition'
import { hedgeDefinition } from '../hedge/definition'
import { linesetDefinition } from '../lineset/definition'
import { liquidLineDefinition } from '../liquid-line/definition'
import { pipeFittingDefinition } from '../pipe-fitting/definition'
import { pipeSegmentDefinition } from '../pipe-segment/definition'
import { handleEdit } from '../shared/handle-edit'
import { slabDefinition } from '../slab/definition'
import { linkedPortFixture } from './linked-ports'

const dom = new Window()
const site = SiteNode.parse({ id: 'site_path_pts' })
const building = BuildingNode.parse({ id: 'building_path_pts', parentId: site.id })
const level = LevelNode.parse({ id: 'level_path_pts', parentId: building.id })
const VIEWS = ['2d', '3d'] as const

let restore: () => void
let globals: PropertyDescriptorMap
let previous: {
  editor: ReturnType<typeof useEditor.getState>
  viewer: ReturnType<typeof useViewer.getState>
  scene: ReturnType<typeof useScene.getState>
}

beforeEach(() => {
  globals = Object.fromEntries(
    ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'PointerEvent', 'KeyboardEvent'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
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
  nodeRegistry._reset()
  registerNode(fenceDefinition)
  registerNode(fenceGateDefinition)
  registerNode(hedgeDefinition)
  registerNode(linesetDefinition)
  registerNode(liquidLineDefinition)
  registerNode(slabDefinition)
  registerNode(ductFittingDefinition)
  registerNode(ductSegmentDefinition)
  registerNode(pipeFittingDefinition)
  registerNode(pipeSegmentDefinition)
  useScene.getState().setScene(
    {
      [site.id]: { ...site, children: [building.id] },
      [building.id]: { ...building, children: [level.id] },
      [level.id]: level,
    } as never,
    [site.id],
  )
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  const modes = useEditor.getState().snappingModeByContext
  useEditor.setState({
    mode: 'select',
    tool: null,
    workspaceMode: 'edit',
    gridSnapStep: 0.5,
    snappingModeByContext: Object.fromEntries(Object.keys(modes).map((k) => [k, 'off'])),
    viewLayouts: { edit: sceneLayout('split') },
  } as never)
})

afterEach(() => {
  useScene.document.transient.clearAll()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  usePlacementPreview.getState().clear()
  clearHandleReadout()
  restore()
  useInteractionScope.getState().end()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  for (const [k, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, k, descriptor)
    else Reflect.deleteProperty(globalThis, k)
  }
})

const now = <T extends AnyNode>(id: string) => useScene.getState().nodes[id as AnyNodeId] as T
const snapping = (mode: 'lines' | 'off') =>
  useEditor.setState(({ snappingModeByContext: modes }) => ({
    snappingModeByContext: Object.fromEntries(
      Object.keys(modes).map((key) => [key, mode]),
    ) as typeof modes,
  }))
const steps = () => useScene.temporal.getState().pastStates.length
const px = (metres: number) => (metres + 5) * 10

function addNodes(nodes: AnyNode[], parentId: AnyNodeId = level.id as AnyNodeId) {
  useScene.getState().createNodes(
    nodes.map((node) => ({
      node,
      parentId: (node.parentId ?? parentId) as AnyNodeId,
    })),
  )
  useScene.temporal.getState().clear()
}

async function mountPlan(overlay?: ReactNode) {
  const container = dom.document.createElement('div')
  dom.document.body.append(container)
  const root = createRoot(container as unknown as HTMLElement)
  useEditor.setState({ isFloorplanHovered: true })
  await act(async () =>
    root.render(
      <>
        {overlay}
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
  const sceneEl = container.querySelector('[data-floorplan-scene]')!
  Object.assign(sceneEl, { getScreenCTM: () => ({ inverse: () => ({}) }) })
  Object.assign(sceneEl.parentElement!, {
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
    async dispose() {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

type Press = { onPointerDown?: (event: unknown) => void }

async function mountSpace(parentId: string, nodeId: string) {
  const { createRoot: createThreeRoot, extend } = await import('@react-three/fiber')
  extend(three as never)
  const parent = new three.Object3D()
  const object = new three.Object3D()
  parent.add(object)
  sceneRegistry.nodes.set(parentId, parent)
  sceneRegistry.nodes.set(nodeId, object)
  useEditor.setState({ isFloorplanHovered: false })
  const canvas = dom.document.createElement('canvas')
  // The labels of the 3D view mount beside its canvas.
  const labels = dom.document.createElement('div')
  labels.append(canvas)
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
      </>,
    )
  })
  return {
    container: labels,
    grips() {
      const found: { press: Press; pos: [number, number, number] }[] = []
      parent.updateMatrixWorld(true)
      parent.traverse((o) => {
        const handlers = (o as unknown as { __r3f?: { handlers?: Press } }).__r3f?.handlers
        if (handlers?.onPointerDown) {
          const wp = new three.Vector3()
          o.getWorldPosition(wp)
          found.push({ press: handlers, pos: [wp.x, wp.y, wp.z] })
        }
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

function findPointHandle(nodeId: string, field: string): PointHandle<AnyNode> {
  const node = now(nodeId)
  const list = planHandleDescriptors(node, false)
  const handle = list.find((h) => h.kind === 'point' && h.field === field)
  expect(handle, `missing point handle "${field}" on ${node.type}`).toBeDefined()
  return handle as PointHandle<AnyNode>
}

async function dragHandleInView(
  view: (typeof VIEWS)[number],
  nodeId: string,
  field: string,
  from: [number, number],
  to: [number, number],
  altKey = false,
  /** Looks at the handles in 3D, in the order the kind lists them, before the release. */
  look?: (grips: readonly { pos: [number, number, number] }[], fields: readonly unknown[]) => void,
) {
  const node = now(nodeId)
  useViewer.getState().setSelection({ selectedIds: [nodeId as AnyNodeId] })
  useScene.temporal.getState().clear()
  if (view === '2d') {
    const handle = findPointHandle(nodeId, field)
    const gesture = startPlanHandleDrag({
      descriptor: handle,
      nodeId: node.id as AnyNodeId,
      levelId: node.parentId,
      planPoint: from,
      modifiers: { altKey, shiftKey: false },
    })!
    expect(gesture).not.toBeNull()
    gesture.preview({ planPoint: to, modifiers: { altKey, shiftKey: false } })
    const reason = usePlacementPreview.getState().reason ?? useHandleReadout.getState().stop?.reason
    gesture.commit()
    if (gesture.active) gesture.cancel()
    return { reason }
  }
  const handle = findPointHandle(nodeId, field)
  const sceneApi = createSceneApi(useScene)
  const expected3d = handle.placement.position(node, sceneApi)
  const def = nodeRegistry.forNode(node)!
  const allDescriptors = (
    typeof def.handles === 'function' ? def.handles(node as never, sceneApi) : (def.handles ?? [])
  ).filter((d) => !('visible' in d) || d.visible?.(node as never, sceneApi) !== false)
  const handleIdx = allDescriptors.findIndex((d) => d.kind === 'point' && d.field === field)
  expect(handleIdx).toBeGreaterThanOrEqual(0)
  const space = await mountSpace(node.parentId!, node.id)
  try {
    const target = space.grips()[handleIdx]!
    expect(target).toBeDefined()
    expect(target.pos[0]).toBeCloseTo(expected3d[0], 3)
    expect(target.pos[1]).toBeCloseTo(expected3d[1], 3)
    expect(target.pos[2]).toBeCloseTo(expected3d[2], 3)
    const ev = (type: string, x: number, z: number) =>
      new dom.PointerEvent(type, {
        bubbles: true,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: px(x),
        clientY: px(z),
        altKey,
      })
    await act(async () =>
      target.press.onPointerDown!({
        button: 0,
        stopPropagation() {},
        nativeEvent: ev('pointerdown', from[0], from[1]),
      }),
    )
    await act(async () => {
      dom.dispatchEvent(ev('pointermove', to[0], to[1]) as never)
    })
    look?.(
      space.grips(),
      allDescriptors.map((d) => ('field' in d ? d.field : null)),
    )
    const reason = usePlacementPreview.getState().reason ?? useHandleReadout.getState().stop?.reason
    await act(async () => {
      dom.dispatchEvent(ev('pointerup', to[0], to[1]) as never)
    })
    return { reason }
  } finally {
    await space.dispose()
  }
}

test('fence serves all handles through canonical descriptors with no legacy affordances', () => {
  const fence = FenceNode.parse({
    id: 'fence_canon',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
  })
  addNodes([fence])
  expect(servesPlanHandles(fence)).toBe(true)
  expect(fenceDefinition.floorplanAffordances).toBeUndefined()
  expect(fenceDefinition.affordanceTools).toBeUndefined()
})

describe.each(VIEWS)('fence path points in %s', (view) => {
  test('dragging an endpoint carries joined straight and spline siblings, in one undo step', async () => {
    const a = FenceNode.parse({ id: 'fence_a', parentId: level.id, start: [-2, 0], end: [2, 0] })
    const b = FenceNode.parse({ id: 'fence_b', parentId: level.id, start: [2, 0], end: [2, 3] })
    const c = FenceNode.parse({
      id: 'fence_c',
      parentId: level.id,
      start: [-2, 0],
      end: [-2, 3],
      path: [
        [-2, 0],
        [-3, 1.5],
        [-2, 3],
      ],
    })
    addNodes([a, b, c])

    await dragHandleInView(view, a.id, 'end', [2, 0], [3, 1], false)
    expect(now<FenceNode>(a.id).end[0]).toBeCloseTo(3, 4)
    expect(now<FenceNode>(a.id).end[1]).toBeCloseTo(1, 4)
    expect(now<FenceNode>(b.id).start[0]).toBeCloseTo(3, 4)
    expect(now<FenceNode>(b.id).start[1]).toBeCloseTo(1, 4)
    expect(steps()).toBe(1)

    useScene.temporal.getState().undo()
    expect(now<FenceNode>(a.id).end).toEqual([2, 0])
    expect(now<FenceNode>(b.id).start).toEqual([2, 0])

    // Moving start also carries spline sibling c's start and path[0].
    await dragHandleInView(view, a.id, 'start', [-2, 0], [-1, -1], false)
    expect(now<FenceNode>(a.id).start[0]).toBeCloseTo(-1, 4)
    expect(now<FenceNode>(c.id).start[0]).toBeCloseTo(-1, 4)
    expect(now<FenceNode>(c.id).path?.[0]?.[0]).toBeCloseTo(-1, 4)
    expect(steps()).toBe(1)
  })

  test('Alt detaches a fence endpoint from its joined sibling', async () => {
    const a = FenceNode.parse({ id: 'fence_a', parentId: level.id, start: [-2, 0], end: [2, 0] })
    const b = FenceNode.parse({ id: 'fence_b', parentId: level.id, start: [2, 0], end: [2, 3] })
    addNodes([a, b])

    await dragHandleInView(view, a.id, 'end', [2, 0], [3, 1], true)
    expect(now<FenceNode>(a.id).end[0]).toBeCloseTo(3, 4)
    expect(now<FenceNode>(a.id).end[1]).toBeCloseTo(1, 4)
    expect(now<FenceNode>(b.id).start).toEqual([2, 0])
    expect(steps()).toBe(1)
  })

  test('bending a fence with its curveOffset handle commits in one undo step', async () => {
    const a = FenceNode.parse({ id: 'fence_arc', parentId: level.id, start: [-2, 0], end: [2, 0] })
    addNodes([a])

    await dragHandleInView(view, a.id, 'curveOffset', [0, 0], [0, -1], false)
    expect(Math.abs(now<FenceNode>(a.id).curveOffset ?? 0)).toBeCloseTo(1, 3)
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect(now<FenceNode>(a.id).curveOffset ?? 0).toBe(0)
  })

  test('spline fence control point and symmetric tangent handles reshape in one undo step', async () => {
    const spline = FenceNode.parse({
      id: 'fence_spline',
      parentId: level.id,
      start: [-2, 0],
      end: [2, 0],
      path: [
        [-2, 0],
        [0, 1],
        [2, 0],
      ],
      spanModes: ['curve', 'curve'],
    })
    addNodes([spline])

    // Drag middle control point.
    await dragHandleInView(view, spline.id, 'path.1', [0, 1], [0, 2], false)
    expect(now<FenceNode>(spline.id).path?.[1]?.[1]).toBeCloseTo(2, 4)
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect(now<FenceNode>(spline.id).path?.[1]).toEqual([0, 1])

    // Drag OUT tangent handle of point 1.
    const handle = getFenceControlHandle(spline.path!, spline.tangents, 1)
    const outStart: [number, number] = [handle.x * 3, 1 + handle.y * 3]
    await dragHandleInView(view, spline.id, 'tangents.1.out', outStart, [1.5, 1.9], false)
    expect(now<FenceNode>(spline.id).tangents?.[1]?.[0]).toBeCloseTo(0.5, 3)
    expect(now<FenceNode>(spline.id).tangents?.[1]?.[1]).toBeCloseTo(0.3, 3)
    expect(steps()).toBe(1)

    // Drag IN tangent handle of point 1 (mirrored sign).
    const cur = now<FenceNode>(spline.id)
    const h2 = getFenceControlHandle(cur.path!, cur.tangents, 1)
    const inStart: [number, number] = [-h2.x * 3, 1 - h2.y * 3]
    await dragHandleInView(view, spline.id, 'tangents.1.in', inStart, [-1.2, 0.4], false)
    expect(now<FenceNode>(spline.id).tangents?.[1]?.[0]).toBeCloseTo(0.4, 3)
    expect(now<FenceNode>(spline.id).tangents?.[1]?.[1]).toBeCloseTo(0.2, 3)
  })

  test('shortening a fence slides its gate or refuses when it has no room', async () => {
    const host = FenceNode.parse({
      id: 'fence_gated',
      parentId: level.id,
      start: [-2, 0],
      end: [2, 0],
    })
    const gate = FenceGateNode.parse({
      id: 'fence-gate_yard',
      parentId: host.id,
      name: 'Yard',
      center: 3.2,
      width: 1,
    })
    addNodes([host, gate])

    await dragHandleInView(view, host.id, 'end', [2, 0], [1, 0], false)
    expect(now<FenceNode>(host.id).end[0]).toBeCloseTo(1, 4)
    expect(now<ReturnType<typeof FenceGateNode.parse>>(gate.id).center).toBeLessThan(2.5)
    expect(steps()).toBe(1)

    const { reason } = await dragHandleInView(view, host.id, 'end', [1, 0], [-1.5, 0], false)
    expect(reason).toBe('Yard needs this space.')
    expect(now<FenceNode>(host.id).end[0]).toBeCloseTo(1, 4)
  })

  test('curveReshapeScope isolates the bend handle and Escape exits cleanly', async () => {
    const a = FenceNode.parse({
      id: 'fence_curve_scope',
      parentId: level.id,
      start: [-2, 0],
      end: [2, 0],
    })
    addNodes([a])
    useViewer.getState().setSelection({ selectedIds: [a.id as AnyNodeId] })
    if (view === '2d') {
      const mounted = await mountPlan()
      try {
        const grips = () => mounted.container.querySelectorAll('[data-plan-point]')
        const beforeCount = grips().length
        expect(beforeCount).toBeGreaterThan(1)
        await act(async () => useInteractionScope.getState().begin(curveReshapeScope(a.id, 'tool')))
        expect(grips()).toHaveLength(1)
        await act(async () => void cancelActiveTool())
        expect(useInteractionScope.getState().scope.kind).toBe('idle')
        expect(grips()).toHaveLength(beforeCount)
      } finally {
        await mounted.dispose()
      }
    } else {
      const space = await mountSpace(level.id, a.id)
      try {
        const beforeCount = space.grips().length
        expect(beforeCount).toBeGreaterThan(1)
        await act(async () => useInteractionScope.getState().begin(curveReshapeScope(a.id, 'tool')))
        expect(space.grips()).toHaveLength(1)
        await act(async () => void cancelActiveTool())
        expect(useInteractionScope.getState().scope.kind).toBe('idle')
        expect(space.grips()).toHaveLength(beforeCount)
      } finally {
        await space.dispose()
      }
    }
  })

  test('dragging a fence endpoint onto an elevated deck updates supportSlabId', async () => {
    const deck = SlabNode.parse({
      id: 'slab_deck',
      parentId: level.id,
      polygon: [
        [1, -2],
        [4, -2],
        [4, 2],
        [1, 2],
      ],
      elevation: 1.0,
      thickness: 0.1,
    })
    const a = FenceNode.parse({ id: 'fence_lift', parentId: level.id, start: [-2, 0], end: [0, 0] })
    addNodes([deck, a])
    spatialGridManager.handleNodeCreated(deck as AnyNode, level.id)
    try {
      expect(now<FenceNode>(a.id).supportSlabId).toBeUndefined()
      await dragHandleInView(view, a.id, 'end', [0, 0], [3, 0], false)
      expect(now<FenceNode>(a.id).supportSlabId).toBe(deck.id)
      expect(steps()).toBe(1)
      useScene.temporal.getState().undo()
      expect(now<FenceNode>(a.id).supportSlabId).toBeUndefined()
    } finally {
      spatialGridManager.clear()
    }
  })
})

describe.each(VIEWS)('hedge, lineset, and liquid-line path points in %s', (view) => {
  test('hedge path point moves and undoes in one step', async () => {
    const hedge = HedgeNode.parse({
      id: 'hedge_pts',
      parentId: site.id,
      path: [
        [-2, 0],
        [2, 0],
      ],
    })
    addNodes([hedge], site.id as AnyNodeId)

    await dragHandleInView(view, hedge.id, 'path.1', [2, 0], [3, 1], false)
    expect(now<HedgeNode>(hedge.id).path[1]![0]).toBeCloseTo(3, 4)
    expect(now<HedgeNode>(hedge.id).path[1]![1]).toBeCloseTo(1, 4)
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect(now<HedgeNode>(hedge.id).path[1]).toEqual([2, 0])
  })

  test.each([
    ['lineset', LinesetNode],
    ['liquid-line', LiquidLineNode],
  ] as const)(
    '%s path point snaps to a port within reach unless Alt is held',
    async (kind, Schema) => {
      const a = Schema.parse({
        id: `${kind}_a`,
        parentId: level.id,
        path: [
          [-2, 1, 0],
          [0, 1, 0],
        ],
      })
      const b = Schema.parse({
        id: `${kind}_b`,
        parentId: level.id,
        path: [
          [2, 1, 0],
          [4, 1, 0],
        ],
      })
      addNodes([a, b])

      // Move within TUNING.host.connection (0.25 m) of b's start [2, 1, 0].
      const nearX = 2 - TUNING.host.connection * 0.5
      snapping('lines')
      await dragHandleInView(view, a.id, 'path.1', [0, 0], [nearX, 0], false)
      expect(now<LinesetNode>(a.id).path[1]![0]).toBeCloseTo(2, 4)
      expect(steps()).toBe(1)

      useScene.temporal.getState().undo()
      expect(now<LinesetNode>(a.id).path[1]).toEqual([0, 1, 0])

      // Alt bypasses port snap.
      await dragHandleInView(view, a.id, 'path.1', [0, 0], [nearX, 0], true)
      expect(now<LinesetNode>(a.id).path[1]![0]).toBeCloseTo(nearX, 4)
    },
  )
})

test('a kind says who comes along with an end, and Alt leaves them', () => {
  const RibbonSchema = z.object({
    id: z.string(),
    type: z.literal('ribbon'),
    object: z.literal('node').default('node'),
    parentId: z.string().nullable().default(null),
    visible: z.boolean().default(true),
    metadata: z.record(z.string(), z.unknown()).default({}),
    start: z.tuple([z.number(), z.number()]),
    end: z.tuple([z.number(), z.number()]),
  })
  type Ribbon = z.infer<typeof RibbonSchema>
  registerNode({
    kind: 'ribbon',
    schemaVersion: 1,
    schema: RibbonSchema,
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      start: [0, 0],
      end: [2, 0],
    }),
    category: 'structure',
    capabilities: {
      selectable: true,
      movable: { axes: ['x', 'z'] },
      deletable: true,
      duplicable: true,
    },
    handles: (node: Ribbon) =>
      pathPointHandles(node as unknown as LineNode, ['start', 'end'], {
        joined: (n, end, nodes) => linesMeeting(n, [n[end]], nodes),
        plan: (n, patch, scene, { end, detached }) =>
          handleEdit([
            { id: n.id as AnyNodeId, data: patch as Partial<AnyNode> },
            ...(detached ? [] : linesMeeting(n, [n[end!]], scene.nodes())).map((other) => ({
              id: other.id as AnyNodeId,
              data: { start: patch[end!] } as Partial<AnyNode>,
            })),
          ]),
      }),
    presentation: { label: 'Ribbon', description: 'Test ribbon' },
  } as never)

  const r1 = RibbonSchema.parse({
    id: 'ribbon_1',
    type: 'ribbon',
    parentId: level.id,
    start: [0, 0],
    end: [2, 0],
  })
  const r2 = RibbonSchema.parse({
    id: 'ribbon_2',
    type: 'ribbon',
    parentId: level.id,
    start: [2, 0],
    end: [2, 2],
  })
  addNodes([r1 as unknown as AnyNode, r2 as unknown as AnyNode])

  const sceneApi = createSceneApi(useScene)
  const endHandle = findPointHandle(r1.id, 'end')
  const drag = createPointDrag({
    descriptor: endHandle,
    initialNode: now(r1.id),
    nodeId: r1.id as AnyNodeId,
    sceneApi,
    start: [2, 0, 0],
  })
  const patch = drag.move([1, 0, 1], { altKey: false, shiftKey: false })!
  drag.commit?.(patch)
  expect((now(r1.id) as unknown as Ribbon).end).toEqual([3, 1])
  expect((now(r2.id) as unknown as Ribbon).start).toEqual([3, 1])

  // Alt detaches.
  const dragAlt = createPointDrag({
    descriptor: findPointHandle(r1.id, 'end'),
    initialNode: now(r1.id),
    nodeId: r1.id as AnyNodeId,
    sceneApi,
    start: [3, 0, 1],
  })
  const patchAlt = dragAlt.move([1, 0, 0], { altKey: true, shiftKey: false })!
  dragAlt.commit?.(patchAlt)
  expect((now(r1.id) as unknown as Ribbon).end).toEqual([4, 1])
  expect((now(r2.id) as unknown as Ribbon).start).toEqual([3, 1])
})

function addLinkedNodes(nodes: AnyNode[]) {
  addNodes(nodes)
  const linked = linkedPortFixture(useScene.getState().nodes)
  useScene.setState({ nodes: linked })
  useScene.temporal.getState().clear()
}

test('duct-segment and pipe-segment serve all handles through canonical descriptors', () => {
  const duct = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    id: 'duct-segment_canon',
    parentId: level.id,
    path: [
      [0, 1, 0],
      [2, 1, 0],
    ],
  })
  const pipe = PipeSegmentNode.parse({
    ...pipeSegmentDefinition.defaults(),
    id: 'pipe-segment_canon',
    parentId: level.id,
    path: [
      [0, 1, 0],
      [2, 1, 0],
    ],
  })
  addNodes([duct, pipe])
  expect(servesPlanHandles(duct)).toBe(true)
  expect(servesPlanHandles(pipe)).toBe(true)
  expect(ductSegmentDefinition.floorplanAffordances).toBeUndefined()
  expect(ductSegmentDefinition.affordanceTools).toBeUndefined()
  expect(pipeSegmentDefinition.floorplanAffordances).toBeUndefined()
  expect(pipeSegmentDefinition.affordanceTools).toBeUndefined()
})

describe.each(VIEWS)('duct-segment canonical handles in %s', (view) => {
  test('dragging an endpoint carries a joined duct, Alt detaches, and undo is one step', async () => {
    const a = DuctSegmentNode.parse({
      ...ductSegmentDefinition.defaults(),
      id: 'duct-segment_a',
      parentId: level.id,
      path: [
        [-2, 1, 0],
        [0, 1, 0],
      ],
    })
    const b = DuctSegmentNode.parse({
      ...ductSegmentDefinition.defaults(),
      id: 'duct-segment_b',
      parentId: level.id,
      path: [
        [0, 1, 0],
        [2, 1, 0],
      ],
    })
    addLinkedNodes([a, b])

    await dragHandleInView(view, a.id, 'path.1', [0, 0], [1, 0], false)
    expect(now<DuctSegmentNode>(a.id).path[1]![0]).toBeCloseTo(1, 4)
    expect(now<DuctSegmentNode>(b.id).path[0]![0]).toBeCloseTo(1, 4)
    expect(steps()).toBe(1)

    useScene.temporal.getState().undo()
    expect(now<DuctSegmentNode>(a.id).path[1]).toEqual([0, 1, 0])
    expect(now<DuctSegmentNode>(b.id).path[0]).toEqual([0, 1, 0])

    // Alt detaches the endpoint from the joined duct.
    await dragHandleInView(view, a.id, 'path.1', [0, 0], [1, 0], true)
    expect(now<DuctSegmentNode>(a.id).path[1]![0]).toBeCloseTo(1, 4)
    expect(now<DuctSegmentNode>(b.id).path[0]).toEqual([0, 1, 0])
    expect(steps()).toBe(1)
  })

  test('a joined end in hand has one label at it: what Alt does, not the joint too', async () => {
    const duct = (id: string, from: number) =>
      DuctSegmentNode.parse({
        ...ductSegmentDefinition.defaults(),
        id,
        parentId: level.id,
        path: [
          [from, 1, 0],
          [from + 2, 1, 0],
        ],
      })
    const a = duct('duct-segment_a', -2)
    addLinkedNodes([a, duct('duct-segment_b', 0)])
    useViewer.getState().setSelection({ selectedIds: [a.id as AnyNodeId] })
    const shown = view === '2d' ? await mountPlan() : await mountSpace(level.id, a.id)
    const count = (text: string) => shown.container.textContent!.split(text).length - 1
    try {
      expect(count('Linked')).toBe(1)
      let gesture!: NonNullable<ReturnType<typeof startPlanHandleDrag>>
      await act(async () => {
        gesture = startPlanHandleDrag({
          descriptor: findPointHandle(a.id, 'path.1'),
          nodeId: a.id as AnyNodeId,
          levelId: level.id,
          planPoint: [0, 0],
          modifiers: { altKey: false, shiftKey: false },
        })!
        gesture.preview({ planPoint: [1, 0], modifiers: { altKey: false, shiftKey: false } })
      })
      expect(useHandleReadout.getState().items.map(({ text }) => text)).toContain('Alt to detach')
      expect(count('Linked') + count('Free')).toBe(0)
      await act(async () => gesture.cancel())
      expect(count('Linked')).toBe(1)
    } finally {
      await shown.dispose()
    }
  })

  test('endpoint snaps to a compatible duct port unless Alt is held', async () => {
    const a = DuctSegmentNode.parse({
      ...ductSegmentDefinition.defaults(),
      id: 'duct-segment_snap_a',
      parentId: level.id,
      path: [
        [-3, 1, 0],
        [-1, 1, 0],
      ],
    })
    const b = DuctSegmentNode.parse({
      ...ductSegmentDefinition.defaults(),
      id: 'duct-segment_snap_b',
      parentId: level.id,
      path: [
        [1, 1, 0],
        [3, 1, 0],
      ],
    })
    addNodes([a, b])

    const nearX = 1 - TUNING.run.connectionEnd * 0.5
    // Snapping off, only an end a hair away is joined.
    for (const [x, landed] of [
      [nearX, nearX],
      [0.97, 1],
    ] as const) {
      await dragHandleInView(view, a.id, 'path.1', [-1, 0], [x, 0], false)
      expect(now<DuctSegmentNode>(a.id).path[1]![0]).toBeCloseTo(landed, 4)
      useScene.temporal.getState().undo()
    }
    snapping('lines')
    await dragHandleInView(view, a.id, 'path.1', [-1, 0], [nearX, 0], false)
    expect(now<DuctSegmentNode>(a.id).path[1]![0]).toBeCloseTo(1, 4)
    expect(now<DuctSegmentNode>(a.id).links.some((l) => l.target === b.id)).toBe(true)

    useScene.temporal.getState().undo()
    await dragHandleInView(view, a.id, 'path.1', [-1, 0], [nearX, 0], true)
    expect(now<DuctSegmentNode>(a.id).path[1]![0]).toBeCloseTo(nearX, 4)
  })

  test('an end passing a port at another height joins it in space, not on the plan', async () => {
    const duct = (id: string, y: number, x: number) =>
      DuctSegmentNode.parse({
        ...ductSegmentDefinition.defaults(),
        id: `duct-segment_${id}`,
        parentId: level.id,
        path: [
          [x, y, 0],
          [x + 2, y, 0],
        ],
      })
    const [a, b] = [duct('low', 1, -3), duct('high', 1.2, 1)]
    addNodes([a, b])
    snapping('lines')
    await dragHandleInView(view, a.id, 'path.1', [-1, 0], [0.9, 0])
    const { path, links } = now<DuctSegmentNode>(a.id)
    expect(path[1]![1]).toBe(view === '3d' ? 1.2 : 1)
    expect(links.some(({ target }) => target === b.id)).toBe(view === '3d')
  })

  test('dragging the free end of a straight duct re-aims its far elbow and refuses impossible folds', async () => {
    const elbow = DuctFittingNode.parse({
      ...ductFittingDefinition.defaults(),
      id: 'duct-fitting_elbow_reaim',
      parentId: level.id,
      fittingType: 'elbow',
      position: [2, 1, 0],
    })
    const inlet = getDuctFittingPorts(elbow).find((p) => p.id === 'inlet')!
    const collar: [number, number, number] = [...inlet.position]
    const far: [number, number, number] = [
      collar[0] + inlet.direction[0] * 3,
      collar[1],
      collar[2] + inlet.direction[2] * 3,
    ]
    const run = DuctSegmentNode.parse({
      ...ductSegmentDefinition.defaults(),
      id: 'duct-segment_reaim_run',
      parentId: level.id,
      path: [far, collar],
    })
    addLinkedNodes([elbow, run])

    const aside: [number, number] = [
      far[0] - inlet.direction[2] * 0.5,
      far[2] + inlet.direction[0] * 0.5,
    ]
    await dragHandleInView(view, run.id, 'path.0', [far[0], far[2]], aside, false)
    expect(now<DuctFittingNode>(elbow.id).angle).not.toBe(elbow.angle)
    expect(steps()).toBe(1)

    useScene.temporal.getState().undo()
    expect(now<DuctFittingNode>(elbow.id).angle).toBe(elbow.angle)

    // Folding back onto the outlet direction is refused and leaves the scene untouched.
    const outlet = getDuctFittingPorts(elbow).find((p) => p.id === 'outlet')!
    const folded: [number, number] = [2 + outlet.direction[0] * 3, outlet.direction[2] * 3]
    const { reason } = await dragHandleInView(
      view,
      run.id,
      'path.0',
      [far[0], far[2]],
      folded,
      false,
    )
    expect(reason).toBeTruthy()
    expect(now<DuctSegmentNode>(run.id).path[0]).toEqual(far)
    expect(steps()).toBe(0)
  })
})

describe.each(VIEWS)('pipe-segment canonical handles in %s', (view) => {
  test('extending a sloped pipe preserves its grade in one undo step', async () => {
    const pipe = PipeSegmentNode.parse({
      ...pipeSegmentDefinition.defaults(),
      id: 'pipe-segment_grade_run',
      parentId: level.id,
      path: [
        [-2, 2, 0],
        [2, 1.92, 0],
      ],
    })
    addNodes([pipe])

    await dragHandleInView(view, pipe.id, 'path.1', [2, 0], [4, 0], false)
    expect(now<PipeSegmentNode>(pipe.id).path[1]![0]).toBeCloseTo(4, 4)
    expect(now<PipeSegmentNode>(pipe.id).path[1]![1]).toBeCloseTo(1.88, 4)
    expect(steps()).toBe(1)

    useScene.temporal.getState().undo()
    expect(now<PipeSegmentNode>(pipe.id).path[1]).toEqual([2, 1.92, 0])
  })

  test('dragging a pipe endpoint re-aims a far elbow and Alt detaches cleanly', async () => {
    const elbow = PipeFittingNode.parse({
      ...pipeFittingDefinition.defaults(),
      id: 'pipe-fitting_elbow_reaim',
      parentId: level.id,
      position: [2, 1, 0],
    })
    const inlet = pipeFittingDefinition.ports!(elbow).find((p) => p.id === 'inlet')!
    const collar: [number, number, number] = [...inlet.position]
    const far: [number, number, number] = [
      collar[0] + inlet.direction[0] * 3,
      collar[1],
      collar[2] + inlet.direction[2] * 3,
    ]
    const pipe = PipeSegmentNode.parse({
      ...pipeSegmentDefinition.defaults(),
      id: 'pipe-segment_reaim_run',
      parentId: level.id,
      path: [far, collar],
    })
    addLinkedNodes([elbow, pipe])

    const aside: [number, number] = [
      far[0] - inlet.direction[2] * 0.5,
      far[2] + inlet.direction[0] * 0.5,
    ]
    await dragHandleInView(view, pipe.id, 'path.0', [far[0], far[2]], aside, false)
    expect(now<PipeFittingNode>(elbow.id).rotation).not.toEqual(elbow.rotation)
    expect(steps()).toBe(1)

    useScene.temporal.getState().undo()
    await dragHandleInView(view, pipe.id, 'path.0', [far[0], far[2]], aside, true)
    expect(now<PipeFittingNode>(elbow.id).rotation).toEqual(elbow.rotation)
    expect(now<PipeSegmentNode>(pipe.id).path[0]![2]).toBeCloseTo(aside[1], 4)
  })
})

test.each(['pipe-fitting', 'duct-fitting'])(
  'a selected %s has one move point in the plan',
  (kind) => {
    const definition = nodeRegistry.get(kind)!
    for (const fittingType of ['elbow', 'coupling']) {
      const fitting = definition.schema.parse({
        ...definition.defaults(),
        fittingType,
        parentId: level.id,
      }) as AnyNode
      addNodes([fitting])
      const drawn = JSON.stringify(
        definition.floorplan!(
          fitting as never,
          {
            parent: level,
            children: [],
            siblings: [],
            resolve: () => undefined,
            viewState: { selected: true },
          } as never,
        ),
      )
      const ofItsOwn = drawn.split('"move-handle"').length - 1
      const movers = planHandleDescriptors(fitting, false).filter(
        (handle) => handle.kind === 'point' && handle.mover,
      )
      expect([fittingType, ofItsOwn + movers.length]).toEqual([fittingType, 1])
    }
  },
)

// [kind, the points, the one that goes]
test.each([
  [
    'hedge',
    [
      [-2, 0],
      [0, 0],
      [2, 1],
    ],
    1,
  ],
  [
    'hedge',
    [
      [-2, 0],
      [0, 0],
      [2, 1],
    ],
    2,
  ],
  ...(['pipe-segment', 'duct-segment', 'lineset', 'liquid-line'] as const).flatMap((kind) => [
    [
      kind,
      [
        [-2, 2, 0],
        [0, 2, 0],
        [2, 2, 2],
        [4, 2, 2],
      ],
      1,
    ] as const,
    [
      kind,
      [
        [-2, 2, 0],
        [0, 1.96, 0],
        [2, 1.9, 2],
        [4, 1.86, 2],
      ],
      1,
    ] as const,
    [
      kind,
      [
        [-2, 2, 0],
        [0, 1.96, 0],
        [2, 1.9, 2],
        [4, 1.86, 2],
      ],
      3,
    ] as const,
  ]),
] as [string, number[][], number][])(
  'a double click takes a point out of a %s and leaves the others where they are',
  (kind, path, index) => {
    const definition = nodeRegistry.get(kind)!
    const on = kind === 'hedge' ? site.id : level.id
    const line = definition.schema.parse({
      ...definition.defaults(),
      type: kind,
      id: `${kind}_line`,
      parentId: on,
      path,
    }) as AnyNode & { path: number[][] }
    addNodes([line], on as AnyNodeId)
    doubleClickHandle(line, findPointHandle(line.id, `path.${index}`) as never)
    expect(now<typeof line>(line.id).path).toEqual(path.filter((_, i) => i !== index))
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect(now<typeof line>(line.id).path).toEqual(path)
  },
)

test('a point that cannot go says why, and stays', () => {
  // Without its second corner the front edge would run across the notch in the back.
  const polygon = [
    [0, 0],
    [2, -2],
    [4, 0],
    [4, 4],
    [2, -1],
    [0, 4],
  ]
  const floor = SlabNode.parse({ id: 'slab_notched', parentId: level.id, polygon })
  addNodes([floor])
  useFloorplanMode.setState({ notice: null })
  doubleClickHandle(floor, findPointHandle(floor.id, 'polygon.1') as never)
  expect(useFloorplanMode.getState().notice?.message).toBeTruthy()
  expect(now<typeof floor>(floor.id).polygon).toEqual(polygon as never)
  expect(steps()).toBe(0)
})

test('the height arrow of a dragged end goes along with it', async () => {
  const run = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    id: 'duct-segment_riser',
    parentId: level.id,
    path: [
      [-3, 1, 0],
      [-1, 1, 0],
    ],
  })
  addNodes([run])
  let at: readonly number[] = []
  await dragHandleInView('3d', run.id, 'path.1', [-1, 0], [1, 2], false, (grips, fields) => {
    at = grips[fields.indexOf('path.1.y')]!.pos
  })
  expect(at[0]).toBeCloseTo(1, 3)
  expect(at[2]).toBeCloseTo(2, 3)
})

test('3D riser and elevation handles lift duct and pipe vertices and runs in one undo step', () => {
  const duct = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    id: 'duct-segment_riser_test',
    parentId: level.id,
    path: [
      [0, 1, 0],
      [2, 1, 0],
    ],
  })
  const pipe = PipeSegmentNode.parse({
    ...pipeSegmentDefinition.defaults(),
    id: 'pipe-segment_riser_test',
    parentId: level.id,
    path: [
      [0, 1, 2],
      [2, 1, 2],
    ],
  })
  addNodes([duct, pipe])
  const sceneApi = createSceneApi(useScene)

  // Duct per-vertex riser handle lifts path[1].y.
  const ductHandlesList = ductSegmentDefinition.handles!(duct, sceneApi)
  const ductRiser = ductHandlesList.find(
    (h) => h.kind === 'extent' && h.field === 'path.1.y',
  ) as ExtentHandle<AnyNode>
  expect(ductRiser).toBeDefined()
  const riserDrag = createExtentDrag({
    descriptor: ductRiser,
    initialNode: now(duct.id),
    nodeId: duct.id as AnyNodeId,
    sceneApi,
    modifiers: { altKey: false, shiftKey: false },
  })
  const riserPatch = riserDrag.move(2.5, { altKey: false, shiftKey: false })!
  riserDrag.commit?.(riserPatch)
  expect(now<DuctSegmentNode>(duct.id).path[1]![1]).toBeCloseTo(2.5, 4)

  // Whole-run elevation handle lifts the entire pipe.
  const pipeHandlesList = pipeSegmentDefinition.handles!(pipe, sceneApi)
  const pipeElev = pipeHandlesList.find(
    (h) => h.kind === 'extent' && h.field === 'elevation',
  ) as ExtentHandle<AnyNode>
  expect(pipeElev).toBeDefined()
  const elevDrag = createExtentDrag({
    descriptor: pipeElev,
    initialNode: now(pipe.id),
    nodeId: pipe.id as AnyNodeId,
    sceneApi,
    modifiers: { altKey: false, shiftKey: false },
  })
  const elevPatch = elevDrag.move(2.0, { altKey: false, shiftKey: false })!
  elevDrag.commit?.(elevPatch)
  expect(now<PipeSegmentNode>(pipe.id).path[0]![1]).toBeCloseTo(2.0, 4)
  expect(now<PipeSegmentNode>(pipe.id).path[1]![1]).toBeCloseTo(2.0, 4)

  // One end of a sloped duct stops at the floor; the other still goes as far as it is dragged.
  const sloped = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    id: 'duct-segment_sloped',
    parentId: level.id,
    path: [
      [0, 0.2, 6],
      [3, 1, 6],
    ],
  })
  addNodes([sloped])
  const lower = createExtentDrag({
    descriptor: ductSegmentDefinition.handles!(sloped, sceneApi).find(
      (h) => h.kind === 'extent' && h.field === 'elevation',
    ) as ExtentHandle<AnyNode>,
    initialNode: now(sloped.id),
    nodeId: sloped.id as AnyNodeId,
    sceneApi,
    modifiers: { altKey: true, shiftKey: false },
  })
  lower.commit?.(lower.move(0.3, { altKey: true, shiftKey: false })!)
  expect(now<DuctSegmentNode>(sloped.id).path.map(([, y]) => y)).toEqual([0, expect.closeTo(0.7)])

  // Non-round duct exposes a canonical roll AngleHandle.
  const rectDuct = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    id: 'duct-segment_roll_test',
    parentId: level.id,
    shape: 'rect',
    path: [
      [0, 1, 0],
      [2, 1, 0],
    ],
  })
  addNodes([rectDuct])
  const rollHandle = ductSegmentDefinition.handles!(rectDuct, sceneApi).find(
    (h) => h.kind === 'angle' && h.field === 'roll',
  ) as AngleHandle<AnyNode>
  expect(rollHandle).toBeDefined()
  const rollDrag = createAngleDrag({
    descriptor: rollHandle,
    initialNode: now(rectDuct.id),
    nodeId: rectDuct.id as AnyNodeId,
    sceneApi,
  })
  const rollPatch = rollDrag.move(Math.PI / 4, { altKey: true, shiftKey: false })!
  expect((rollPatch as Partial<DuctSegmentNode>).roll).toBeCloseTo(-Math.PI / 4, 4)
})

test('holding Alt mid-drag drops a joined duct from live preview and Escape cancels cleanly', () => {
  const a = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    id: 'duct-segment_live_a',
    parentId: level.id,
    path: [
      [0, 1, 0],
      [2, 1, 0],
    ],
  })
  const b = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    id: 'duct-segment_live_b',
    parentId: level.id,
    path: [
      [2, 1, 0],
      [4, 1, 0],
    ],
  })
  addLinkedNodes([a, b])
  const endHandle = findPointHandle(a.id, 'path.1')
  const gesture = startPlanHandleDrag({
    descriptor: endHandle,
    nodeId: a.id as AnyNodeId,
    levelId: level.id,
    planPoint: [2, 0],
    modifiers: { altKey: false, shiftKey: false },
  })!
  gesture.preview({ planPoint: [3, 0], modifiers: { altKey: false, shiftKey: false } })
  expect(
    (useLiveNodeOverrides.getState().overrides.get(b.id) as { path?: number[][] } | undefined)
      ?.path?.[0]?.[0],
  ).toBeCloseTo(3, 4)

  // Holding Alt drops the joined duct from the live preview immediately.
  gesture.preview({ planPoint: [3.5, 0], modifiers: { altKey: true, shiftKey: false } })
  expect(useLiveNodeOverrides.getState().overrides.get(b.id)).toBeUndefined()
  expect(
    (useLiveNodeOverrides.getState().overrides.get(a.id) as { path?: number[][] } | undefined)
      ?.path?.[1]?.[0],
  ).toBeCloseTo(3.5, 4)

  // Cancelling restores everything with 0 undo steps.
  gesture.cancel()
  expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  expect(now<DuctSegmentNode>(a.id).path[1]).toEqual([2, 1, 0])
  expect(now<DuctSegmentNode>(b.id).path[0]).toEqual([2, 1, 0])
  expect(steps()).toBe(0)
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
})
