import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNode,
  BuildingNode,
  buildBindTopPatch,
  buildTopHeightEdit,
  buildUnbindTopPatch,
  collectVerticalDatums,
  computeRoomVolume,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  runAsSceneCommitAuthor,
  type SceneApi,
  SlabNode,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import {
  buildIntentTopHandleDescriptor,
  editByHand,
  InspectedNodesContext,
  IntentHeightRow,
  openedFloorWords,
  Inspector as ParametricInspector,
  sayWhenFloorOpens,
  useEditor,
  useFloorplanMode,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { describeZoneOutline, resolveRoomAssemblyHeights } from '@pascal-app/viewer/ui'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { builtinPlugin } from '../index'

const originalScene = useScene.getState()
const originalEditor = useEditor.getState()
const originalFloorplan = useFloorplanMode.getState()
const globals = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'ResizeObserver'] as const
const originalGlobals = globals.map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
)
const originalViewer = useViewer.getState()

function seedRoomScene() {
  const building = BuildingNode.parse({ id: 'building_rv' })
  const level0 = LevelNode.parse({
    id: 'level_0',
    parentId: building.id,
    level: 0,
    height: 3.0,
    children: ['zone_1', 'slab_0', 'roof_1'],
  })
  const level1 = LevelNode.parse({
    id: 'level_1',
    parentId: building.id,
    level: 1,
    height: 3.0,
    children: [],
  })
  const poly: [number, number][] = [
    [-4, -3],
    [4, -3],
    [4, 3],
    [-4, 3],
  ]
  const slab0 = SlabNode.parse({
    id: 'slab_0',
    parentId: level0.id,
    polygon: poly,
    elevation: 0.1,
    thickness: 0.1,
    zoneIds: ['zone_1'],
  })
  const roof = RoofNode.parse({
    id: 'roof_1',
    parentId: level0.id,
    position: [0, 3.0, 0],
    children: ['rseg_1'],
  })
  const seg = RoofSegmentNode.parse({
    id: 'rseg_1',
    parentId: roof.id,
    position: [0, 0, 0],
    width: 8,
    depth: 6,
    pitch: 45,
    roofType: 'gable',
    overhang: 0,
    thickness: 0.2,
  })
  const zone = ZoneNode.parse({
    id: 'zone_1',
    parentId: level0.id,
    name: 'Loft',
    polygon: poly,
    spaceRole: 'room',
    top: { target: roof.id, feature: 'underside', offset: 0 },
  })
  const nodes: Record<string, AnyNode> = {
    [building.id]: building,
    [level0.id]: level0,
    [level1.id]: level1,
    [slab0.id]: slab0,
    [roof.id]: roof,
    [seg.id]: seg,
    [zone.id]: zone,
  }
  useScene.getState().setScene(nodes, [building.id])
  return { building, level0, level1, slab0, roof, seg, zone }
}

describe('3D room panel generated rows and shared 3D highlight', () => {
  let happy: Window
  let container: HTMLDivElement
  let root: Root | null = null
  let restoreRegistry: () => void

  beforeEach(() => {
    restoreRegistry = nodeRegistry._snapshot()
    for (const def of builtinPlugin.nodes) {
      if (!nodeRegistry.get(def.kind)) registerNode(def)
    }
    happy = new Window({ url: 'http://localhost/' })
    globalThis.ResizeObserver = happy.ResizeObserver as unknown as typeof ResizeObserver
    globalThis.window = happy as unknown as typeof globalThis.window
    globalThis.document = happy.document as unknown as Document
    globalThis.HTMLElement = happy.HTMLElement as unknown as typeof HTMLElement
    globalThis.Element = happy.Element as unknown as typeof Element
    globalThis.Node = happy.Node as unknown as typeof Node
    container = document.createElement('div')
    document.body.appendChild(container)
    useViewer.setState({ unit: 'metric', metricNotation: 'meters' })
  })

  afterEach(() => {
    if (root) {
      act(() => root!.unmount())
      root = null
    }
    container.remove()
    happy.close()
    for (const [key, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    useEditor.setState(originalEditor)
    useFloorplanMode.setState(originalFloorplan)
    useScene.setState(originalScene)
    useViewer.setState(originalViewer)
    restoreRegistry()
  })

  test('Top offers the roof and a free Top height changes room geometry until reset', () => {
    const { zone, roof } = seedRoomScene()
    const state = useScene.getState()
    expect(
      collectVerticalDatums(state.nodes, zone.id, { forField: 'top' }).map((d) => d.target),
    ).toContain(roof.id)
    state.updateNode(
      zone.id,
      buildUnbindTopPatch({ node: zone, nodes: state.nodes, resolvedHeight: 6 }),
    )
    const nodes = useScene.getState().nodes
    const room = nodes[zone.id] as ZoneNode
    expect(computeRoomVolume(room, nodes)?.maxTopY).toBe(
      computeRoomVolume(zone, state.nodes)?.meanTopY,
    )
    state.updateNode(room.id, buildTopHeightEdit({ node: room, nodes, requestedHeight: 2.2 }).patch)
    const after = useScene.getState().nodes
    expect(computeRoomVolume(after[zone.id] as ZoneNode, after)?.maxClearHeight).toBeCloseTo(2.2)
  })

  test('an unbound cap reaches the shared highlight and resets to the plate-to-storey height', () => {
    const { zone, level0 } = seedRoomScene()
    const state = useScene.getState()
    state.updateNode(zone.id, { top: undefined })
    const views = () => useScene.getState().nodes
    const edited = () => views()[zone.id] as ZoneNode
    state.updateNode(
      zone.id,
      buildTopHeightEdit({ node: edited(), nodes: views(), requestedHeight: 2.2 }).patch,
    )
    const selection = describeZoneOutline(level0.id, edited())!
    expect(resolveRoomAssemblyHeights(selection, views())?.maxClearHeight).toBeCloseTo(2.2)
    state.updateNode(zone.id, { top: undefined })
    expect(edited().ceilingHeight).toBe(zone.ceilingHeight)
  })

  test('binding, editing an offset and clearing the choice never rewrite the ceiling', () => {
    const { zone, level0, slab0 } = seedRoomScene()
    const { nodes } = useScene.getState()
    const datum = { target: level0.id, feature: 'top' }
    const bind = buildBindTopPatch({ node: zone, nodes, datum })
    expect(bind).toEqual({ top: { ...datum, offset: 0 } })
    const attached = { ...zone, top: { ...datum, offset: 0 } }
    const view = { ...nodes, [zone.id]: attached }
    expect(
      buildTopHeightEdit({ node: attached, nodes: view, requestedHeight: 2.8, baseElevation: 0.1 })
        .patch,
    ).toEqual({ top: { ...datum, offset: -0.1 } })
    expect(buildUnbindTopPatch({ node: attached, nodes: view, resolvedHeight: 2.9 })).toEqual({
      top: { value: 3 },
    })
    expect(
      collectVerticalDatums(nodes, zone.id, { forField: 'top' }).some((d) => d.target === slab0.id),
    ).toBeFalse()
  })
  describe('floor opened above', () => {
    let stop = () => {}
    afterEach(() => stop())
    const said = async () => {
      await Promise.resolve()
      return useFloorplanMode.getState().notice
    }
    const upstairs = () => {
      const { zone, level1 } = seedRoomScene()
      useScene.getState().updateNode(zone.id, { top: undefined })
      const upper = ZoneNode.parse({
        id: 'zone_library',
        name: 'Library',
        spaceRole: 'room',
        parentId: level1.id,
        polygon: zone.polygon,
      })
      const floor = SlabNode.parse({
        id: 'slab_1',
        parentId: level1.id,
        polygon: zone.polygon,
        zoneIds: [upper.id],
      })
      useScene.getState().createNode(upper, level1.id)
      useScene.getState().createNode(floor, level1.id)
      useFloorplanMode.setState({ notice: null })
      stop = sayWhenFloorOpens()
      return zone
    }
    const raise = (id: ZoneNode['id'], value: number) =>
      editByHand([{ id, data: { top: { value } } }])

    test('is done at once and said by the names of the rooms, with a way back', async () => {
      const zone = upstairs()
      expect(raise(zone.id, 6)).toEqual({ ok: true })
      const notice = await said()
      expect(notice?.message).toBe('Opened the floor above in Library')
      expect(notice?.answer).toMatchObject({ label: 'Undo', offer: true })
      act(() => notice!.answer!.run())
      expect((useScene.getState().nodes[zone.id] as ZoneNode).top).toBeUndefined()
      expect(await said()).toBeNull()
    })

    test('is said once: a higher top opens nothing more, and the next edit takes the offer away', async () => {
      const zone = upstairs()
      raise(zone.id, 6)
      expect(await said()).not.toBeNull()
      raise(zone.id, 6.2)
      expect(await said()).toBeNull()
    })

    test('is not said of undo, redo, a peer or an agent', async () => {
      const zone = upstairs()
      raise(zone.id, 6)
      await said()
      const { undo, redo } = useScene.temporal.getState()
      undo()
      expect(await said()).toBeNull()
      redo()
      expect(await said()).toBeNull()
      undo()
      runAsSceneCommitAuthor('agent', () => raise(zone.id, 6))
      expect(await said()).toBeNull()
      useScene.getState().updateNode(zone.id, { top: undefined })
      useScene.transaction(() => useScene.getState().updateNode(zone.id, { top: { value: 6 } }), {
        origin: 'host',
        history: 'ignore',
      })
      expect(await said()).toBeNull()
    })

    test('shares the notice with what else is said of the edit', async () => {
      const zone = upstairs()
      raise(zone.id, 6)
      useFloorplanMode.getState().showNotice('Kitchen joined Hall.')
      expect((await said())?.message).toBe(
        'Kitchen joined Hall.\nOpened the floor above in Library',
      )
    })

    test('names a few rooms and counts the others', () => {
      const rooms = ['Bathroom', 'Bedroom', 'Study', 'Office', 'Hall'].map((name) =>
        ZoneNode.parse({ name, polygon: [] }),
      )
      expect(openedFloorWords(rooms.slice(0, 2))).toBe(
        'Opened the floor above in Bathroom and Bedroom',
      )
      expect(openedFloorWords(rooms)).toBe(
        'Opened the floor above in Bathroom, Bedroom, and 3 more rooms',
      )
    })
  })

  test('the arrow of a room keeps to the grid, as the help box says', () => {
    const { zone } = seedRoomScene()
    const arrow = buildIntentTopHandleDescriptor(zone, {
      nodes: () => useScene.getState().nodes,
    } as unknown as SceneApi)
    expect(arrow).toMatchObject({ gridSnap: true })
  })

  test('renders read-only Volume generated rows and shared Top binding chips for a 3D room', () => {
    const { zone } = seedRoomScene()
    act(() => {
      root = createRoot(container)
      root.render(
        <InspectedNodesContext.Provider value={[zone.id]}>
          <ParametricInspector embedded nodeId={zone.id} />
          <IntentHeightRow nodeId={zone.id} />
        </InspectedNodesContext.Provider>,
      )
    })

    const text = container.textContent ?? ''
    expect(text).toContain('Volume')
    expect(text).toContain('m³')
    expect(text).toContain('Height4.9m average, 6.4m highest')
    expect(text).not.toContain('Clear height')
    expect(text).toContain('Wall surface')
    expect(text).toContain('Ceiling surface')
    expect(container.querySelector('[data-intent-attach="base"]')).toBeNull()
    expect(container.querySelector('[data-intent-chip="top"]')).not.toBeNull()
  })
})
