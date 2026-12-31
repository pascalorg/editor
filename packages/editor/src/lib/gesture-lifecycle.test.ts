import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  createZone,
  generateId,
  initSpaceDetectionSync,
  LevelNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import {
  registerViewportTelemetryCollector,
  useViewer,
  ViewportTelemetryCollector,
  type ViewportTelemetryEvent,
} from '@pascal-app/viewer'
import type { ThreeEvent } from '@react-three/fiber'
import { createElement } from 'react'
import { BoxGeometry, Mesh, Object3D, OrthographicCamera, Raycaster } from 'three'
import { armGroupMove3d } from '../components/editor/group-move-3d'
import { startHandleDrag } from '../components/editor/handles/use-handle-drag'
import { runHistoryShortcut } from '../hooks/use-keyboard'
import useEditor from '../store/use-editor'
import useFloorplanMode from '../store/use-floorplan-mode'
import useInteractionScope from '../store/use-interaction-scope'
import { withSelectionHarness } from '../test-utils/selection-harness'
import { createEditorApi } from './editor-api'
import {
  FLOOR_PAINT_REGION_HANDLE,
  pressFloorRegion,
  useFloorRegionDraft,
} from './floor-region-session'
import { floorRegionSnapTargets } from './floor-region-snap'
import {
  beginGesture,
  cancelGestures,
  hasLiveGestures,
  liveGestureKinds,
  useGestureLifecycleOwner,
} from './gesture-lifecycle'
import { isPressHeld } from './held-press'
import { runUndo } from './history'
import { usePaintRegionMode } from './paint-region-mode'
import { holdPlacementDrag, onPlacementDragEnd } from './placement-drag-release'
import { startRoomDivide } from './room-divide-session'
import {
  getActiveRoomHandleDrag,
  ROOM_ELEVATION_DRAG_LABEL,
  runRoomHandleDrag,
} from './room-handle-drag'
import { applyRoomPlan } from './room-structure-commands'
import { startRoomTransform, useRoomTransform } from './room-transform-session'
import {
  activeWallRegionGesture,
  pressWallRegion,
  useWallPaintRegionSession,
  WALL_PAINT_REGION_HANDLE,
} from './wall-paint-region-session'

// Every gesture kind × every cancel trigger: the lifecycle owner must end the
// gesture synchronously, drop its own state, and release its own scope.

const LEVEL = 'level_lifecycle'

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

let zoneId = ''
let wallId = ''
let stopSpaces = () => {}

function nodes() {
  return useScene.getState().nodes
}

function installGlobals() {
  globalThis.window = fakeWindow as unknown as Window & typeof globalThis
  globalThis.document = { body: { style: { cursor: '' } } } as unknown as Document
  globalThis.requestAnimationFrame =
    fakeWindow.requestAnimationFrame as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = () => {}
}

beforeEach(() => {
  installGlobals()
  listeners.clear()
  cancelGestures('cancel')
  useInteractionScope.getState().end()
  const building = BuildingNode.parse({ id: 'building_lifecycle', children: [LEVEL] })
  const level = LevelNode.parse({ id: LEVEL, parentId: building.id })
  useScene.setState({
    nodes: { [building.id]: building, [level.id]: level },
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    materials: {},
    collections: {},
    readOnly: false,
  })
  useScene.temporal.getState().resume()
  stopSpaces = initSpaceDetectionSync(useScene, {
    getState: () => ({ spaces: {}, setSpaces: () => {} }),
  })
  const plan = createZone(nodes(), {
    levelId: LEVEL,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
    enclose: true,
    mintId: generateId,
  })
  applyRoomPlan(plan)
  zoneId = plan.zoneId
  wallId = Object.values(nodes()).find((node): node is WallNode => node.type === 'wall')!.id
  // A change the history can undo, so `runUndo` really jumps.
  clearSceneHistory()
  useScene.getState().updateNode(zoneId as AnyNodeId, { name: 'Studio' } as never)
  useViewer.getState().setSelection({ buildingId: building.id, levelId: LEVEL, selectedIds: [] })
  useEditor.setState({
    phase: 'building',
    mode: 'select',
    tool: null,
    room: { zoneId, levelId: LEVEL },
    activePaintMaterial: { materialPreset: 'library:tile', sourceTarget: 'wall' } as never,
  })
  usePaintRegionMode.getState().setMode('surface')
})

afterEach(() => {
  cancelGestures('cancel')
  stopSpaces()
  useRoomTransform.setState({ session: null })
  useFloorRegionDraft.setState({ draft: null, hover: null })
  usePaintRegionMode.getState().setMode('surface')
  useEditor.setState({ mode: 'select', activePaintMaterial: null })
})

afterAll(async () => {
  // Click swallowing and input-drag release run on short timers; let them fire.
  await new Promise((resolve) => setTimeout(resolve, 350))
  globalThis.window = saved.window
  globalThis.document = saved.document
  globalThis.requestAnimationFrame = saved.raf
  globalThis.cancelAnimationFrame = saved.caf
})

function enterPaint(subMode: 'rectangle' | 'polygon') {
  useEditor.setState({ mode: 'material-paint' })
  useInteractionScope.getState().begin({ kind: 'painting' })
  usePaintRegionMode.getState().setMode(subMode)
}

type Kind = {
  name: string
  paint?: boolean
  /** The node whose deletion makes the gesture stale. */
  target: () => string
  start: () => void
  /** The gesture's own in-flight state is gone. */
  cleared: () => boolean
  ownsScope: () => boolean
}

let dragging = false

const kinds: Kind[] = [
  {
    name: 'wall-paint-region',
    paint: true,
    target: () => wallId,
    start: () => {
      enterPaint('rectangle')
      expect(
        pressWallRegion(
          {
            wallId,
            face: 'a',
            u: 1,
            v: 0.4,
            length: 6,
            extent: { uMin: 0, uMax: 6, top: 2.5 },
            runs: null,
          },
          { mode: 'off', gridStep: 0.5, tolerance: 0.1 },
        ),
      ).toBe(true)
    },
    cleared: () => useWallPaintRegionSession.getState().preview === null,
    ownsScope: () => {
      const scope = useInteractionScope.getState().scope
      return scope.kind === 'handle-drag' && scope.handle === WALL_PAINT_REGION_HANDLE
    },
  },
  {
    name: 'floor-paint-region',
    paint: true,
    target: () => zoneId,
    start: () => {
      enterPaint('polygon')
      const clear = [
        {
          outer: [
            [0.15, 0.15],
            [5.85, 0.15],
            [5.85, 3.85],
            [0.15, 3.85],
          ] as [number, number][],
          holes: [],
        },
      ]
      pressFloorRegion(
        'polygon',
        {
          zoneId,
          levelId: LEVEL,
          clear,
          elevation: 0,
          angle: 0,
          targets: floorRegionSnapTargets(clear),
        },
        [1, 1],
        { mode: 'off', step: 0.5 },
        0.2,
      )
      expect(useFloorRegionDraft.getState().draft).not.toBeNull()
    },
    cleared: () => useFloorRegionDraft.getState().draft === null,
    ownsScope: () => {
      const scope = useInteractionScope.getState().scope
      return scope.kind === 'handle-drag' && scope.handle === FLOOR_PAINT_REGION_HANDLE
    },
  },
  {
    name: 'handle-drag',
    target: () => wallId,
    start: () => {
      const wall = nodes()[wallId as AnyNodeId] as AnyNode
      startHandleDrag(
        {
          kind: 'drag',
          cursor: 'ns-resize',
          dragControls: { onStart: () => {}, onEnd: () => {} },
          handleIndex: 0,
          node: wall,
          rideObject: new Object3D(),
          setIsDragging: (next) => {
            dragging = next
          },
          onStart: () => ({
            onBegin: () =>
              useInteractionScope
                .getState()
                .begin({ kind: 'handle-drag', nodeId: wallId, handle: 'height' }),
            onEnd: () =>
              useInteractionScope
                .getState()
                .endIf((scope) => scope.kind === 'handle-drag' && scope.handle === 'height'),
            move: () => ({ height: 3 }) as Partial<AnyNode>,
          }),
        },
        pointerDown(),
        three(),
        { current: null },
      )
      expect(dragging).toBe(true)
      // Under the React harness the window is not this file's listener map.
      if (globalThis.window === (fakeWindow as unknown)) {
        fire('pointermove', { clientX: 1, clientY: 1 })
        expect(useLiveNodeOverrides.getState().overrides.has(wallId)).toBe(true)
      }
    },
    cleared: () => !dragging && !useLiveNodeOverrides.getState().overrides.has(wallId),
    ownsScope: () => {
      const scope = useInteractionScope.getState().scope
      return scope.kind === 'handle-drag' && scope.handle === 'height'
    },
  },
  {
    name: 'room-handle-drag',
    target: () => zoneId,
    start: () => {
      runRoomHandleDrag({
        press: {},
        view: '3d',
        label: ROOM_ELEVATION_DRAG_LABEL,
        nodeId: zoneId,
        zoneId,
        levelId: LEVEL,
        requires: [zoneId],
        sample: () => 0.2,
        onValue: () => {},
        onCommit: () => {},
        onCancel: () => {},
      })
    },
    cleared: () => getActiveRoomHandleDrag() === null,
    ownsScope: () => {
      const scope = useInteractionScope.getState().scope
      return scope.kind === 'handle-drag' && scope.handle === ROOM_ELEVATION_DRAG_LABEL
    },
  },
  {
    name: 'room-transform',
    target: () => zoneId,
    start: () => {
      expect(
        startRoomTransform('move', {
          zoneId,
          levelId: LEVEL,
          outline: [
            [
              [0, 0],
              [6, 0],
              [6, 4],
              [0, 4],
            ],
          ],
          walls: [],
          floorY: 0,
        }),
      ).toBe(true)
    },
    cleared: () => useRoomTransform.getState().session === null,
    ownsScope: () => {
      const scope = useInteractionScope.getState().scope
      return scope.kind === 'handle-drag' && scope.nodeId === zoneId
    },
  },
  {
    name: 'room-divide',
    target: () => zoneId,
    start: () => startRoomDivide(zoneId, LEVEL),
    cleared: () => useInteractionScope.getState().scope.kind !== 'room-divide',
    ownsScope: () => useInteractionScope.getState().scope.kind === 'room-divide',
  },
]

function pointerDown() {
  return {
    button: 0,
    pointerId: 7,
    stopPropagation: () => {},
    nativeEvent: { altKey: false, pointerId: 7, clientX: 0, clientY: 0 },
  } as unknown as ThreeEvent<PointerEvent>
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

type Trigger = { name: string; paintOnly?: boolean; fire: (kind: Kind) => void }

const triggers: Trigger[] = [
  {
    name: 'mode switch',
    fire: (kind) => useEditor.setState({ mode: kind.paint ? 'select' : 'delete' }),
  },
  { name: 'tool switch', fire: () => useEditor.setState({ tool: 'wall' }) },
  {
    name: 'paint sub-mode switch',
    paintOnly: true,
    fire: () =>
      usePaintRegionMode
        .getState()
        .setMode(usePaintRegionMode.getState().mode === 'rectangle' ? 'polygon' : 'rectangle'),
  },
  { name: 'phase switch', fire: () => useEditor.setState({ phase: 'site' }) },
  {
    name: 'level change',
    fire: () => useViewer.getState().setSelection({ levelId: 'level_other' }),
  },
  {
    name: 'selection change',
    fire: (kind) =>
      useViewer
        .getState()
        .setSelection({ selectedIds: [kind.target() === wallId ? zoneId : wallId] }),
  },
  {
    name: 'scope replaced',
    fire: () => useInteractionScope.getState().begin({ kind: 'box-select' }),
  },
  {
    name: 'target deleted',
    fire: (kind) => {
      const next = { ...nodes() }
      delete next[kind.target() as AnyNodeId]
      useScene.setState({ nodes: next })
    },
  },
  { name: 'direct undo (toolbar, command palette)', fire: () => void runUndo() },
  // Consumed as an abort: no history jump (`false`).
  { name: 'keyboard undo', fire: () => expect(runHistoryShortcut('undo')).toBe(false) },
]

describe('gesture lifecycle: every trigger ends every gesture kind', () => {
  for (const kind of kinds) {
    for (const trigger of triggers) {
      if (trigger.paintOnly && !kind.paint) continue
      test(`${kind.name} × ${trigger.name}`, () => {
        kind.start()
        expect(liveGestureKinds()).toEqual([kind.name])
        expect(kind.ownsScope()).toBe(true)
        trigger.fire(kind)
        expect(hasLiveGestures()).toBe(false)
        expect(kind.cleared()).toBe(true)
        expect(kind.ownsScope()).toBe(false)
      })
    }
  }

  test('undo under a live gesture only puts it away, by key as by button', () => {
    const room = kinds.find((kind) => kind.name === 'room-divide')!
    for (const undo of [() => runHistoryShortcut('undo'), runUndo]) {
      room.start()
      undo()
      expect(hasLiveGestures()).toBe(false)
      expect(nodes()[zoneId as AnyNodeId]?.name).toBe('Studio')
    }
    runUndo()
    expect(nodes()[zoneId as AnyNodeId]?.name).not.toBe('Studio')
  })

  test('a paint gesture hands the paint mode its scope back; a replacing scope is left alone', () => {
    const wall = kinds[0]!
    wall.start()
    usePaintRegionMode.getState().setMode('polygon')
    expect(useInteractionScope.getState().scope.kind).toBe('painting')
    wall.start()
    useInteractionScope.getState().begin({ kind: 'box-select' })
    expect(useInteractionScope.getState().scope.kind).toBe('box-select')
  })

  test('the lifecycle releases pointer capture when a gesture is cancelled', () => {
    const captured = new Set<number>()
    const target = {
      setPointerCapture: (id: number) => captured.add(id),
      hasPointerCapture: (id: number) => captured.has(id),
      releasePointerCapture: (id: number) => captured.delete(id),
    }
    kinds[0]!.start()
    activeWallRegionGesture()!.capturePointer(target, 3)
    expect(captured.has(3)).toBe(true)
    useViewer.getState().setSelection({ levelId: 'level_other' })
    expect(captured.size).toBe(0)
  })
})

describe('unmount', () => {
  for (const kind of kinds) {
    test(`${kind.name}: the editor unmounting cancels it`, async () => {
      function Owner() {
        useGestureLifecycleOwner()
        return null
      }
      await withSelectionHarness(async ({ render }) => {
        await render(createElement(Owner))
        kind.start()
        expect(hasLiveGestures()).toBe(true)
        await render(null)
        expect(hasLiveGestures()).toBe(false)
        expect(kind.cleared()).toBe(true)
        expect(kind.ownsScope()).toBe(false)
      })
      installGlobals()
    })
  }
})

describe('throwing commits', () => {
  test('a throwing finish still releases the scope and leaves the owner', () => {
    const owner = beginGesture({
      kind: 'probe',
      scope: { kind: 'handle-drag', nodeId: wallId, handle: 'probe' },
      onCancel: () => {},
    })
    expect(() =>
      owner.finish(() => {
        throw new Error('write failed')
      }),
    ).toThrow('write failed')
    expect(owner.active).toBe(false)
    expect(hasLiveGestures()).toBe(false)
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
  })

  test('a handle drag whose commit throws ends: override cleared, history resumed, scope released', () => {
    const wall = nodes()[wallId as AnyNodeId] as AnyNode
    let ended = 0
    startHandleDrag(
      {
        kind: 'drag',
        cursor: 'ns-resize',
        dragControls: { onStart: () => {}, onEnd: () => ended++ },
        handleIndex: 0,
        node: wall,
        rideObject: new Object3D(),
        setIsDragging: (next) => {
          dragging = next
        },
        onStart: () => ({
          onBegin: () =>
            useInteractionScope
              .getState()
              .begin({ kind: 'handle-drag', nodeId: wallId, handle: 'height' }),
          onEnd: () =>
            useInteractionScope
              .getState()
              .endIf((scope) => scope.kind === 'handle-drag' && scope.handle === 'height'),
          move: () => ({ height: 3 }) as Partial<AnyNode>,
          commit: () => {
            throw new Error('commit failed')
          },
        }),
      },
      pointerDown(),
      three(),
      { current: null },
    )
    fire('pointermove', { clientX: 1, clientY: 1 })
    useFloorplanMode.setState({ notice: null })
    fire('pointerup', { clientX: 1, clientY: 1 })
    expect(useFloorplanMode.getState().notice?.message).toBe(
      'This cannot be built there, so nothing was changed.',
    )
    expect(dragging).toBe(false)
    expect(ended).toBe(1)
    expect(hasLiveGestures()).toBe(false)
    expect(useLiveNodeOverrides.getState().overrides.has(wallId)).toBe(false)
    expect(useScene.temporal.getState().isTracking).toBe(true)
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
    expect(listeners.get('pointermove')?.size ?? 0).toBe(0)
    // A later Escape finds nothing to cancel.
    fire('keydown', { key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} })
    expect(ended).toBe(1)
  })

  test('a room handle drag whose commit throws still cleans up once', () => {
    runRoomHandleDrag({
      press: {},
      view: '3d',
      label: ROOM_ELEVATION_DRAG_LABEL,
      nodeId: zoneId,
      zoneId,
      levelId: LEVEL,
      requires: [zoneId],
      sample: () => 0.2,
      onValue: () => {},
      onCommit: () => {
        throw new Error('commit failed')
      },
      onCancel: () => {},
    })
    expect(() => fire('pointerup', { clientX: 1, clientY: 1 })).toThrow('commit failed')
    expect(getActiveRoomHandleDrag()).toBeNull()
    expect(hasLiveGestures()).toBe(false)
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
  })

  test('the handle drag keyboard leaves typing targets alone', () => {
    kinds[2]!.start()
    const input = { closest: (selector: string) => (selector.includes('input') ? {} : null) }
    fire('keydown', {
      key: 'Escape',
      target: input,
      preventDefault: () => {},
      stopPropagation: () => {},
    })
    expect(liveGestureKinds()).toEqual(['handle-drag'])
    fire('keydown', {
      key: 'Escape',
      target: null,
      preventDefault: () => {},
      stopPropagation: () => {},
    })
    expect(hasLiveGestures()).toBe(false)
  })
})

describe('field telemetry', () => {
  /** A collecting viewer, as `<Viewer onTelemetry>` mounts one; the returned call delivers a frame. */
  function collect() {
    const events: ViewportTelemetryEvent[] = []
    const origin = { x: 0, y: 0, z: 0 }
    const camera = { position: origin, quaternion: { ...origin, w: 1 }, zoom: 1 }
    const collector = new ViewportTelemetryCollector({
      emit: (event) => events.push(event),
      now: () => performance.now(),
      sample: () => ({ nodeCount: 0, quality: 'high', drawingBuffer: null }),
      renderCounters: () => null,
      buildBaseline: () => ({}),
      buildsPendingSince: () => false,
    })
    collector.start(true)
    collector.setDelivering(true)
    const unregister = registerViewportTelemetryCollector(collector)
    return () => {
      collector.frameStart()
      collector.frameEnd(performance.now(), camera)
      unregister()
      collector.stop()
      return events.find((event) => event.type === 'viewport_window')
    }
  }
  const input = { input_delay_samples: 1, input_kinds: { other: 1 } }

  // Only a released drag is an input; a cancel, or an undo that reverts a live drag, is nothing.
  test.each([
    ['end', input],
    ['cancel', undefined],
    ['undo', undefined],
  ] as const)('a handle drag finished by %s records %p', (finish, expected) => {
    const sent = collect()
    const scope = { kind: 'handle-drag', nodeId: wallId, handle: 'test-handle' } as const
    const gesture = beginGesture({ kind: 'handle-drag', onCancel: () => {}, scope })
    if (finish === 'undo') runHistoryShortcut('undo')
    else gesture[finish]()
    if (expected) expect(sent()).toMatchObject(expected)
    else expect(sent()).toBeUndefined()
  })

  test.each(['Escape', 'undo', 'Delete', 'pointercancel', 'release'])(
    'a manual 3D group move records only a release, trigger: %s',
    (trigger) => {
      const ids = Object.values(nodes())
        .filter((node) => node.type === 'wall')
        .slice(0, 2)
        .map((wall) => wall.id)
      const previousMeshes = ids.map((id) => sceneRegistry.nodes.get(id))
      const geometry = new BoxGeometry(1, 1, 1)
      const sent = collect()
      try {
        for (const id of ids) sceneRegistry.nodes.set(id, new Mesh(geometry).translateY(0.5))
        useViewer.getState().setSelection({ selectedIds: ids })
        const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 100)
        camera.position.set(0, 10, 0)
        camera.up.set(0, 0, -1)
        camera.lookAt(0, 0, 0)
        camera.updateMatrixWorld(true)
        const rect = () => ({ left: 0, top: 0, width: 100, height: 100 })
        const domElement = { style: { cursor: '' }, getBoundingClientRect: rect } as never
        const pointer = { clientX: 50, clientY: 50, nativeEvent: { pointerId: 7 } as PointerEvent }
        const raycaster = new Raycaster()
        expect(armGroupMove3d({ nodeId: ids[0]!, ...pointer, camera, raycaster, domElement })).toBe(
          true,
        )
        fire('pointermove', { pointerId: 7, clientX: 70, clientY: 50, altKey: false })
        expect(useInteractionScope.getState().scope.kind).toBe('handle-drag')
        const noop = () => {}
        if (trigger === 'release') fire('pointerup', { pointerId: 7 })
        else if (trigger === 'pointercancel') fire('pointercancel', { pointerId: 7 })
        else
          fire('keydown', {
            key: trigger === 'undo' ? 'z' : trigger,
            metaKey: trigger === 'undo',
            preventDefault: noop,
            stopPropagation: noop,
          })
        expect(useInteractionScope.getState().scope.kind).toBe('idle')
        if (trigger === 'release') expect(sent()).toMatchObject({ input_kinds: { other: 1 } })
        else expect(sent()).toBeUndefined()
      } finally {
        fire('pointercancel', { pointerId: 7 })
        ids.forEach((id, i) => {
          if (previousMeshes[i]) sceneRegistry.nodes.set(id, previousMeshes[i])
          else sceneRegistry.nodes.delete(id)
        })
        geometry.dispose()
      }
    },
  )
})

function pressMoveGrip() {
  const node = nodes()[wallId as AnyNodeId]!
  const down = pointerDown()
  startHandleDrag(
    { kind: 'tap', onTap: (event) => createEditorApi(event).engageMoveDrag(node) },
    down,
    three(),
    { current: null },
  )
  return { node, down }
}

function sendGripEvent(type: string) {
  const event = Object.assign(new Event(type, { cancelable: true }), {
    pointerId: 7,
    button: 0,
    clientX: 0,
    clientY: 0,
  })
  // Include the bubble listener installed during capture.
  for (const listener of listeners.get(type) ?? []) listener(event)
  return event.defaultPrevented
}

test('a 3D grip released before the mover mounts ends the move and takes its click', () => {
  const { down } = pressMoveGrip()
  const held = isPressHeld(down)
  sendGripEvent('pointerup')
  const swallowed = sendGripEvent('click')
  const ended: string[] = []
  const leave = onPlacementDragEnd(
    () => ended.push('placed'),
    () => ended.push('cancelled'),
  )
  try {
    expect([held, swallowed, isPressHeld(down)]).toEqual([true, true, false])
    expect(useEditor.getState().placementDragMode).toBe(false)
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
    expect(ended).toEqual([])
  } finally {
    leave()
    useEditor.getState().setMovingNode(null)
  }
})

test('a mover that listens for its own click keeps the node after a 3D grip tap', () => {
  const { node, down } = pressMoveGrip()
  const leave = holdPlacementDrag()
  try {
    sendGripEvent('pointerup')
    expect(sendGripEvent('click')).toBe(true)
    expect(isPressHeld(down)).toBe(false)
    expect(useEditor.getState().placementDragMode).toBe(false)
    expect(useInteractionScope.getState().scope).toMatchObject({ kind: 'moving', nodeId: node.id })
  } finally {
    leave()
    useEditor.getState().setMovingNode(null)
  }
})

test('Escape reaches the mover started by a 3D grip before release', () => {
  pressMoveGrip()
  const ended: string[] = []
  const leave = onPlacementDragEnd(
    () => ended.push('placed'),
    () => ended.push('cancelled'),
  )
  try {
    const key = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' })
    for (const listener of [...(listeners.get('keydown') ?? [])]) listener(key)
    fire('pointerup', { pointerId: 7, button: 0 })
    expect(ended).toEqual(['cancelled'])
  } finally {
    leave()
    useEditor.getState().setMovingNode(null)
  }
})
