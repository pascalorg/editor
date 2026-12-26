import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BeamNode,
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  ColumnNode,
  clearSceneHistory,
  createSceneApi,
  DuctSegmentNode,
  type DuctTerminalNode,
  emitter,
  evaluateSurface,
  getDuctTerminalPorts,
  type ItemNode,
  LevelNode,
  linkPorts,
  nodeRegistry,
  placementRefusal,
  registerNode,
  ShelfNode,
  SiteNode,
  SlabNode,
  StructuralGridNode,
  sceneRegistry,
  surfaceFeatures,
  useScene,
  WallNode,
  worldPoses,
} from '@pascal-app/core'
import { LegacySlabNode } from '@pascal-app/core/schema'
import {
  createPlacementFamilyGesture,
  MoveTool,
  type PlacedDefinition,
  type PlacementDefinition,
  PlacementFamilyTool,
  useEditor,
  useKeyboard,
  useMovingNode,
  usePlacementPreview,
  withGizmoHandles,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { CompilerStandIn, RenderCompiler } from '@pascal-app/viewer/engine'
import { act, create } from '@react-three/test-renderer'
import { Group, Vector3 } from 'three'
import { beamDefinition } from '../beam/definition'
import { blockDefinition } from '../block/definition'
import { cabinetDefinition, cabinetModuleDefinition } from '../cabinet/definition'
import { columnDefinition } from '../column/definition'
import { ductSegmentDefinition } from '../duct-segment/definition'
import { ductTerminalDefinition } from '../duct-terminal/definition'
import { buildDuctTerminalGeometry } from '../duct-terminal/recipe'
import { elevatorDefinition } from '../elevator/definition'
import { hvacEquipmentDefinition } from '../hvac-equipment/definition'
import { itemDefinition } from '../item/definition'
import { pipeSegmentDefinition } from '../pipe-segment/definition'
import { pipeTrapDefinition } from '../pipe-trap/definition'
import { robotDefinition } from '../robot/definition'
import { setRobotToPlace } from '../robot/host'
import { rockDefinition } from '../rock/definition'
import { shelfDefinition } from '../shelf/definition'
import { spawnDefinition } from '../spawn/definition'
import { treeDefinition } from '../tree/definition'
import { wallDefinition } from '../wall/definition'
import { click as clickOn } from './press-click'

const definitions = [
  spawnDefinition,
  robotDefinition,
  treeDefinition,
  rockDefinition,
  itemDefinition,
  blockDefinition,
  columnDefinition,
  elevatorDefinition,
  hvacEquipmentDefinition,
  ductTerminalDefinition,
  pipeTrapDefinition,
]
const site = SiteNode.parse({ id: 'site_surface' })
const building = BuildingNode.parse({ id: 'building_surface', parentId: site.id })
const level = LevelNode.parse({ id: 'level_surface', parentId: building.id })
const wall = WallNode.parse({ id: 'wall_surface', parentId: level.id, start: [0, 0], end: [20, 0] })
let restore: () => void
let savedWindow: PropertyDescriptor | undefined
let savedDocument: PropertyDescriptor | undefined
let savedElement: PropertyDescriptor | undefined
let previousEditor: ReturnType<typeof useEditor.getState>
let previousViewer: ReturnType<typeof useViewer.getState>
let previousScene: ReturnType<typeof useScene.getState>
const savedRaf = globalThis.requestAnimationFrame
const savedCaf = globalThis.cancelAnimationFrame
class PlanTarget {
  closest(selector: string) {
    return selector === 'svg' ? this : null
  }
}
beforeEach(() => {
  useEditor.getState().setMovingNode(null)
  previousEditor = useEditor.getState()
  previousViewer = useViewer.getState()
  previousScene = useScene.getState()
  savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  savedElement = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  globalThis.window = Object.assign(new EventTarget(), {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  }) as never
  globalThis.document = { body: { style: {} } } as never
  globalThis.Element = PlanTarget as never
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of [
    ...definitions,
    shelfDefinition,
    cabinetDefinition,
    cabinetModuleDefinition,
  ])
    registerNode({ ...definition, preview: undefined } as never)
  useScene
    .getState()
    .setScene(Object.fromEntries([site, building, level, wall].map((n) => [n.id, n])), [site.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useEditor.setState({
    mode: 'build',
    tool: 'spawn',
    selectedItem: itemDefinition.defaults().asset,
    movingNode: null,
    placementDragMode: false,
    gridSnapStep: 0.5,
    snappingModeByContext: {
      ...previousEditor.snappingModeByContext,
      item: 'grid',
      wall: 'grid',
      polygon: 'grid',
    },
    continuationByContext: { ...previousEditor.continuationByContext, point: 'repeat' },
  })
})
afterEach(() => {
  restore()
  // Ends the shared interaction scope too; restoring the store alone would leave a move open for the next file.
  useEditor.getState().setMovingNode(null)
  useEditor.setState(previousEditor)
  useViewer.setState(previousViewer)
  useScene.setState(previousScene)
  globalThis.requestAnimationFrame = savedRaf
  globalThis.cancelAnimationFrame = savedCaf
  for (const [key, value] of [
    ['window', savedWindow],
    ['document', savedDocument],
    ['Element', savedElement],
  ] as const) {
    if (value) Object.defineProperty(globalThis, key, value)
    else Reflect.deleteProperty(globalThis, key)
  }
})
function Tools() {
  const moving = useMovingNode()
  return moving ? <MoveTool /> : <PlacementFamilyTool />
}
function Keyboard() {
  useKeyboard()
  return null
}
const key = (key: string) =>
  act(async () => {
    const event = new Event('keydown')
    Object.defineProperties(event, { key: { value: key }, altKey: { value: false } })
    window.dispatchEvent(event)
  })
const grid = (point: [number, number, number], view: '2d' | '3d', altKey = false) =>
  ({
    position: point,
    localPosition: point,
    nativeEvent: { altKey, target: view === '2d' ? new PlanTarget() : null },
  }) as never
for (const definition of definitions)
  for (const view of ['2d', '3d'] as const) {
    test(`${definition.kind} ${view}: place, move, cancel and one undo with no preview writes`, async () => {
      useEditor.setState({ tool: definition.kind })
      const renderer = await create(
        <>
          <Keyboard />
          <Tools />
        </>,
      )
      let writes = 0
      const stop = useScene.subscribe(() => writes++)
      try {
        await act(async () => emitter.emit('grid:move', grid([10.23, 0, 11.16], view)))
        expect(writes).toBe(0)
        const draft = usePlacementPreview.getState().node!
        expect(draft.type).toBe(definition.kind)
        if ('rotation' in draft) {
          const yaw = Array.isArray(draft.rotation) ? draft.rotation[1] : draft.rotation
          await key('r')
          const turned = usePlacementPreview.getState().node!
          if ('rotation' in turned)
            expect(
              Array.isArray(turned.rotation) ? turned.rotation[1] : turned.rotation,
            ).toBeCloseTo(((Math.round(yaw / (Math.PI / 4)) + 1) * Math.PI) / 4)
          await key('t')
        }
        await act(async () => clickOn('grid:click', grid([10.23, 0, 11.16], view)))
        const placed = useScene.document.byKind(definition.kind)[0]!
        expect(placed).toBeDefined()
        if ('position' in placed) {
          expect(placed.position[0]).toBeCloseTo(10)
          expect(placed.position[2]).toBeCloseTo(11)
        } else if ('polygon' in placed) {
          expect(
            placed.polygon.reduce((sum, p) => sum + p[0], 0) / placed.polygon.length,
          ).toBeCloseTo(10)
          expect(
            placed.polygon.reduce((sum, p) => sum + p[1], 0) / placed.polygon.length,
          ).toBeCloseTo(11)
        }
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        const standIn = new CompilerStandIn(new RenderCompiler(new Group()), placed.id, placed.type)
        sceneRegistry.nodes.set(placed.id, standIn)
        const materialize = spyOn(standIn, 'materialize')
        const before = structuredClone(placed)
        await act(async () => {
          useEditor.getState().setTool(null)
          useEditor.getState().setMovingNode(placed)
        })
        const count = writes
        await act(async () => emitter.emit('grid:move', grid([14.23, 0, 13.16], view)))
        expect(writes).toBe(count)
        expect(materialize).not.toHaveBeenCalled()
        await key('Escape')
        expect(useScene.document.get(placed.id)).toEqual(before)
        await act(async () => useEditor.getState().setMovingNode(placed))
        await act(async () => clickOn('grid:click', grid([14.23, 0, 13.16], view)))
        expect(useScene.document.get(placed.id)).not.toEqual(before)
        expect(useScene.temporal.getState().pastStates).toHaveLength(2)
        useScene.temporal.getState().undo()
        expect(useScene.document.get(placed.id)).toEqual(before)
        materialize.mockRestore()
        sceneRegistry.nodes.delete(placed.id)
      } finally {
        stop()
        await renderer.unmount()
      }
    })
  }

test('spawn placement remains one per level and undoes its replacement atomically', async () => {
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    await act(async () => clickOn('grid:click', grid([2, 0, 3], '3d')))
    const original = useScene.document.byKind('spawn')[0]!
    await act(async () => clickOn('grid:click', grid([4, 0, 5], '3d')))
    expect(useScene.document.byKind('spawn')).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.document.byKind('spawn')).toEqual([original])
  } finally {
    await renderer.unmount()
  }
})

test('wall items flip on R, ignore T and stage the host until commit', async () => {
  useEditor.setState({
    tool: 'item',
    selectedItem: { ...itemDefinition.defaults().asset, attachTo: 'wall-side' },
  })
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  const hit = {
    node: wall,
    position: [3, 1, 0.1],
    normal: [0, 0, 1],
    nativeEvent: { altKey: false },
    stopPropagation() {},
  } as never
  try {
    await act(async () => emitter.emit('node:move', hit))
    const initial = usePlacementPreview.getState().node as ItemNode
    expect(initial.surfaceBinding?.target).toBe(wall.id)
    await key('r')
    const flipped = usePlacementPreview.getState().node as ItemNode
    expect(flipped.surfaceBinding?.feature).not.toBe(initial.surfaceBinding?.feature)
    await key('t')
    expect(usePlacementPreview.getState().node).toEqual(flipped)
    expect(useScene.document.byKind('item')).toHaveLength(0)
    await act(async () =>
      clickOn('node:click', { ...(hit as object), nativeEvent: { altKey: false } } as never),
    )
    expect(useScene.document.byKind('item')[0]).toMatchObject({
      surfaceBinding: flipped.surfaceBinding,
    })
  } finally {
    await renderer.unmount()
  }
})

test('Alt bypasses the shared collision check and grid, while tree operation limits stay hard', async () => {
  const occupied = blockDefinition.schema.parse({
    ...blockDefinition.defaults(),
    parentId: level.id,
    position: [10, 0, 10],
  })
  useScene.getState().createNode(occupied, level.id)
  clearSceneHistory()
  useEditor.setState({ tool: 'block' })
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    await act(async () => emitter.emit('grid:move', grid([10.13, 0, 10.17], '3d')))
    expect(usePlacementPreview.getState().valid).toBe(false)
    await act(async () => clickOn('grid:click', grid([10.13, 0, 10.17], '3d', true)))
    const placed = useScene.document.byKind('block').find((node) => node.id !== occupied.id)!
    expect(placed).toMatchObject({ position: [10.13, 0, 10.17] })
  } finally {
    await renderer.unmount()
  }
  const slab = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ],
  })
  useScene.getState().createNode(slab, level.id)
  const tree = treeDefinition.schema.parse({ parentId: site.id, position: [10, 0, 10] })
  const controller = createPlacementFamilyGesture({
    node: tree,
    definition: treeDefinition.placement!,
    moving: true,
  })
  const gesture = controller.start()
  gesture.preview({ point: [0, 0, 0], parentId: level.id, gridStep: 0.5, alt: true, view: '3d' })
  expect(controller.proposal()?.valid).toBe(false)
  gesture.cancel()
})

test('item rehosting is transient, cancels completely and commits one undo step', () => {
  const host = blockDefinition.schema.parse({
    ...blockDefinition.defaults(),
    parentId: level.id,
    position: [4, 0, 5],
  })
  const item = itemDefinition.schema.parse({
    ...itemDefinition.defaults(),
    parentId: level.id,
    position: [10, 0, 10],
  })
  useScene.getState().createNodes([
    { node: host, parentId: level.id },
    { node: item, parentId: level.id },
  ])
  clearSceneHistory()
  const input = {
    point: [0, 1, 0] as [number, number, number],
    host,
    feature: surfaceFeatures(host).find((f) => evaluateSurface(host, f, 0, 0).axes[1][1] > 0.9)!,
    parentId: level.id,
    gridStep: 0.5,
    view: '3d' as const,
  }
  const controller = createPlacementFamilyGesture({
    node: item,
    definition: itemDefinition.placement!,
    moving: true,
  })
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  const gesture = controller.start()
  gesture.preview(input)
  expect(writes).toBe(0)
  expect(useScene.document.get(item.id)?.parentId).toBe(level.id)
  gesture.cancel()
  expect(useScene.document.get(item.id)).toEqual(item)
  stop()
  const placed = controller.start()
  placed.preview(input)
  placed.commit()
  expect(useScene.document.get(item.id)?.parentId).toBe(host.id)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.document.get(item.id)).toEqual(item)
})

test('rock point-list validation refuses a self-intersecting outline', () => {
  const rock = rockDefinition.schema.parse({ ...rockDefinition.defaults(), parentId: site.id })
  const refusal = (node: AnyNode) =>
    placementRefusal(
      rockDefinition.placement as PlacementDefinition,
      node,
      useScene.getState().nodes,
    )
  expect(refusal(rock)).toBeNull()
  expect(
    refusal({
      ...rock,
      polygon: [
        [0, 0],
        [2, 2],
        [0, 2],
        [2, 0],
      ],
    } as AnyNode),
  ).toBeTruthy()
  const handles =
    typeof rockDefinition.handles === 'function'
      ? rockDefinition.handles(rock, createSceneApi(useScene))
      : rockDefinition.handles!
  const inserts = handles.filter((handle) => handle.kind === 'point' && handle.role === 'add')
  expect(inserts).toHaveLength(rock.polygon.length)
  expect(handles).toHaveLength(rock.polygon.length * 3)
  expect(handles.every((handle) => handle.kind === 'point')).toBe(true)
})

test('columns bind grid crossings and framing posts fit under member centerlines', () => {
  registerNode(beamDefinition)
  const x = StructuralGridNode.parse({ parentId: building.id, start: [2.23, 0], end: [2.23, 20] })
  const z = StructuralGridNode.parse({ parentId: building.id, start: [0, 3.17], end: [20, 3.17] })
  useScene.getState().createNodes([
    { node: x, parentId: building.id },
    { node: z, parentId: building.id },
  ])
  const node = ColumnNode.parse({ parentId: level.id })
  const controller = createPlacementFamilyGesture({ node, definition: columnDefinition.placement! })
  const gesture = controller.start()
  gesture.preview({ point: [2.24, 0, 3.18], parentId: level.id, gridStep: 0.5, view: '2d' })
  gesture.commit()
  const placed = useScene.document.get(node.id) as ColumnNode
  expect(placed.planBinding?.primary.target).toBeDefined()
  expect(placed.planBinding?.secondary?.target).toBeDefined()
  expect(placed.position[0]).toBeCloseTo(2.23)
  expect(placed.position[2]).toBeCloseTo(3.17)
  const beam = BeamNode.parse({
    parentId: level.id,
    start: [8, 8],
    end: [12, 8],
    elevation: 3,
    height: 0.2,
  })
  useScene.getState().createNode(beam, level.id)
  const post = ColumnNode.parse({ parentId: level.id, role: 'post', width: 0.1397, depth: 0.1397 })
  const fit = createPlacementFamilyGesture({ node: post, definition: columnDefinition.placement! })
  const placing = fit.start()
  placing.preview({ point: [9.13, 0, 8.06], parentId: level.id, gridStep: 0.5, view: '3d' })
  expect((fit.proposal()!.node as ColumnNode).position).toEqual([9.13, 0, 8])
  expect((fit.proposal()!.node as ColumnNode).height).toBeGreaterThan(2)
  placing.cancel()
})

test('a robot preset retains its floor offset when placed and moved on a slab', async () => {
  const slab = SlabNode.parse({
    parentId: level.id,
    elevation: 0.4,
    polygon: [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ],
  })
  useScene.getState().createNode(slab, level.id)
  setRobotToPlace({
    embodiment: 'test:drone',
    description: { source: 'test', id: 'drone', format: 'urdf' },
    height: 1.2,
  })
  useEditor.setState({ tool: 'robot' })
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    await act(async () => clickOn('grid:click', grid([10, 0.4, 10], '3d')))
    const robot = useScene.document.byKind('robot')[0]!
    expect(robot).toMatchObject({ position: [10, 1.6, 10], surfaceBinding: { offset: 1.2 } })
    setRobotToPlace(null)
    await act(async () => {
      useEditor.getState().setTool(null)
      useEditor.getState().setMovingNode(robot)
    })
    await act(async () => clickOn('grid:click', grid([12, 0.4, 12], '3d')))
    expect(useScene.document.get(robot.id)).toMatchObject({
      position: [12, 1.6, 12],
      surfaceBinding: { offset: 1.2 },
    })
  } finally {
    setRobotToPlace(null)
    await renderer.unmount()
  }
})

test('wall register surfaceRotation spins the face about its normal, with an unchanged collar and no M mode', async () => {
  useEditor.setState({ tool: 'duct-terminal' })
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    const hit = {
      node: wall,
      position: [3, 1, 0.1],
      normal: [0, 0, 1],
      nativeEvent: { altKey: false },
      stopPropagation() {},
    } as never
    await act(async () => emitter.emit('node:move', hit))
    const initial = usePlacementPreview.getState().node as DuctTerminalNode
    expect(initial.mount).toBe('wall')
    const collar = getDuctTerminalPorts(initial)[0]!
    await key('r')
    expect(usePlacementPreview.getState().node).toEqual(initial)
    const turned = { ...initial, surfaceRotation: Math.PI / 4 }
    expect(turned.surfaceRotation).toBeCloseTo(Math.PI / 4)
    expect(getDuctTerminalPorts(turned)[0]).toEqual(collar)
    const before = buildDuctTerminalGeometry(initial).children[0]!
    const after = buildDuctTerminalGeometry(turned).children[0]!
    expect(
      new Vector3(0, 1, 0)
        .applyQuaternion(after.quaternion)
        .distanceTo(new Vector3(0, 1, 0).applyQuaternion(before.quaternion)),
    ).toBeLessThan(1e-8)
    expect(
      new Vector3(1, 0, 0)
        .applyQuaternion(after.quaternion)
        .distanceTo(new Vector3(1, 0, 0).applyQuaternion(before.quaternion)),
    ).toBeGreaterThan(0.5)
    await key('t')
    expect(
      (usePlacementPreview.getState().node as DuctTerminalNode).surfaceRotation ?? 0,
    ).toBeCloseTo(0)
    await key('m')
    expect(useEditor.getState().tool).toBe('measurement')
    expect(useScene.document.byKind('duct-terminal')).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
})

test('a register mates its collar to a duct endpoint, orienting its mount and beating grid snap', async () => {
  const duct = DuctSegmentNode.parse({
    id: 'duct-segment_mate',
    parentId: level.id,
    path: [
      [4, 1, 4],
      [4, 1, 5.13],
    ],
    system: 'supply',
  })
  useScene.getState().createNode(duct, level.id)
  clearSceneHistory()
  useEditor.setState({ tool: 'duct-terminal' })
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    await act(async () => emitter.emit('grid:move', grid([4, 1, 5.35], '3d')))
    const shown = () => usePlacementPreview.getState().node as DuctTerminalNode
    expect(shown().mount).toBe('wall')
    // With snapping off a duct end this far away takes nothing.
    useEditor.getState().setSnappingMode('item', 'off')
    await act(async () => emitter.emit('grid:move', grid([4, 1, 5.35], '3d')))
    expect(shown().mount).not.toBe('wall')
    useEditor.getState().setSnappingMode('item', 'grid')
    await act(async () => clickOn('grid:click', grid([4, 1, 5.25], '3d')))
    const terminal = useScene.document.byKind('duct-terminal')[0] as DuctTerminalNode
    expect(terminal.mount).toBe('wall')
    const own = getDuctTerminalPorts(terminal)[0]!
    const end = linkPorts(duct)!.find((port) => port.id === 'end')!
    own.position.forEach((n, i) => {
      expect(n).toBeCloseTo(end.position[i]!)
    })
    own.direction.forEach((n, i) => {
      expect(n).toBeCloseTo(-end.direction[i]!)
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.document.byKind('duct-terminal')).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
})

test('wall item keeps a face-normal angle handle alongside its R flip', () => {
  const item = itemDefinition.schema.parse({
    ...itemDefinition.defaults(),
    parentId: wall.id,
    wallId: wall.id,
    asset: { ...itemDefinition.defaults().asset, attachTo: 'wall' },
    surfaceBinding: { target: wall.id, feature: 'a', u: 2, v: 1, offset: 0, pose: 'normal' },
  })
  const declared =
    typeof itemDefinition.handles === 'function'
      ? itemDefinition.handles(item, createSceneApi(useScene))
      : (itemDefinition.handles ?? [])
  const spin = withGizmoHandles(item, declared).find(
    (h) => h.kind === 'angle' && h.rotationPlane === 'node-normal',
  )
  expect(spin).toBeDefined()
  if (spin?.kind === 'angle')
    expect(spin.apply(item, Math.PI / 6, createSceneApi(useScene))).toMatchObject({
      surfaceRotation: Math.PI / 6,
    })
})

for (const kind of ['shelf', 'cabinet', 'block', 'column'] as const)
  test(`item rests on a declared ${kind} surface and follows a height edit`, () => {
    const host =
      kind === 'shelf'
        ? ShelfNode.parse({ parentId: level.id })
        : kind === 'cabinet'
          ? CabinetNode.parse({ parentId: level.id, withCountertop: true })
          : kind === 'block'
            ? blockDefinition.schema.parse({ ...blockDefinition.defaults(), parentId: level.id })
            : columnDefinition.schema.parse({ ...columnDefinition.defaults(), parentId: level.id })
    useScene.getState().createNode(host, level.id)
    if (host.type === 'cabinet') {
      const module = CabinetModuleNode.parse({ parentId: host.id })
      useScene.getState().createNode(module, host.id)
    }
    const nodes = useScene.getState().nodes
    const stored = nodes[host.id]!
    const feature = surfaceFeatures(stored, (id) => nodes[id]).find(
      (feature) => evaluateSurface(stored, feature, 0, 0, (id) => nodes[id]).axes[1][1] > 0.9,
    )!
    expect(feature).toBeDefined()
    const point = evaluateSurface(stored, feature, 0, 0, (id) => nodes[id]).position
    const item = itemDefinition.schema.parse({
      ...itemDefinition.defaults(),
      parentId: level.id,
      asset: { ...itemDefinition.defaults().asset, dimensions: [0.1, 0.1, 0.1] },
    })
    const gesture = createPlacementFamilyGesture({
      node: item,
      definition: itemDefinition.placement!,
    }).start()
    gesture.preview({ host: stored, feature, point, parentId: level.id, view: '3d', gridStep: 0.5 })
    gesture.commit()
    const placed = useScene.document.get(item.id) as ItemNode
    expect(placed.parentId).toBe(host.id)
    expect(placed.surfaceBinding).toMatchObject({ target: host.id, feature })
    expect(placed.position[1]).toBeCloseTo(point[1])
    if (host.type === 'column') {
      useScene.getState().updateNode(host.id, { height: host.height + 1 })
      expect((useScene.document.get(item.id) as ItemNode).position[1]).toBeCloseTo(point[1] + 1)
    }
  })

test('a shelf item moves in plan on its existing board and rejects a floor transition', async () => {
  const shelf = ShelfNode.parse({ parentId: level.id, position: [3, 0, 4], rows: 3 })
  useScene.getState().createNode(shelf, level.id)
  const feature = surfaceFeatures(shelf)[1]!
  const height = evaluateSurface(shelf, feature, 0, 0).position[1]
  const item = itemDefinition.schema.parse({
    ...itemDefinition.defaults(),
    parentId: shelf.id,
    asset: { ...itemDefinition.defaults().asset, dimensions: [0.1, 0.1, 0.1] },
    position: [0, height, 0],
    surfaceBinding: { target: shelf.id, feature, u: 0, v: 0, offset: 0, pose: 'normal' },
  })
  useScene.getState().createNode(item, shelf.id)
  const original = useScene.document.get(item.id)!
  clearSceneHistory()
  useEditor.getState().setTool(null)
  useEditor.getState().setMovingNode(item)
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    await act(async () => emitter.emit('grid:move', grid([3.5, 0, 4], '2d')))
    const preview = usePlacementPreview.getState().node as ItemNode
    expect(usePlacementPreview.getState().valid).toBe(true)
    expect(preview.surfaceBinding).toMatchObject({ target: shelf.id, feature, u: 0.5 })
    expect(preview.position[1]).toBeCloseTo(height)
    await key('Escape')
    expect(useScene.document.get(item.id)).toEqual(original)
  } finally {
    await renderer.unmount()
  }
  const controller = createPlacementFamilyGesture({
    node: item,
    definition: itemDefinition.placement!,
    moving: true,
  })
  const gesture = controller.start()
  gesture.preview({ point: [5, 0, 5], parentId: level.id, view: '2d', gridStep: 0.5 })
  gesture.commit()
  expect(useScene.document.get(item.id)).toEqual(original)
})

test.each(['tree', 'rock'] as const)(
  '%s can be placed on a site without selecting a level',
  async (kind) => {
    useViewer.getState().setSelection({ buildingId: null, levelId: null, selectedIds: [] })
    useEditor.setState({ tool: kind })
    const renderer = await create(
      <>
        <Keyboard />
        <Tools />
      </>,
    )
    try {
      await act(async () => clickOn('grid:click', grid([20.23, 0, 21.16], '3d')))
      expect(useScene.document.byKind(kind)).toHaveLength(1)
      expect(useScene.document.byKind(kind)[0]?.parentId).toBe(site.id)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  },
)

test('armed catalog selection and defaults reseed the draft and empty selection cannot place', async () => {
  useEditor.setState({ tool: 'item', selectedItem: null })
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    await act(async () => clickOn('grid:click', grid([8, 0, 8], '3d')))
    expect(useScene.document.byKind('item')).toHaveLength(0)
    const asset = itemDefinition.defaults().asset
    await act(async () => useEditor.setState({ selectedItem: { ...asset, id: 'chosen-first' } }))
    await act(async () => emitter.emit('grid:move', grid([8, 0, 8], '3d')))
    expect((usePlacementPreview.getState().node as ItemNode).asset.id).toBe('chosen-first')
    await act(async () => useEditor.setState({ selectedItem: { ...asset, id: 'chosen-second' } }))
    await act(async () => clickOn('grid:click', grid([8, 0, 8], '3d')))
    expect((useScene.document.byKind('item')[0] as ItemNode).asset.id).toBe('chosen-second')
    await act(async () => useEditor.setState({ tool: 'column' }))
    await act(async () =>
      useEditor.setState({
        toolDefaults: { ...useEditor.getState().toolDefaults, column: { width: 0.75 } },
      }),
    )
    await act(async () => clickOn('grid:click', grid([12, 0, 12], '3d')))
    expect(useScene.document.byKind('column')[0]).toMatchObject({ width: 0.75 })
  } finally {
    await renderer.unmount()
  }
})

test('unbound elevated moves do not carry the old height into a new surface offset', async () => {
  const node = itemDefinition.schema.parse({
    ...itemDefinition.defaults(),
    parentId: level.id,
    position: [2, 3, 2],
  })
  useScene.getState().createNode(node, level.id)
  useEditor.getState().setTool(null)
  useEditor.getState().setMovingNode(node)
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    await act(async () => clickOn('grid:click', grid([8, 1, 8], '3d')))
    expect(useScene.document.get(node.id)).toMatchObject({ position: [8, 1, 8] })
  } finally {
    await renderer.unmount()
  }
})

for (const view of ['2d', '3d'] as const) {
  test(`${view}: moving an unbound elevated drone preserves its height`, async () => {
    const node = robotDefinition.schema.parse({
      ...robotDefinition.defaults(),
      parentId: level.id,
      position: [2, 3, 2],
    })
    useScene.getState().createNode(node, level.id)
    clearSceneHistory()
    useEditor.getState().setTool(null)
    useEditor.getState().setMovingNode(node)
    const renderer = await create(
      <>
        <Keyboard />
        <Tools />
      </>,
    )
    let writes = 0
    const stop = useScene.subscribe((state, before) => {
      if (state.nodes !== before.nodes) writes++
    })
    try {
      await act(async () => emitter.emit('grid:move', grid([8, 0, 8], view)))
      expect(usePlacementPreview.getState().node).toMatchObject({ position: [8, 3, 8] })
      expect(writes).toBe(0)
      await act(async () => clickOn('grid:click', grid([8, 0, 8], view)))
      expect(useScene.document.get(node.id)).toMatchObject({ position: [8, 3, 8] })
      expect(writes).toBe(1)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      useScene.temporal.getState().undo()
      expect(useScene.document.get(node.id)).toMatchObject({ position: [2, 3, 2] })
    } finally {
      stop()
      await renderer.unmount()
    }
  })
}

test('floor binding keeps furniture in the level through reload and slab deletion', async () => {
  const slab = SlabNode.parse({
    parentId: level.id,
    elevation: 0.4,
    polygon: [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ],
  })
  useScene.getState().createNode(slab, level.id)
  useEditor.setState({ tool: 'item', selectedItem: itemDefinition.defaults().asset })
  const renderer = await create(
    <>
      <Keyboard />
      <Tools />
    </>,
  )
  try {
    await act(async () => clickOn('grid:click', grid([8, 0.4, 8], '3d')))
    const item = useScene.document.byKind('item')[0] as ItemNode
    expect(item).toMatchObject({
      parentId: level.id,
      position: [8, 0.4, 8],
      surfaceBinding: { target: slab.id, offset: 0 },
    })
    const parent = SlabNode.parse(useScene.document.get(slab.id))
    expect(parent.children).toEqual([])
    expect(LegacySlabNode.parse(parent)).not.toHaveProperty('children')
    const { normalizeScene, familyVersionFields } = await import(
      '@pascal-app/core/scene-migrations'
    )
    const reloaded = normalizeScene({
      nodes: JSON.parse(JSON.stringify(useScene.getState().nodes)),
      rootNodeIds: [site.id],
      ...familyVersionFields(),
    }).scene
    expect(reloaded.nodes[item.id]).toMatchObject({
      parentId: level.id,
      surfaceBinding: { target: slab.id },
    })
    useScene
      .getState()
      .setScene(reloaded.nodes as Record<AnyNodeId, AnyNode>, reloaded.rootNodeIds as AnyNodeId[])
    expect((useScene.document.get(level.id) as typeof level).children).toContain(item.id)
    useScene.getState().deleteNode(slab.id)
    expect(useScene.document.get(item.id)).toBeDefined()
  } finally {
    await renderer.unmount()
  }
})

for (const view of ['2d', '3d'] as const) {
  test(`post snaps beneath a beam while bound to a slab in ${view}`, async () => {
    registerNode(beamDefinition)
    const slab = SlabNode.parse({
      parentId: level.id,
      elevation: 0.4,
      polygon: [
        [0, 0],
        [20, 0],
        [20, 20],
        [0, 20],
      ],
    })
    const beam = BeamNode.parse({
      parentId: level.id,
      start: [8, 8],
      end: [12, 8],
      elevation: 3,
      height: 0.2,
    })
    useScene.getState().createNodes([slab, beam].map((node) => ({ node, parentId: level.id })))
    useEditor.setState({
      tool: 'column',
      toolDefaults: {
        ...useEditor.getState().toolDefaults,
        column: { role: 'post', width: 0.1397, depth: 0.1397 },
      },
    })
    const renderer = await create(
      <>
        <Keyboard />
        <Tools />
      </>,
    )
    try {
      await act(async () => clickOn('grid:click', grid([9.13, 0.4, 8.06], view)))
      const post = useScene.document.byKind('column')[0] as ColumnNode
      expect(post.position).toEqual([9.13, 0.4, 8])
      expect(post.surfaceBinding).toMatchObject({ target: slab.id })
      expect(post.height).toBeGreaterThan(2)
    } finally {
      await renderer.unmount()
    }
  })
}

for (const renamed of [false, true])
  test(`click-to-move retains the point grabbed on the source object${renamed ? ', renamed by someone else' : ''}`, async () => {
    const node = itemDefinition.schema.parse({
      ...itemDefinition.defaults(),
      parentId: level.id,
      position: [4, 0, 4],
    })
    useScene.getState().createNode(node, level.id)
    useEditor.getState().setTool(null)
    useEditor.getState().setMovingNode(node)
    const renderer = await create(
      <>
        <Keyboard />
        <Tools />
      </>,
    )
    try {
      await act(async () =>
        emitter.emit('node:move', {
          node,
          position: [4.5, 0, 4.5],
          nativeEvent: { altKey: false },
          stopPropagation() {},
        } as never),
      )
      await act(async () => emitter.emit('grid:move', grid([8.5, 0, 8.5], '3d')))
      if (renamed)
        await act(async () => useScene.getState().updateNode(node.id, { name: 'Renamed' }))
      await act(async () => emitter.emit('grid:move', grid([8.5, 0, 8.5], '3d')))
      await act(async () => clickOn('grid:click', grid([8.5, 0, 8.5], '3d')))
      expect(useScene.document.get(node.id)).toMatchObject({ position: [8, 0, 8] })
    } finally {
      await renderer.unmount()
    }
  })

for (const attachTo of ['wall', 'ceiling'] as const)
  test(`3d ${attachTo} catalog asset rejects floor hits`, async () => {
    useEditor.setState({
      tool: 'item',
      selectedItem: { ...itemDefinition.defaults().asset, attachTo },
    })
    const renderer = await create(
      <>
        <Keyboard />
        <Tools />
      </>,
    )
    try {
      const slab = SlabNode.parse({
        parentId: level.id,
        polygon: [
          [0, 0],
          [8, 0],
          [8, 8],
          [0, 8],
        ],
      })
      useScene.getState().createNode(slab, level.id)
      const hit = {
        node: slab,
        position: [3, 0, 3],
        normal: [0, 1, 0],
        nativeEvent: { altKey: false },
        stopPropagation() {},
      } as never
      await act(async () => emitter.emit('node:move', hit))
      await act(async () => clickOn('node:click', hit))
      expect(useScene.document.byKind('item')).toHaveLength(0)
    } finally {
      await renderer.unmount()
    }
  })

test('free catalog wall placement preserves catalog mounting metadata', () => {
  const node = itemDefinition.schema.parse({
    ...itemDefinition.defaults(),
    surfaceBinding: { target: wall.id, feature: 'a', u: 2, v: 1, pose: 'normal' },
  })
  const { node: placed } = (itemDefinition.placement as PlacedDefinition<typeof node>).plan!(
    node,
    useScene.getState().nodes,
  )
  expect(placed.asset).toEqual(node.asset)
})

test('legacy unbound wall items retain a flat-spin handle', () => {
  const node = itemDefinition.schema.parse({
    ...itemDefinition.defaults(),
    parentId: wall.id,
    wallId: wall.id,
    asset: { ...itemDefinition.defaults().asset, attachTo: 'wall' },
  })
  const handles =
    typeof itemDefinition.handles === 'function'
      ? itemDefinition.handles(node, createSceneApi(useScene))
      : itemDefinition.handles!
  const spin = handles.find((h) => h.kind === 'angle' && h.rotationPlane === 'node-normal')
  expect(spin).toBeDefined()
  if (spin?.kind === 'angle')
    expect(spin.apply(node, 0.4, createSceneApi(useScene))).toMatchObject({ rotation: [0, 0, 0.4] })
})

test('wall registers have no horizontal yaw gizmo and surface spin preserves the plan footprint', async () => {
  const { buildDuctTerminalFloorplan } = await import('../duct-terminal/floorplan')
  const node = ductTerminalDefinition.schema.parse({
    ...ductTerminalDefinition.defaults(),
    parentId: level.id,
    mount: 'wall',
    surfaceBinding: { target: wall.id, feature: 'a', u: 2, v: 1, pose: 'normal' },
  })
  expect(withGizmoHandles(node, []).filter((h) => h.kind === 'angle')).toHaveLength(0)
  expect(buildDuctTerminalFloorplan({ ...node, surfaceRotation: 0.7 }, {} as never)).toEqual(
    buildDuctTerminalFloorplan(node, {} as never),
  )
})

test('slab-bound floor-placed frames add the slab lift only once', () => {
  const slab = SlabNode.parse({
    parentId: level.id,
    elevation: 1.2,
    polygon: [
      [0, 0],
      [8, 0],
      [8, 8],
      [0, 8],
    ],
  })
  const node = ColumnNode.parse({
    parentId: level.id,
    position: [2, 1.2, 2],
    surfaceBinding: { target: slab.id, feature: 'top', u: 2, v: 2, pose: 'vertical' },
  })
  useScene.getState().createNode(slab, level.id)
  useScene.getState().createNode(node, level.id)
  const nodes = useScene.getState().nodes
  expect(worldPoses(nodes, { explicitParents: true }).pose(node.id)!.position[1]).toBeCloseTo(1.2)
})

for (const mount of ['wall-side', 'ceiling'] as const)
  test(`3d ${mount} procedural item rejects a floor while moving`, async () => {
    const { ProceduralItemNode, shelfRecipe } = await import('@pascal-app/core/procedural-items')
    const { proceduralItemDefinition } = await import('../procedural-item/definition')
    registerNode({ ...proceduralItemDefinition, preview: undefined })
    const { CeilingNode } = await import('@pascal-app/core')
    const host =
      mount === 'ceiling'
        ? CeilingNode.parse({
            parentId: level.id,
            polygon: [
              [0, 0],
              [8, 0],
              [8, 8],
              [0, 8],
            ],
          })
        : wall
    if (mount === 'ceiling') useScene.getState().createNode(host, level.id)
    const node = ProceduralItemNode.parse({
      parentId: host.id,
      wallId: mount === 'wall-side' ? wall.id : undefined,
      side: mount === 'wall-side' ? 'front' : undefined,
      position: mount === 'ceiling' ? [3, 0, 3] : [3, 0.5, 0],
      recipe: {
        ...shelfRecipe,
        mounting: { attachTo: mount, reference: 'mount' },
        surfaces: [
          {
            id: 'mount',
            label: 'Mount',
            position: mount === 'ceiling' ? [0, 'height', 0] : [0, 0, -0.18],
            rotation: mount === 'ceiling' ? [0, 0, 0] : [-Math.PI / 2, 0, 0],
            size: [0.2, 0.2],
          },
        ],
      },
    })
    useScene.getState().createNode(node, host.id)
    useEditor.getState().setMovingNode(node)
    const renderer = await create(
      <>
        <Keyboard />
        <PlacementFamilyTool />
      </>,
    )
    try {
      const hit = {
        node: level,
        position: [3, 0, 3],
        normal: [0, 1, 0],
        nativeEvent: { altKey: false },
        stopPropagation() {},
      } as never
      await act(async () => emitter.emit('node:move', hit))
      await act(async () => clickOn('node:click', hit))
      expect(useScene.document.get(node.id)).toEqual(node)
    } finally {
      await renderer.unmount()
    }
  })

describe('with snapping off, what plugs in', () => {
  const run = (kind: string, path: [number, number, number][], data = {}) => {
    const definition = nodeRegistry.get(kind)!
    return definition.schema.parse({ ...definition.defaults(), parentId: level.id, path, ...data })
  }
  const aimed = (at: [number, number, number], from: [number, number, number]) => {
    const ray = [0, 1, 2].map((i) => at[i]! - from[i]!)
    const length = Math.hypot(...ray)
    const reach = from[1] / (from[1] - at[1])
    const point = from.map((v, i) => v + ray[i]! * reach) as [number, number, number]
    return {
      ...(grid(point, '3d') as object),
      localRay: { origin: from, direction: ray.map((v) => v / length) },
      localFrameId: level.id,
    } as never
  }
  beforeEach(() => {
    registerNode(ductSegmentDefinition as never)
    registerNode(pipeSegmentDefinition as never)
    useEditor.getState().setSnappingMode('item', 'off')
  })
  const END: [number, number, number] = [4, 2.4, 5]
  test.each([
    ['duct-terminal', 'duct-segment', { system: 'supply' }],
    ['pipe-trap', 'pipe-segment', { system: 'waste' }],
  ] as const)('a %s joins the end that is pointed at, in both views', async (kind, on, data) => {
    const path: [number, number, number][] =
      kind === 'pipe-trap' ? [END, [8, 2.4, 5]] : [[4, 2.4, 1], END]
    const other = run(on, path, data) as never
    useScene.getState().createNode(other, level.id)
    const port = kind === 'pipe-trap' ? 'start' : 'end'
    const target = linkPorts(other)!.find(({ id }) => id === port)!
    useEditor.setState({ tool: kind })
    const renderer = await create(<Tools />)
    const gap = () => {
      const node = usePlacementPreview.getState().node
      return Math.min(
        ...linkPorts(node!)!.map(({ position }) =>
          Math.hypot(...position.map((v, i) => v - target.position[i]!)),
        ),
      )
    }
    const eye: [number, number, number] = [3, 6, 9]
    try {
      await act(async () => emitter.emit('grid:move', aimed(END, eye)))
      expect(gap()).toBeLessThan(1e-6)
      await act(async () => emitter.emit('grid:move', aimed([4.2, 2.4, 5], eye)))
      expect(gap()).toBeGreaterThan(0.1)
      await act(async () => emitter.emit('grid:move', grid([4.02, 0, 5.02], '2d')))
      expect(gap()).toBeLessThan(1e-6)
      await act(async () => emitter.emit('grid:move', grid([4.2, 0, 5.1], '2d')))
      expect(gap()).toBeGreaterThan(0.1)
    } finally {
      await renderer.unmount()
    }
  })

  test('nothing is drawn to the middle line of a wall', async () => {
    registerNode(wallDefinition as never)
    useEditor.setState({ tool: 'spawn' })
    const renderer = await create(<Tools />)
    try {
      await act(async () => emitter.emit('grid:move', grid([5, 0, 0.12], '3d')))
      expect(
        (usePlacementPreview.getState().node as { position: number[] }).position[2],
      ).toBeCloseTo(0.12)
    } finally {
      await renderer.unmount()
    }
  })
})
