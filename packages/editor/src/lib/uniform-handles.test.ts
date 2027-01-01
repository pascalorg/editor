import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AngleHandle,
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  type CanonicalHandleDescriptor,
  ColumnNode,
  clearSceneHistory,
  createSceneApi,
  type ExtentHandle,
  LevelNode,
  nodeRegistry,
  type PointHandle,
  registerNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import type { ThreeEvent } from '@react-three/fiber'
import { BoxGeometry, Mesh, Object3D, OrthographicCamera, Ray, Raycaster, Vector3 } from 'three'
import {
  createAngleDrag,
  createExtentDrag,
  createPointDrag,
} from '../components/editor/handles/descriptor-drag'
import {
  createAngleRayInput,
  createExtentRayInput,
  createPointRayInput,
  pointDragStart,
} from '../components/editor/handles/ray-input'
import {
  type HandleDragStartContext,
  startHandleDrag,
} from '../components/editor/handles/use-handle-drag'
import useEditor from '../store/use-editor'
import useInteractionScope from '../store/use-interaction-scope'
import { compiledNode } from '../test-utils/compiled-node'
import { ROTATE_HANDLE_DRAG_LABEL } from './contextual-help'
import { canDirectRotateNode } from './direct-manipulation'
import { startPlanHandleDrag } from './floorplan/plan-handle-drag'
import { cancelGestures } from './gesture-lifecycle'
import { withGizmoHandles } from './gizmo-handles'
import { documentFrameMatrix } from './handle-frame'
import { resolveRotationKey } from './node-rotation'

// One descriptor per canonical kind, dragged once from the plan and once from
// the 3D rig with the same pointer travel: both commit the same edit, in one
// undo step, with no authored write or stand-in materialisation while previewing.

type Listener = (event: unknown) => void
const listeners = new Map<string, Set<Listener>>()
const fakeWindow = {
  addEventListener: (type: string, listener: Listener) => {
    const set = listeners.get(type) ?? new Set()
    set.add(listener)
    listeners.set(type, set)
  },
  removeEventListener: (type: string, listener: Listener) => listeners.get(type)?.delete(listener),
  requestAnimationFrame: (callback: (time: number) => void) => {
    callback(0)
    return 0
  },
  cancelAnimationFrame: () => {},
}
function fire(type: string, event: object = {}) {
  for (const listener of [...(listeners.get(type) ?? [])]) listener({ type, ...event })
}
const saved = {
  window: globalThis.window,
  document: globalThis.document,
  raf: globalThis.requestAnimationFrame,
  caf: globalThis.cancelAnimationFrame,
}

const LEVEL = 'level_uniform' as AnyNodeId
let columnId = '' as AnyNodeId
let restoreRegistry = () => {}

beforeEach(() => {
  globalThis.window = fakeWindow as unknown as Window & typeof globalThis
  globalThis.document = { body: { style: { cursor: '' } } } as unknown as Document
  globalThis.requestAnimationFrame =
    fakeWindow.requestAnimationFrame as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = () => {}
  listeners.clear()
  cancelGestures('cancel')
  useInteractionScope.getState().end()
  useEditor.setState({
    snappingModeByContext: { ...useEditor.getState().snappingModeByContext, rotation: 'angles' },
  })
  restoreRegistry = nodeRegistry._snapshot()
  // A rotated building, so the plan frame and the world frame differ.
  const building = BuildingNode.parse({
    id: 'building_uniform',
    position: [3, 0, -1],
    rotation: [0, 0.5, 0],
    children: [LEVEL],
  })
  const level = LevelNode.parse({ id: LEVEL, parentId: building.id })
  const column = ColumnNode.parse({
    parentId: LEVEL,
    position: [1, 0, 2],
    rotation: 0.3,
    width: 0.4,
    depth: 0.4,
  })
  columnId = column.id as AnyNodeId
  ;(level as { children: string[] }).children = [column.id]
  useScene
    .getState()
    .setScene({ [building.id]: building, [level.id]: level, [column.id]: column }, [building.id])
  clearSceneHistory()
})

afterEach(() => {
  cancelGestures('cancel')
  useScene.document.transient.clearAll()
  restoreRegistry()
})

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 350))
  globalThis.window = saved.window
  globalThis.document = saved.document
  globalThis.requestAnimationFrame = saved.raf
  globalThis.cancelAnimationFrame = saved.caf
})

const column = () => useScene.getState().nodes[columnId] as ColumnNode
const frame = () => documentFrameMatrix(columnId)
const world = (local: readonly [number, number, number]) =>
  new Vector3(...local).applyMatrix4(frame())
const planOf = (point: Vector3): [number, number] => {
  const p = point.clone().applyMatrix4(documentFrameMatrix(LEVEL).invert())
  return [p.x, p.z]
}
/** A top-down pointer at a world XZ point: client X/Y are world X/Z. */
const rayAt = (x: number, z: number) => new Ray(new Vector3(x, 50, z), new Vector3(0, -1, 0))
const noMods = { altKey: false, shiftKey: false }

const extent: ExtentHandle<AnyNode> = {
  kind: 'extent',
  axis: 'x',
  anchor: 'center',
  min: 0.1,
  currentValue: (n) => (n as ColumnNode).width,
  apply: (_n, width) => ({ width }) as Partial<AnyNode>,
  placement: { position: (n) => [(n as ColumnNode).width / 2 + 0.2, 1, 0] },
}
const angle: AngleHandle<AnyNode> = {
  kind: 'angle',
  axis: 'angular',
  shape: 'rotate',
  apply: (n, delta) => ({ rotation: (n as ColumnNode).rotation - delta }) as Partial<AnyNode>,
  placement: { position: () => [0.5, 0.5, 0.5] },
}
const point: PointHandle<AnyNode> = {
  kind: 'point',
  apply: (_n, position) => ({ position: [...position] }) as Partial<AnyNode>,
  placement: { position: () => [0, 0.02, 0.6] },
}

function handleWorld(descriptor: CanonicalHandleDescriptor) {
  return world(descriptor.placement.position(column(), createSceneApi(useScene)))
}

/** The 3D rig's wiring for each kind: a ray becomes the shared drag's input. */
function session3D(descriptor: CanonicalHandleDescriptor) {
  return ({ event, initialNode, nodeId, sceneApi, rideObject }: HandleDragStartContext) => {
    const handle = descriptor.placement.position(initialNode, sceneApi)
    const grab = rayAt(event.nativeEvent.clientX, event.nativeEvent.clientY)
    const rayOf = (e: PointerEvent) => rayAt(e.clientX, e.clientY)
    if (descriptor.kind === 'extent') {
      const travel = createExtentRayInput({
        descriptor,
        initialNode,
        sceneApi,
        handlePosition: handle,
        frame: rideObject.matrixWorld,
        grabRay: grab,
      })!
      const drag = createExtentDrag({
        descriptor,
        initialNode,
        nodeId,
        sceneApi,
        modifiers: noMods,
      })
      return {
        overrideId: drag.overrideId,
        commit: drag.commit,
        move: ({ event: e, modifiers }: { event: PointerEvent; modifiers: typeof noMods }) =>
          drag.move(drag.initialValue + travel(rayOf(e)) * drag.factor, modifiers),
      }
    }
    if (descriptor.kind === 'angle') {
      const input = createAngleRayInput({
        descriptor,
        node: initialNode,
        sceneApi,
        handlePosition: handle,
        frame: rideObject.matrixWorld,
      })
      const sweep = input.begin(grab.intersectPlane(input.plane, new Vector3())!)
      const drag = createAngleDrag({ descriptor, initialNode, nodeId, sceneApi })
      useInteractionScope
        .getState()
        .begin({ kind: 'handle-drag', nodeId, handle: ROTATE_HANDLE_DRAG_LABEL })
      return {
        overrideId: drag.overrideId,
        onEnd: () => useInteractionScope.getState().endIf((s) => s.kind === 'handle-drag'),
        move: ({ event: e, modifiers }: { event: PointerEvent; modifiers: typeof noMods }) =>
          drag.move(sweep(rayOf(e).intersectPlane(input.plane, new Vector3())!), modifiers),
      }
    }
    const pointDescriptor = descriptor as PointHandle<AnyNode>
    const parentFrame = documentFrameMatrix(initialNode.parentId)
    const input = createPointRayInput({
      descriptor: pointDescriptor,
      handlePosition: handle,
      frame: rideObject.matrixWorld,
      parentFrame,
    })
    const travel = input.begin(grab.intersectPlane(input.plane, new Vector3())!)
    const drag = createPointDrag({
      descriptor: pointDescriptor,
      initialNode,
      nodeId,
      sceneApi,
      start: pointDragStart(initialNode, handle, rideObject.matrixWorld, parentFrame),
    })
    return {
      overrideId: drag.overrideId,
      move: ({ event: e, modifiers }: { event: PointerEvent; modifiers: typeof noMods }) =>
        drag.move(travel(rayOf(e).intersectPlane(input.plane, new Vector3())!), modifiers),
    }
  }
}

function three() {
  return {
    camera: new OrthographicCamera(-1, 1, 1, -1),
    raycaster: new Raycaster(),
    gl: {
      domElement: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    },
  } as unknown as Parameters<typeof startHandleDrag>[2]
}

function drag3D(
  descriptor: CanonicalHandleDescriptor,
  from: Vector3,
  to: Vector3,
  release = true,
  engine?: Parameters<typeof startHandleDrag>[2]['engine'],
) {
  startHandleDrag(
    {
      kind: 'drag',
      cursor: 'move',
      handleIndex: 0,
      node: column(),
      rideObject: new Object3D(),
      dragControls: { onStart() {}, onEnd() {} },
      setIsDragging() {},
      onStart: session3D(descriptor) as never,
    },
    {
      button: 0,
      pointerId: 3,
      stopPropagation: () => {},
      nativeEvent: {
        altKey: false,
        shiftKey: false,
        pointerId: 3,
        clientX: from.x,
        clientY: from.z,
      },
    } as unknown as ThreeEvent<PointerEvent>,
    { ...three(), engine },
    { current: null },
  )
  fire('pointermove', { clientX: to.x, clientY: to.z, altKey: false, shiftKey: false })
  if (release) fire('pointerup', {})
}

function dragPlan(descriptor: CanonicalHandleDescriptor, from: Vector3, to: Vector3) {
  const gesture = startPlanHandleDrag({
    descriptor,
    nodeId: columnId,
    levelId: LEVEL,
    planPoint: planOf(from),
    modifiers: noMods,
  })!
  gesture.preview({ planPoint: planOf(to), modifiers: noMods })
  return gesture
}

/** Pointer travel for each kind, from the handle, in world XZ. */
function travelFor(descriptor: CanonicalHandleDescriptor): [Vector3, Vector3] {
  const from = handleWorld(descriptor)
  if (descriptor.kind === 'extent') {
    // Half a metre along the column's X, plus sideways noise the axis ignores.
    const axis = world([1, 0, 0]).sub(world([0, 0, 0]))
    const side = world([0, 0, 1]).sub(world([0, 0, 0]))
    return [from, from.clone().addScaledVector(axis, 0.5).addScaledVector(side, 0.3)]
  }
  if (descriptor.kind === 'angle') {
    // Swing the grab point 40° about the column origin; the 15° snap makes it 45°.
    const origin = world([0, 0, 0])
    const r = from.clone().sub(origin)
    const a = Math.atan2(r.z, r.x) + (40 * Math.PI) / 180
    const radius = Math.hypot(r.x, r.z)
    return [
      from,
      new Vector3(origin.x + Math.cos(a) * radius, from.y, origin.z + Math.sin(a) * radius),
    ]
  }
  return [from, from.clone().add(new Vector3(0.7, 0, -0.4))]
}

const expected: Record<'extent' | 'angle' | 'point', (start: ColumnNode) => Partial<ColumnNode>> = {
  extent: () => ({ width: 0.4 + 2 * 0.5 }),
  angle: (start) => ({ rotation: start.rotation - Math.PI / 4 }),
  point: (start) => {
    // World travel (0.7, −0.4) in the level frame, which is turned 0.5 rad.
    const d = new Vector3(0.7, 0, -0.4).applyAxisAngle(new Vector3(0, 1, 0), -0.5)
    return { position: [start.position[0] + d.x, start.position[1], start.position[2] + d.z] }
  },
}

function expectEdit(node: ColumnNode, edit: Partial<ColumnNode>) {
  for (const [key, value] of Object.entries(edit)) {
    if (Array.isArray(value)) {
      const actual = node[key as keyof ColumnNode] as number[]
      for (const [i, v] of (value as number[]).entries()) expect(actual[i]).toBeCloseTo(v, 6)
    } else expect(node[key as keyof ColumnNode] as number).toBeCloseTo(value as number, 6)
  }
}

test('an externally driven viewer still previews mouse drags without engine callbacks', () => {
  const before = column()
  const [from, to] = travelFor(extent)
  drag3D(extent, from, to, true, {
    getFrameDemandState: () => ({ mode: null, resting: false, rests: 0, wakes: {} }),
    onFrame() {
      throw new Error('external loop does not run engine callbacks')
    },
    requestFrame() {},
  })
  expectEdit(column(), expected.extent(before))
})

test('3D handle previews take the latest move before drawing, and release drops unsampled motion', () => {
  const before = column()
  const [from, to] = travelFor(extent)
  const frames = new Set<() => void>()
  let requests = 0
  const engine = {
    getFrameDemandState: () => ({ mode: 'on-demand' as const, resting: true, rests: 1, wakes: {} }),
    onFrame(phase: string, fn: (dt: number, now: number) => void) {
      expect(phase).toBe('pre')
      const run = () => fn(1 / 60, 0)
      frames.add(run)
      return () => frames.delete(run)
    },
    requestFrame() {
      requests++
    },
  }
  drag3D(extent, from, from.clone().lerp(to, 0.5), false, engine)
  fire('pointermove', { clientX: to.x, clientY: to.z })
  expect(useLiveNodeOverrides.getState().get(columnId)).toBeUndefined()
  expect(requests).toBe(1)
  expect(frames.size).toBe(1)
  for (const draw of [...frames]) draw()
  expect(column()).toBe(before)
  const preview = useLiveNodeOverrides.getState().get(columnId) as Partial<ColumnNode>
  expect(preview.width).toBeCloseTo(expected.extent(before).width!, 6)
  fire('pointermove', { clientX: from.x, clientY: from.z })
  fire('pointerup')
  expect(frames.size).toBe(0)
  expectEdit(column(), expected.extent(before))
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})

describe.each([
  ['extent', extent],
  ['angle', angle],
  ['point', point],
] as const)('%s descriptor', (kind, descriptor) => {
  test('a plan drag and a 3D drag commit the same edit, one undo step each', () => {
    const start = column()
    const [from, to] = travelFor(descriptor)

    drag3D(descriptor, from, to)
    const from3D = column()
    expectEdit(from3D, expected[kind](start))
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(column()).toEqual(start)

    clearSceneHistory()
    dragPlan(descriptor, from, to).commit()
    const fromPlan = column()
    expectEdit(fromPlan, expected[kind](start))
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(column()).toEqual(start)
  })

  test('a plan gesture previews with no store write or stand-in materialisation; cancel restores', () => {
    const fixture = compiledNode(columnId, 'column', LEVEL)
    const authored = column()
    useScene.getState().invalidateHydration()
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    try {
      const [from, to] = travelFor(descriptor)
      const gesture = dragPlan(descriptor, from, to)
      for (let tick = 1; tick <= 20; tick++)
        gesture.preview({
          planPoint: planOf(from.clone().lerp(to, tick / 20)),
          modifiers: noMods,
        })
      expect(writes).toBe(0)
      expect(fixture.materializations()).toBe(0)
      expect(column()).toBe(authored)
      const live =
        useLiveTransforms.getState().get(columnId) ?? useLiveNodeOverrides.getState().get(columnId)
      expect(live).toBeDefined()
      gesture.cancel('cancel')
      expect(column()).toBe(authored)
      expect(useLiveTransforms.getState().get(columnId)).toBeUndefined()
      expect(useLiveNodeOverrides.getState().get(columnId)).toBeUndefined()
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    } finally {
      stop()
      fixture.dispose()
    }
  })
})

test('a point drag in a turned parent moves the node by the pointer travel, from either view', () => {
  // Re-parent the column under a second, turned column: plan and parent frames now differ.
  const host = ColumnNode.parse({ parentId: LEVEL, position: [2, 0, 0], rotation: 1 })
  const level = useScene.getState().nodes[LEVEL] as LevelNode
  useScene.getState().setScene(
    {
      ...useScene.getState().nodes,
      [host.id]: { ...host, children: [columnId] } as AnyNode,
      [LEVEL]: { ...level, children: [host.id] } as AnyNode,
      [columnId]: { ...column(), parentId: host.id, position: [0.5, 0, 0] } as AnyNode,
    },
    ['building_uniform' as AnyNodeId],
  )
  clearSceneHistory()
  const travel = new Vector3(0.7, 0, -0.4)
  for (const run of [
    (from: Vector3) => drag3D(point, from, from.clone().add(travel)),
    (from: Vector3) => dragPlan(point, from, from.clone().add(travel)).commit(),
  ]) {
    const before = world([0, 0, 0])
    run(handleWorld(point))
    const after = world([0, 0, 0])
    expect(after.x - before.x).toBeCloseTo(travel.x, 6)
    expect(after.z - before.z).toBeCloseTo(travel.z, 6)
    useScene.temporal.getState().undo()
  }
})

describe('gizmo', () => {
  beforeEach(() => {
    registerNode({
      kind: 'column',
      elementBase: true,
      schemaVersion: 4,
      schema: ColumnNode,
      category: 'structure',
      defaults: () => ColumnNode.parse({}),
      capabilities: { movable: { axes: ['x', 'z'] } },
    } as never)
  })

  test('a movable node gets a move point that hands off to the registry mover, and a rotate handle', () => {
    const handles = withGizmoHandles(column(), [])
    const move = handles.find((h) => h.kind === 'point') as PointHandle<AnyNode>
    const rotate = handles.find((h) => h.kind === 'angle') as AngleHandle<AnyNode>
    expect(move?.mover).toBe(true)
    expect(rotate?.shape).toBe('rotate')
    // The mover owns the move: neither view runs a planar drag for it.
    expect(
      startPlanHandleDrag({
        descriptor: move,
        nodeId: columnId,
        levelId: LEVEL,
        planPoint: [0, 0],
        modifiers: noMods,
      }),
    ).toBeNull()
  })

  test('the gizmo rotate is one undo step from either view and snaps to 15°', () => {
    const start = column()
    const rotate = withGizmoHandles(start, []).find((h) => h.kind === 'angle')!
    const [from, to] = travelFor(rotate)
    drag3D(rotate, from, to)
    expect(column().rotation).toBeCloseTo(start.rotation - Math.PI / 4, 6)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    clearSceneHistory()
    dragPlan(rotate, from, to).commit()
    expect(column().rotation).toBeCloseTo(start.rotation - Math.PI / 4, 6)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('Alt frees the rotate handle from the 15° snap', () => {
    const start = column()
    const rotate = withGizmoHandles(start, []).find((h) => h.kind === 'angle')!
    const [from, to] = travelFor(rotate)
    const gesture = startPlanHandleDrag({
      descriptor: rotate,
      nodeId: columnId,
      levelId: LEVEL,
      planPoint: planOf(from),
      modifiers: noMods,
    })!
    gesture.preview({ planPoint: planOf(to), modifiers: { altKey: true, shiftKey: false } })
    gesture.commit()
    expect(column().rotation).toBeCloseTo(start.rotation - (40 * Math.PI) / 180, 6)
  })

  test('a node whose R is its own verb shows no rotate handle', () => {
    restoreRegistry()
    restoreRegistry = nodeRegistry._snapshot()
    registerNode({
      kind: 'column',
      elementBase: true,
      schemaVersion: 4,
      schema: ColumnNode,
      category: 'structure',
      defaults: () => ColumnNode.parse({}),
      capabilities: { movable: { axes: ['x', 'z'] } },
      keyboardActions: { r: { appliesTo: () => true, run: () => {}, verb: 'flip' } },
    } as never)
    const handles = withGizmoHandles(column(), [angle])
    expect(handles.some((h) => h.kind === 'angle')).toBe(false)
    expect(handles.some((h) => h.kind === 'point' && h.mover)).toBe(true)
  })
})

describe('fix round', () => {
  const columnKind = (extra: Record<string, unknown>) =>
    registerNode({
      kind: 'column',
      elementBase: true,
      schemaVersion: 4,
      schema: ColumnNode,
      category: 'structure',
      defaults: () => ColumnNode.parse({}),
      capabilities: { movable: { axes: ['x', 'z'] } },
      ...extra,
    } as never)

  test("a plugin R action that is a turn keeps the kind's declared rotate handle", () => {
    columnKind({ keyboardActions: { r: { appliesTo: () => true, run: () => {} } } })
    expect(withGizmoHandles(column(), [angle]).filter((h) => h.kind === 'angle')).toEqual([angle])
  })

  test('Cmd-drag rotate follows the free-rotation rule', () => {
    columnKind({
      handles: [angle],
      keyboardActions: { r: { appliesTo: () => true, run: () => {}, verb: 'flip' } },
    })
    expect(canDirectRotateNode(column())).toBe(false)
    restoreRegistry()
    restoreRegistry = nodeRegistry._snapshot()
    columnKind({ handles: [angle] })
    expect(canDirectRotateNode(column())).toBe(true)
  })

  test("an extent's related-node previews ride the runner and clear with it, writing nothing", () => {
    const neighbour = ColumnNode.parse({ parentId: LEVEL, position: [3, 0, 0], width: 0.4 })
    const level = useScene.getState().nodes[LEVEL] as LevelNode
    useScene.getState().setScene(
      {
        ...useScene.getState().nodes,
        [neighbour.id]: neighbour,
        [LEVEL]: { ...level, children: [...level.children, neighbour.id] } as AnyNode,
      },
      ['building_uniform' as AnyNodeId],
    )
    clearSceneHistory()
    const fanOut: ExtentHandle<AnyNode> = {
      ...extent,
      previewOverrides: (_n, width) => [[neighbour.id as AnyNodeId, { width }]],
    }
    useScene.getState().invalidateHydration()
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    const [from, to] = travelFor(fanOut)
    const gesture = dragPlan(fanOut, from, to)
    stop()
    expect(writes).toBe(0)
    expect(useLiveNodeOverrides.getState().get(neighbour.id)?.width).toBeCloseTo(1.4)
    gesture.cancel('cancel')
    expect(useLiveNodeOverrides.getState().get(neighbour.id)).toBeUndefined()
  })
})

describe('R / T', () => {
  test('round to the nearest 45° and then step 45°', () => {
    useScene.getState().updateNode(columnId, { rotation: (10 * Math.PI) / 180 })
    const r = resolveRotationKey(column(), 'r', useScene.getState().nodes)
    const t = resolveRotationKey(column(), 't', useScene.getState().nodes)
    expect(r?.kind === 'rotate' && (r.patch as ColumnNode).rotation).toBeCloseTo(Math.PI / 4)
    expect(t?.kind === 'rotate' && (t.patch as ColumnNode).rotation).toBeCloseTo(-Math.PI / 4)
    useScene.getState().updateNode(columnId, { rotation: Math.PI / 4 })
    const again = resolveRotationKey(column(), 'r', useScene.getState().nodes)
    expect(again?.kind === 'rotate' && (again.patch as ColumnNode).rotation).toBeCloseTo(
      Math.PI / 2,
    )
  })

  test('a kind declaring a bounds pivot turns about the centre of its bounds', () => {
    registerNode({
      kind: 'column',
      elementBase: true,
      schemaVersion: 4,
      schema: ColumnNode,
      category: 'structure',
      defaults: () => ColumnNode.parse({}),
      capabilities: { rotatable: { axes: ['y'], pivot: 'bounds' } },
    } as never)
    useScene.getState().updateNode(columnId, { rotation: 0 })
    // Rendered content 2 m along the column's own X: the bounds centre is off its origin.
    const object = new Object3D()
    const mesh = new Mesh(new BoxGeometry(1, 1, 1))
    mesh.position.set(2, 0, 0)
    object.add(mesh)
    object.matrix.copy(frame())
    object.matrix.decompose(object.position, object.quaternion, object.scale)
    object.updateMatrixWorld(true)
    sceneRegistry.nodes.set(columnId, object)
    try {
      const centre = new Vector3(2, 0, 0).applyMatrix4(frame())
      const command = resolveRotationKey(column(), 'r', useScene.getState().nodes)
      expect(command?.kind).toBe('rotate')
      if (command?.kind !== 'rotate') return
      useScene.getState().updateNode(columnId, command.patch)
      const after = new Vector3(2, 0, 0).applyMatrix4(frame())
      expect(after.x).toBeCloseTo(centre.x, 6)
      expect(after.z).toBeCloseTo(centre.z, 6)
      expect(column().rotation).toBeCloseTo(Math.PI / 4)
    } finally {
      sceneRegistry.nodes.delete(columnId)
    }
  })
})
