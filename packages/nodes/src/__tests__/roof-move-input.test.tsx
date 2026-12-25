import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  DrawingFamilyMoveTool,
  getMovingNode,
  sceneLayout,
  useEditor,
  useInteractionScope,
  useKeyboard,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { builtinPlugin } from '../index'

// A roof and its planes picked up with Move, in both views: one mover, their own grip's.

const building = BuildingNode.parse({ id: 'building_r' })
const level = LevelNode.parse({ id: 'level_r', parentId: building.id, level: 0, height: 3 })
const upper = LevelNode.parse({ id: 'level_u', parentId: building.id, level: 1, height: 3 })

let mounted: { unmount(): Promise<void> } | null = null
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
    ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame', 'Element'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ]),
  )
  globalThis.Element = class {
    closest() {
      return useEditor.getState().isFloorplanHovered ? this : null
    }
  } as never
  globalThis.window = Object.assign(new EventTarget(), {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
  }) as unknown as Window & typeof globalThis
  globalThis.document = { body: { style: {} } } as unknown as Document
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes) registerNode(definition as never)
  scene([building, level, upper])
})

afterEach(async () => {
  await mounted?.unmount()
  mounted = null
  restore()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  useInteractionScope.getState().end()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  for (const [key, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

function scene(nodes: AnyNode[]) {
  const byParent = (id: string) => nodes.filter((node) => node.parentId === id).map(({ id }) => id)
  useScene
    .getState()
    .setScene(
      Object.fromEntries(
        nodes.map((node) => [
          node.id,
          'children' in node ? { ...node, children: byParent(node.id) } : node,
        ]),
      ) as never,
      [building.id],
    )
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useViewer.setState({ unit: 'metric', metricNotation: 'meters' })
  useEditor.setState({
    mode: 'select',
    tool: null,
    phase: 'structure',
    workspaceMode: 'edit',
    gridSnapStep: 0.5,
    snappingModeByContext: { ...previous.editor.snappingModeByContext, polygon: 'lines' },
    continuationByContext: { ...previous.editor.continuationByContext, point: 'single' },
    toolDefaults: {},
  } as never)
}

function Keyboard() {
  useKeyboard()
  return null
}
const key = (value: string, extra = {}) =>
  act(async () =>
    window.dispatchEvent(
      Object.assign(new Event('keydown', { cancelable: true }), { key: value, ...extra }),
    ),
  )
const event = (x: number, z: number, extra = {}) =>
  ({
    position: [x, 0, z],
    localPosition: [x, 0, z],
    nativeEvent: { altKey: false, target: new Element(), ...extra },
  }) as never
const click = (x: number, z: number, extra = {}) =>
  act(async () => emitter.emit('grid:click', event(x, z, extra)))
const move = (x: number, z: number, extra = {}) =>
  act(async () => emitter.emit('grid:move', event(x, z, extra)))
const mount = async (view: '2d' | '3d') => {
  useEditor.setState({
    isFloorplanHovered: view === '2d',
    viewLayouts: { edit: sceneLayout(view) },
  })
  await mounted?.unmount()
  mounted = await create(
    <>
      <Keyboard />
      <DrawingFamilyMoveTool headless={view === '2d'} />
    </>,
  )
}
const steps = () => useScene.temporal.getState().pastStates.length
const now = <T extends AnyNode>(id: string) => useScene.getState().nodes[id as AnyNodeId] as T
const live = (id: string) =>
  ({
    ...useLiveTransforms.getState().get(id as AnyNodeId),
    ...useLiveNodeOverrides.getState().get(id as AnyNodeId),
  }) as { position?: number[]; rotation?: number }

/** An 8 × 6 m roof on the walls of a room of that size, its middle at (4, 3). */
function roofed() {
  const corners: [number, number][] = [
    [0.2, 0],
    [8.2, 0],
    [8.2, 6],
    [0.2, 6],
  ]
  const walls = corners.map((start, index) =>
    WallNode.parse({
      id: `wall_${index}`,
      parentId: level.id,
      start,
      end: corners[(index + 1) % 4],
      height: 2.7,
      thickness: 0.1,
    }),
  )
  const roof = RoofNode.parse({ id: 'roof_m', parentId: upper.id, position: [14, 0, 3] })
  const plane = RoofSegmentNode.parse({ id: 'rseg_m', parentId: roof.id, width: 8, depth: 6 })
  scene([building, level, upper, ...walls, roof, plane])
  useViewer.getState().setSelection({ levelId: upper.id, selectedIds: [] })
  useEditor.setState({
    snappingModeByContext: { ...useEditor.getState().snappingModeByContext, polygon: 'grid' },
  } as never)
}

for (const view of ['2d', '3d'] as const)
  for (const id of ['roof_m', 'rseg_m'] as const) {
    const pick = async () => {
      await mounted?.unmount()
      mounted = null
      useEditor.getState().setMovingNode(now(id) as never)
      await mount(view)
      await move(14, 3)
    }

    test(`${view} ${id}: Move catches the walls below, turns by 45°, and lands in one undo`, async () => {
      roofed()
      const before = now<RoofNode>(id)
      await pick()
      let writes = 0
      const stop = useScene.subscribe((state, prior) => {
        if (state.nodes !== prior.nodes) writes++
      })
      // 10 cm off the room: its edges take the walls' lines, not the grid's.
      await move(4.3, 3.1)
      const at = id === 'roof_m' ? [4.2, 3] : [-9.8, 0]
      expect(live(id).position?.[0]).toBeCloseTo(at[0]!, 5)
      expect(live(id).position?.[2]).toBeCloseTo(at[1]!, 5)
      await key('r')
      expect(live(id).rotation).toBeCloseTo(Math.PI / 4, 6)
      await key('t')
      expect(live(id).rotation ?? 0).toBeCloseTo(0, 6)
      expect(writes).toBe(0)
      await click(4.3, 3.1)
      stop()
      expect(now<RoofNode>(id).position[0]).toBeCloseTo(at[0]!, 5)
      expect(now<RoofNode>(id).position[2]).toBeCloseTo(at[1]!, 5)
      expect(useViewer.getState().selection.selectedIds as string[]).toEqual([id])
      expect(steps()).toBe(1)
      useScene.temporal.getState().undo()
      expect(now<RoofNode>(id)).toEqual(before)
    })

    test(`${view} ${id}: Alt holds it free, and Escape puts it back`, async () => {
      roofed()
      const before = now<RoofNode>(id)
      await pick()
      await move(4.33, 3.12, { altKey: true })
      expect(live(id).position?.[0]).toBeCloseTo((id === 'roof_m' ? 14 : 0) - 9.67, 5)
      await key('Escape')
      expect(live(id)).toEqual({})
      expect(now<RoofNode>(id)).toBe(before)
      expect(steps()).toBe(0)
    })
  }

for (const view of ['2d', '3d'] as const) {
  const blur = () => act(async () => void window.dispatchEvent(new Event('blur')))
  const start = async () => {
    roofed()
    useEditor.getState().setMovingNode(now('roof_m') as never)
    await mount(view)
    await move(14, 3)
    await move(4.3, 3.1)
    expect(live('roof_m').position).toBeDefined()
  }

  test(`${view} roof: losing the window clears what the move showed, and it goes on after`, async () => {
    await start()
    await blur()
    expect(live('roof_m')).toEqual({})
    expect(live('rseg_m')).toEqual({})
    expect(steps()).toBe(0)
    await move(4.3, 3.1)
    await click(4.3, 3.1)
    expect(now<RoofNode>('roof_m').position[0]).toBeCloseTo(4.2, 5)
    expect(steps()).toBe(1)
  })

  test(`${view} roof: a held press that loses the window is dropped`, async () => {
    useEditor.setState({ placementDragMode: true })
    await start()
    await blur()
    expect(live('roof_m')).toEqual({})
    expect(getMovingNode()).toBeNull()
    await click(4.3, 3.1)
    expect(now<RoofNode>('roof_m').position[0]).toBe(14)
    expect(steps()).toBe(0)
  })
}
