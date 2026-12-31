import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ColumnNode,
  emitter,
  LevelNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  surfaceCoordinates,
  surfaceFeatures,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  SelectionManager,
  useEditor,
  useFloorplanMode,
  useInteractionScope,
  useKeyboard,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { events, type RootStore, useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import {
  duplicateSelectionAndPickUp,
  startGroupPickUp,
} from '../../../editor/src/components/editor/group-actions'
import { EditorThreeContextBridge } from '../../../editor/src/components/editor/three-context-bridge'
import {
  startFloorplanGroupMove,
  startFloorplanGroupRotate,
} from '../../../editor/src/components/editor-2d/floorplan-group-move'
import { sfxEmitter } from '../../../editor/src/lib/sfx-bus'
import {
  installMountedScene,
  LevelScene,
  mountCompiled,
  RegisteredSystems,
  SceneSystems,
  settle,
} from './harness'

installMountedScene()

const site = SiteNode.parse({})
const building = BuildingNode.parse({ parentId: site.id })
const level = LevelNode.parse({ parentId: building.id })
const slab = SlabNode.parse({
  parentId: level.id,
  polygon: [
    [2, 0],
    [12, 0],
    [12, 8],
    [2, 8],
  ],
})
const feature = surfaceFeatures(slab)[0]!

/** A column as the tool leaves it on a floor: standing on the slab, not merely near it. */
const columnOn = (x: number, z: number) => {
  const at = surfaceCoordinates(slab, feature, [x, 0.05, z])
  return ColumnNode.parse({
    parentId: level.id,
    position: [x, 0.05, z],
    surfaceBinding: { target: slab.id, feature, u: at.u, v: at.v, offset: 0, pose: 'vertical' },
  })
}

function Keys() {
  useKeyboard({} as never)
  return null
}

/** The canvas the pointer listeners are attached to. */
function Canvas() {
  const canvas = useThree((s) => s.gl.domElement)
  Object.assign(canvas, {
    style: {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1000 }),
  })
  return null
}

const globals = [
  'document',
  'Element',
  'HTMLElement',
  'HTMLCanvasElement',
  'getComputedStyle',
] as const
const before = Object.fromEntries(
  globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
)
afterEach(() => {
  for (const key of globals) {
    const was = before[key]
    if (was) Object.defineProperty(globalThis, key, was)
    else Reflect.deleteProperty(globalThis, key)
  }
})

async function open() {
  const dom = new Window()
  for (const [key, value] of Object.entries({
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLCanvasElement: dom.HTMLCanvasElement,
    getComputedStyle: () => ({}),
  }))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  // The plan's scene group, drawn at 100 px per metre.
  dom.document.body.innerHTML = '<svg><g data-floorplan-scene=""></g></svg>'
  const group = dom.document.querySelector('g')!
  const toPlan = (p: { x: number; y: number }) => ({ x: p.x / 100, y: p.y / 100 })
  Object.defineProperty(group, 'ownerSVGElement', {
    value: {
      createSVGPoint: () => {
        const p = { x: 0, y: 0, matrixTransform: () => toPlan(p) }
        return p
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1000, bottom: 1000 }),
    },
  })
  Object.assign(group, { getScreenCTM: () => ({ inverse: () => ({}) }) })

  const columns = [columnOn(4, 3), columnOn(5, 3)]
  const nodes = Object.fromEntries(
    [site, building, level, slab, ...columns].map((n) => [n.id, { ...n, children: [] }]),
  ) as Record<AnyNodeId, AnyNode>
  for (const n of Object.values(nodes))
    if (n.parentId) (nodes[n.parentId] as AnyNode & { children: string[] }).children.push(n.id)
  useScene.setState({
    nodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set([slab.id, ...columns.map((n) => n.id)]),
    readOnly: false,
    materials: {},
    collections: {},
    installedPlugins: [],
  })
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  Object.assign(window, { location: { search: '', href: 'http://localhost/' } })
  useEditor.setState({ mode: 'select', tool: null, phase: 'building', viewLayouts: {} })
  for (const context of ['item', 'wall'] as const)
    useEditor.getState().setSnappingMode(context, 'off')
  useViewer.setState({
    textures: false,
    cameraDragging: false,
    inputDragging: false,
    selection: {
      buildingId: building.id,
      levelId: level.id,
      zoneId: null,
      selectedIds: columns.map((n) => n.id),
    },
  })
  const renderer = await mountCompiled(
    <>
      <LevelScene building={building} level={level} />
      <Canvas />
      <EditorThreeContextBridge />
      <Keys />
      <SelectionManager />
      <SceneSystems />
      <RegisteredSystems />
    </>,
  )
  await settle(renderer)
  const store = (sceneRegistry.nodes.get(level.id) as unknown as { __r3f: { root: RootStore } })
    .__r3f.root
  store.setState({ events: events(store) })
  const state = store.getState()
  state.setSize(1000, 1000)
  state.camera.position.set(4, 12, 3.01)
  state.camera.lookAt(4, 0, 3)
  state.camera.updateMatrixWorld()

  const fire = async (type: string, x: number, y: number, target: unknown = null) => {
    await act(async () => {
      const event = Object.assign(new Event(type, { cancelable: true }), {
        clientX: x,
        clientY: y,
        pointerId: 1,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
      })
      Object.defineProperty(event, 'target', { value: target })
      window.dispatchEvent(event)
    })
    await settle(renderer)
  }
  const read = (ids: readonly string[]) =>
    ids.map((id) => useScene.document.get(id as AnyNodeId) as ColumnNode)
  return { columns, fire, read, renderer, canvas: state.gl.domElement, state }
}

const at = (nodes: readonly ColumnNode[]) =>
  nodes.map((n) => n.position.map((v) => Number(v.toFixed(3))))
const undo = () => act(async () => useScene.temporal.getState().undo())

test('a group picked up on a floor lands where it is dropped, on that floor, in one step', async () => {
  const s = await open()
  const ids = s.columns.map((n) => n.id)
  await act(async () => void startGroupPickUp({ grabbed: true }))
  await s.fire('pointermove', 400, 300)
  await s.fire('pointermove', 600, 500)
  await s.fire('pointerdown', 600, 500)
  await s.fire('pointerup', 600, 500)
  expect(at(s.read(ids))).toEqual([
    [6, 0.05, 5],
    [7, 0.05, 5],
  ])
  expect(s.read(ids).map((n) => n.surfaceBinding?.target)).toEqual([slab.id, slab.id])
  await undo()
  expect(s.read(ids)).toEqual(s.columns.map((n) => expect.objectContaining({ ...n })))
  await s.renderer.unmount()
})

test('duplicates of a group on a floor land where they are dropped, not on the originals', async () => {
  const s = await open()
  await act(async () => void duplicateSelectionAndPickUp())
  const copies = useViewer.getState().selection.selectedIds
  expect(copies).not.toEqual(s.columns.map((n) => n.id))
  await s.fire('pointermove', 450, 600)
  await s.fire('pointerdown', 450, 600)
  await s.fire('pointerup', 450, 600)
  expect(at(s.read(copies))).toEqual([
    [4, 0.05, 6],
    [5, 0.05, 6],
  ])
  expect(at(s.read(s.columns.map((n) => n.id)))).toEqual([
    [4, 0.05, 3],
    [5, 0.05, 3],
  ])
  await s.renderer.unmount()
})

test('dragging a group in 3D by one of its members moves them all', async () => {
  const s = await open()
  const ids = s.columns.map((n) => n.id)
  await act(async () => {
    emitter.emit('column:pointerdown', {
      node: s.read(ids)[0],
      position: [4, 0, 3],
      localPosition: [0, 0, 0],
      object: sceneRegistry.nodes.get(ids[0]!),
      stopPropagation() {},
      nativeEvent: Object.assign(new Event('pointerdown'), {
        button: 0,
        clientX: 500,
        clientY: 500,
        pointerId: 1,
        nativeEvent: { button: 0, clientX: 500, clientY: 500, pointerId: 1 },
      }),
    } as never)
  })
  await s.fire('pointermove', 600, 500)
  await s.fire('pointerup', 600, 500)
  const [first, second] = s.read(ids)
  expect(first!.position[0]).toBeGreaterThan(5)
  expect(second!.position[0] - first!.position[0]).toBeCloseTo(1)
  await s.renderer.unmount()
})

test('dragging a group in plan moves it; another edit to a member meanwhile does not undo it', async () => {
  const s = await open()
  const ids = s.columns.map((n) => n.id)
  startFloorplanGroupMove(ids[0]!, { clientX: 400, clientY: 300, pointerId: 1 })
  await s.fire('pointermove', 500, 400)
  // Another window renames a carried column, which takes back the preview: it is shown again at once.
  await act(async () => {
    useScene.getState().updateNode(ids[0]!, { name: 'Entrance' })
  })
  expect(useLiveNodeOverrides.getState().get(ids[0]!)).toBeDefined()
  await s.fire('pointerup', 500, 400)
  expect(at(s.read(ids))).toEqual([
    [5, 0.05, 4],
    [6, 0.05, 4],
  ])
  expect(s.read(ids)[0]!.name).toBe('Entrance')
  await s.renderer.unmount()
})

test('a group turns about its middle from the plan handle and from R', async () => {
  const s = await open()
  const ids = s.columns.map((n) => n.id)
  startFloorplanGroupRotate({ clientX: 650, clientY: 300, pointerId: 1 })
  await s.fire('pointermove', 450, 500)
  await s.fire('pointerup', 450, 500)
  expect(at(s.read(ids))).toEqual([
    [4.5, 0.05, 2.5],
    [4.5, 0.05, 3.5],
  ])
  await act(async () => {
    for (let i = 0; i < 2; i++)
      window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'r' }))
  })
  expect(
    s
      .read(ids)
      .map((n) => n.position[0])
      .toSorted((a, b) => a - b)
      .map((x) => Number(x.toFixed(3))),
  ).toEqual([4, 5])
  await s.renderer.unmount()
})

test('a turn that comes out otherwise after an edit by someone else springs back, and says so', async () => {
  const s = await open()
  const ids = s.columns.map((n) => n.id)
  startFloorplanGroupRotate({ clientX: 650, clientY: 300, pointerId: 1 })
  await s.fire('pointermove', 450, 500)
  await act(async () => {
    for (const data of [{ name: 'Theirs' }, { rotation: 1 }])
      useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
        tx.updateNode(ids[0]!, data as never),
      )
  })
  const theirs = s.read(ids)
  await s.fire('pointerup', 450, 500)
  expect(s.read(ids)).toEqual(theirs)
  expect(useFloorplanMode.getState().notice?.message).toContain('Someone else')
  useFloorplanMode.getState().dismissNotice()
  await s.renderer.unmount()
})

test('a member carried off its floor stands on the ground instead of returning', async () => {
  const s = await open()
  const ids = s.columns.map((n) => n.id)
  startFloorplanGroupMove(ids[0]!, { clientX: 400, clientY: 300, pointerId: 1 })
  await s.fire('pointermove', 150, 300)
  await s.fire('pointerup', 150, 300)
  expect(at(s.read(ids))).toEqual([
    [1.5, 0, 3],
    [2.5, 0.05, 3],
  ])
  expect(s.read(ids).map((n) => n.surfaceBinding?.target)).toEqual([undefined, slab.id])
  await undo()
  expect(at(s.read(ids))).toEqual([
    [4, 0.05, 3],
    [5, 0.05, 3],
  ])
  await s.renderer.unmount()
})

test('a group drag whose release is never heard is put back, in both views and when turning', async () => {
  const s = await open()
  const ids = s.columns.map((n) => n.id)
  const press3d = () =>
    act(async () => {
      emitter.emit('column:pointerdown', {
        node: s.read(ids)[0],
        position: [4, 0, 3],
        localPosition: [0, 0, 0],
        object: sceneRegistry.nodes.get(ids[0]!),
        stopPropagation() {},
        nativeEvent: Object.assign(new Event('pointerdown'), {
          button: 0,
          clientX: 500,
          clientY: 500,
          pointerId: 1,
          nativeEvent: { button: 0, clientX: 500, clientY: 500, pointerId: 1 },
        }),
      } as never)
    })
  const heard: string[] = []
  const hear = () => heard.push('place')
  sfxEmitter.on('sfx:item-place', hear)
  const before = useScene.getState().nodes
  for (const [press, to] of [
    [press3d, [600, 500]],
    [
      () => startFloorplanGroupMove(ids[0]!, { clientX: 400, clientY: 300, pointerId: 1 }),
      [500, 400],
    ],
    [() => startFloorplanGroupRotate({ clientX: 650, clientY: 300, pointerId: 1 }), [450, 500]],
  ] as const)
    for (const sign of ['blur', 'pointercancel', 'pointerdown']) {
      await press()
      await s.fire('pointermove', to[0], to[1])
      expect(useLiveNodeOverrides.getState().get(ids[0]!)).toBeDefined()
      await s.fire(sign, to[0], to[1])
      expect(useLiveNodeOverrides.getState().get(ids[0]!)).toBeUndefined()
      await s.fire('pointerup', to[0], to[1])
      expect(useScene.getState().nodes).toBe(before)
      expect(useInteractionScope.getState().scope.kind).toBe('idle')
    }
  sfxEmitter.off('sfx:item-place', hear)
  expect(heard).toEqual([])
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  await s.renderer.unmount()
})
