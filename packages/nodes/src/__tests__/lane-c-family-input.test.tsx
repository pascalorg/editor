import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  emitter,
  GutterNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SiteNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  DrawingFamilyMoveTool,
  DrawingFamilyTool,
  PlacementFamilyTool,
  sceneLayout,
  useDrawingFamilyPreview,
  useEditor,
  useInteractionScope,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { CompilerStandIn, RenderCompiler } from '@pascal-app/viewer/engine'
import { act, create } from '@react-three/test-renderer'
import { Group } from 'three'
import { beamDefinition } from '../beam/definition'
import { ceilingDefinition } from '../ceiling/definition'
import { columnDefinition } from '../column/definition'
import { doorDefinition } from '../door/definition'
import { downspoutDefinition } from '../downspout/definition'
import { beginFenceFeaturePlacement } from '../fence/features'
import { fenceGateDefinition, fenceOpeningDefinition } from '../fence-feature/definition'
import { gutterDefinition } from '../gutter/definition'
import { hedgeDefinition } from '../hedge/definition'
import { linesetDefinition } from '../lineset/definition'
import { liquidLineDefinition } from '../liquid-line/definition'
import { plantingDefinition } from '../planting/definition'
import { proceduralItemDefinition } from '../procedural-item/definition'
import { roofDefinition } from '../roof/definition'
import { roofSegmentDefinition } from '../roof-segment/definition'
import { slabDefinition } from '../slab/definition'
import { structuralGridDefinition } from '../structural-grid/definition'
import { wallDefinition } from '../wall/definition'
import { stubHtml } from './harness'
import { click as clickOn } from './press-click'

const site = SiteNode.parse({ id: 'site_lane' })
const building = BuildingNode.parse({ id: 'building_draw', parentId: site.id })
const level = LevelNode.parse({ id: 'level_draw', parentId: building.id, height: 3.2 })
const drawings = [
  hedgeDefinition,
  plantingDefinition,
  structuralGridDefinition,
  ceilingDefinition,
  linesetDefinition,
  liquidLineDefinition,
]
let restore: () => void
let html: ReturnType<typeof stubHtml>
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
  html = stubHtml()
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of drawings) registerNode(definition)
  registerNode(doorDefinition)
  registerNode(fenceGateDefinition)
  registerNode(fenceOpeningDefinition)
  registerNode(proceduralItemDefinition)
  registerNode(beamDefinition)
  registerNode(slabDefinition)
  registerNode(wallDefinition)
  registerNode(columnDefinition)
  useScene
    .getState()
    .setScene({ [site.id]: site, [building.id]: building, [level.id]: level }, [site.id])
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useViewer.setState({ unit: 'metric', metricNotation: 'meters' })
  useEditor.setState({
    mode: 'build',
    tool: 'beam',
    phase: 'structure',
    workspaceMode: 'edit',
    viewLayouts: { edit: sceneLayout('3d') },
    continuationByContext: { ...previous.editor.continuationByContext, point: 'repeat' },
    toolDefaults: {},
  })
})
afterEach(() => {
  html.mockRestore()
  restore()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  useInteractionScope.getState().end()
  for (const [key, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})
function Keyboard() {
  useKeyboard()
  return null
}
const key = (value: string) =>
  act(async () =>
    window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: value })),
  )
const grid = (x: number, z: number, extra = {}) =>
  ({
    position: [x, (extra as { worldY?: number }).worldY ?? 0, z],
    localPosition: [x, (extra as { worldY?: number }).worldY ?? 0, z],
    nativeEvent: { altKey: false, target: new Element(), ...extra },
  }) as never
const click = (x: number, z: number, extra = {}) =>
  act(async () => clickOn('grid:click', grid(x, z, extra)))
const move = (x: number, z: number, extra = {}) =>
  act(async () => emitter.emit('grid:move', grid(x, z, extra)))
const mount = (view: '2d' | '3d') => {
  useEditor.setState({
    isFloorplanHovered: view === '2d',
    viewLayouts: { edit: sceneLayout(view) },
  })
  return create(
    <>
      <Keyboard />
      <DrawingFamilyTool headless={view === '2d'} />
    </>,
  )
}

for (const view of ['2d', '3d'] as const) {
  for (const definition of drawings) {
    test(`${view} ${definition.kind}: place, cancel and move keep previews transient and commit one undo step`, async () => {
      useEditor.setState({
        tool: definition.kind,
        gridSnapStep: 0.25,
        continuationByContext: { ...previous.editor.continuationByContext, point: 'once' },
      })
      let writes = 0
      const unsubscribe = useScene.subscribe((state, before) => {
        if (state.nodes !== before.nodes) writes++
      })
      let renderer = await mount(view)
      try {
        await click(1, 1)
        await move(3, 1)
        expect(writes).toBe(0)
        await key('Escape')
        expect(useScene.document.byKind(definition.kind)).toHaveLength(0)
        expect(useEditor.getState().tool).toBe(definition.kind)
        await click(1, 1)
        await click(3, 1)
        if (definition.placement?.family === 'draw-area') await click(3, 3)
        if (definition.placement?.family === 'draw-area' || definition.kind === 'hedge')
          await key('Enter')
        const nodes = useScene.document.byKind(definition.kind)
        expect(nodes).toHaveLength(1)
        expect(writes).toBe(1)
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        const placed = nodes[0]!
        expect(placed.parentId).toBe(
          definition.floorplanScope === 'site'
            ? site.id
            : definition.floorplanScope === 'building'
              ? building.id
              : level.id,
        )
        useScene.temporal.getState().undo()
        expect(useScene.document.byKind(definition.kind)).toHaveLength(0)
        useScene.temporal.getState().redo()
        await renderer.unmount()
        useScene.temporal.getState().clear()
        useEditor.getState().setMovingNode(placed)
        renderer = await create(
          <>
            <Keyboard />
            <DrawingFamilyMoveTool headless={view === '2d'} />
          </>,
        )
        writes = 0
        await move(1, 1)
        await move(2, 3)
        expect(writes).toBe(0)
        await key('Escape')
        expect(useScene.document.get(placed.id)).toEqual(placed)
        await renderer.unmount()
        useEditor.getState().setMovingNode(placed)
        renderer = await create(
          <>
            <Keyboard />
            <DrawingFamilyMoveTool headless={view === '2d'} />
          </>,
        )
        await move(1, 1)
        await move(2, 3)
        await click(2, 3)
        expect(writes).toBe(1)
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        expect(useScene.document.get(placed.id)).not.toEqual(placed)
        useScene.temporal.getState().undo()
        expect(useScene.document.get(placed.id)).toEqual(placed)
      } finally {
        unsubscribe()
        await renderer.unmount()
      }
    })
  }
}

for (const view of ['2d', '3d'] as const) {
  for (const kind of ['door', 'fence-gate', 'fence-opening'] as const) {
    test(`${view} ${kind}: shared hosting, flip, rehost, cancel and undo`, async () => {
      const { FenceNode } = await import('@pascal-app/core')
      const schema = kind === 'door' ? WallNode : FenceNode
      const host = schema.parse({
        id: kind === 'door' ? 'wall_host' : 'fence_host',
        parentId: level.id,
        start: [0, 0],
        end: [10, 0],
      })
      const other = schema.parse({
        id: kind === 'door' ? 'wall_other' : 'fence_other',
        parentId: level.id,
        start: [0, 4],
        end: [10, 4],
      })
      useScene.getState().createNode(host, level.id)
      useScene.getState().createNode(other, level.id)
      useScene.temporal.getState().clear()
      useEditor.setState({
        tool: kind,
        gridSnapStep: 0.25,
        isFloorplanHovered: view === '2d',
        viewLayouts: { edit: sceneLayout(view) },
        continuationByContext: { ...previous.editor.continuationByContext, point: 'once' },
      })
      let writes = 0
      const unsubscribe = useScene.subscribe((state, before) => {
        if (state.nodes !== before.nodes) writes++
      })
      const renderer = await create(
        <>
          <Keyboard />
          <PlacementFamilyTool />
        </>,
      )
      try {
        await move(2.13, 0.1)
        expect(writes).toBe(0)
        expect(usePlacementPreview.getState().node?.parentId).toBe(host.id)
        await key('r')
        if (kind === 'door') {
          expect(usePlacementPreview.getState().node).toMatchObject({ side: 'back' })
          await key('o')
          await key('l')
          expect(usePlacementPreview.getState().node).toMatchObject({ doorType: 'double' })
        } else if (kind === 'fence-gate')
          expect(usePlacementPreview.getState().node).toMatchObject({ swing: 'outward' })
        await click(2.13, 0.1)
        const placed = useScene.document.byKind(kind)[0]!
        expect(placed).toBeDefined()
        expect(writes).toBe(1)
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        useScene.temporal.getState().clear()
        await act(async () => useEditor.getState().setMovingNode(placed))
        await move(5.13, 4.1)
        expect(usePlacementPreview.getState().node?.parentId).toBe(other.id)
        expect(writes).toBe(1)
        await key('Escape')
        expect(useScene.document.get(placed.id)).toEqual(placed)
        await act(async () => useEditor.getState().setMovingNode(placed))
        await move(5.13, 4.1)
        await click(5.13, 4.1)
        expect(useScene.document.get(placed.id)?.parentId).toBe(other.id)
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        useScene.temporal.getState().undo()
        expect(useScene.document.get(placed.id)).toEqual(placed)
      } finally {
        unsubscribe()
        await renderer.unmount()
      }
    })
  }
}

for (const view of ['2d', '3d'] as const)
  test(`${view} a gate armed from its fence takes the picked options and says why it does not fit`, async () => {
    const { FenceNode } = await import('@pascal-app/core')
    const host = FenceNode.parse({
      id: 'fence_host',
      parentId: level.id,
      start: [0, 0],
      end: [10, 0],
    })
    useScene.getState().createNode(host, level.id)
    useEditor.setState({
      gridSnapStep: 0,
      isFloorplanHovered: view === '2d',
      viewLayouts: { edit: sceneLayout(view) },
      continuationByContext: { ...previous.editor.continuationByContext, point: 'once' },
    })
    const arm = (kind: 'gate' | 'opening') => act(async () => beginFenceFeaturePlacement(kind))
    const pick = (id: string, value: string) =>
      act(async () =>
        nodeRegistry
          .get('fence-gate')!
          .toolOptions!.find((option) => option.id === id)!
          .set(value),
      )
    await arm('gate')
    const renderer = await create(
      <>
        <Keyboard />
        <PlacementFamilyTool />
      </>,
    )
    try {
      await pick('width', '2')
      await pick('leafType', 'double')
      await pick('style', 'privacy')
      await move(3, 0.1)
      await click(3, 0.1)
      const gate = useScene.document.byKind('fence-gate')[0]!
      expect(gate).toMatchObject({
        parentId: host.id,
        width: 2,
        leafType: 'double',
        style: 'privacy',
        matchFenceStyle: false,
      })
      expect(gate.center).toBeCloseTo(3)
      // The next one starts from what was picked, and does not go over the first.
      await arm('gate')
      await move(4, 0.1)
      expect(usePlacementPreview.getState()).toMatchObject({
        valid: false,
        reason: 'That spot overlaps another gate or passage. Choose a clear section.',
        node: { width: 2 },
      })
      await click(4, 0.1)
      await move(9.5, 0.1)
      expect(usePlacementPreview.getState().reason).toBe(
        'Move farther from the fence end or reduce the opening width.',
      )
      // Alt lets it over another one, as for a door, but not past the end of its fence.
      const alt = { altKey: true }
      await move(9.5, 0.1, alt)
      expect(usePlacementPreview.getState()).toMatchObject({
        valid: false,
        reason: 'Move farther from the fence end or reduce the opening width.',
      })
      await click(9.5, 0.1, alt)
      await move(4, 0.1, alt)
      expect(usePlacementPreview.getState().valid).toBe(true)
      expect(useScene.document.byKind('fence-gate')).toHaveLength(1)
      await arm('opening')
      await move(9.8, 0.1, alt)
      expect(usePlacementPreview.getState().valid).toBe(false)
      await move(7, 0.1)
      await click(7, 0.1)
      expect(useScene.document.byKind('fence-opening')[0]).toMatchObject({
        parentId: host.id,
        width: 1.1,
      })
    } finally {
      await renderer.unmount()
      useEditor.getState().setToolDefaults('fence-gate', null)
    }
  })

for (const view of ['2d', '3d'] as const) {
  for (const mounting of ['wall-side', 'ceiling'] as const) {
    test(`${view} procedural ${mounting} rehosts through the family with no preview writes`, async () => {
      const { CeilingNode } = await import('@pascal-app/core')
      const { ProceduralItemNode, parseRecipe, shelfRecipe } = await import(
        '@pascal-app/core/procedural-items'
      )
      const host =
        mounting === 'wall-side'
          ? WallNode.parse({ parentId: level.id, start: [0, 0], end: [10, 0] })
          : CeilingNode.parse({
              parentId: level.id,
              polygon: [
                [0, 0],
                [10, 0],
                [10, 10],
                [0, 10],
              ],
            })
      const recipe = parseRecipe({
        ...shelfRecipe,
        mounting: { attachTo: mounting, reference: 'mount' },
        surfaces: [
          {
            id: 'mount',
            label: 'Mount',
            rotation: mounting === 'wall-side' ? [-Math.PI / 2, 0, 0] : [0, 0, 0],
            position: mounting === 'ceiling' ? [0, 'height', 0] : [0, 0.5, -0.2],
            size: ['width', 'depth'],
          },
        ],
      })
      const node = ProceduralItemNode.parse({
        parentId: host.id,
        wallId: mounting === 'wall-side' ? host.id : undefined,
        side: mounting === 'wall-side' ? 'front' : undefined,
        recipe,
        position: [2, mounting === 'wall-side' ? 1 : 0, 2],
      })
      useScene.getState().createNode(host, level.id)
      useScene.getState().createNode(node, host.id)
      useScene.temporal.getState().clear()
      useEditor.setState({
        mode: 'select',
        tool: null,
        isFloorplanHovered: view === '2d',
        viewLayouts: { edit: sceneLayout(view) },
        gridSnapStep: 0.25,
      })
      useEditor.getState().setMovingNode(node)
      const renderer = await create(
        <>
          <Keyboard />
          <PlacementFamilyTool />
        </>,
      )
      const baseline = useScene.getState().nodes
      try {
        await move(4.13, mounting === 'wall-side' ? 0.1 : 4.13, { worldY: 1 })
        expect(useScene.getState().nodes).toBe(baseline)
        expect(usePlacementPreview.getState().node?.parentId).toBe(host.id)
        expect(usePlacementPreview.getState().valid).toBe(true)
        await key('r')
        if (mounting === 'wall-side') {
          expect(usePlacementPreview.getState().node).toMatchObject({ side: 'back' })
          const before = usePlacementPreview.getState().node
          await key('t')
          expect(usePlacementPreview.getState().node).toEqual(before)
        }
        const rotated = usePlacementPreview.getState().node as typeof node
        if (mounting === 'ceiling') expect(rotated.rotation[1]).toBeCloseTo(Math.PI / 4)
        await click(4.13, mounting === 'wall-side' ? 0.1 : 4.13, { worldY: 1 })
        const committed = useScene.document.get(node.id) as typeof node
        expect(committed.surfaceBinding).toEqual(rotated.surfaceBinding)
        if (mounting === 'ceiling') expect(committed.rotation[1]).toBeCloseTo(Math.PI / 4)
        else expect(committed.side).toBe('back')
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        useScene.temporal.getState().undo()
        expect(JSON.parse(JSON.stringify(useScene.getState().nodes[node.id]))).toEqual(
          JSON.parse(JSON.stringify(baseline[node.id])),
        )
      } finally {
        await renderer.unmount()
      }
    })
  }
}

for (const view of ['2d', '3d', 'split'] as const) {
  test(`${view} building gizmo moves with grab offset, free place, rotation, cancel and undo`, async () => {
    const { buildingDefinition } = await import('../building/definition')
    const { withGizmoHandles } = await import('@pascal-app/editor')
    registerNode(buildingDefinition)
    expect(withGizmoHandles(building, []).some((h) => h.kind === 'point' && h.mover)).toBe(true)
    useEditor.setState({
      mode: 'select',
      tool: null,
      gridSnapStep: 0.25,
      isFloorplanHovered: view !== '3d',
      viewLayouts: { edit: sceneLayout(view) },
    })
    useEditor.getState().setMovingNode(building)
    if (view === 'split') useEditor.getState().setMovingNodeOrigin('2d')
    const renderer = await create(
      <>
        <Keyboard />
        <DrawingFamilyMoveTool headless={view !== '3d'} />
      </>,
    )
    const baseline = useScene.getState().nodes
    try {
      await move(1, 2)
      await move(3.13, 4.13)
      expect(usePlacementPreview.getState().node).toMatchObject({ position: [2.25, 0, 2.25] })
      expect(useScene.getState().nodes).toBe(baseline)
      await key('r')
      expect(usePlacementPreview.getState().node).toMatchObject({ rotation: [0, Math.PI / 4, 0] })
      await key('Escape')
      expect(useScene.getState().nodes).toBe(baseline)
      await act(async () => {
        useEditor.getState().setMovingNode(building)
        if (view === 'split') useEditor.getState().setMovingNodeOrigin('2d')
      })
      await move(1, 2)
      await click(3.13, 4.13, { altKey: true })
      expect(useScene.document.get(building.id)).toMatchObject({ position: [2.13, 0, 2.13] })
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      useScene.temporal.getState().undo()
      expect(useScene.document.get(building.id)).toEqual(baseline[building.id])
    } finally {
      await renderer.unmount()
    }
  })
}

for (const view of ['2d', '3d'] as const) {
  for (const definition of [linesetDefinition, liquidLineDefinition]) {
    test(`${view} ${definition.kind} snaps ports, stores reciprocal links and V makes a riser`, async () => {
      const source = definition.schema.parse({
        ...definition.defaults(),
        parentId: level.id,
        path: [
          [0, 0, 0],
          [2.13, 0, 0],
        ],
      })
      useScene.getState().createNode(source, level.id)
      useScene.temporal.getState().clear()
      useEditor.setState({
        tool: definition.kind,
        continuationByContext: { ...previous.editor.continuationByContext, point: 'once' },
      })
      const renderer = await mount(view)
      try {
        await click(2.16, 0.02)
        expect(useDrawingFamilyPreview.getState().preview?.points).toEqual([[2.13, 0, 0]])
        await key('v')
        await click(2.13, 0, { worldY: 2 })
        await key('Enter')
        const placed = useScene.document.byKind(definition.kind).find((n) => n.id !== source.id)!
        expect(placed).toMatchObject({
          path: [
            [2.13, 0, 0],
            [2.13, 2, 0],
          ],
        })
        expect(placed).toMatchObject({
          links: [expect.objectContaining({ target: source.id, mode: 'linked' })],
        })
        expect(useScene.document.get(source.id)).toMatchObject({
          links: [expect.objectContaining({ target: placed.id, mode: 'linked' })],
        })
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        useScene.temporal.getState().undo()
        expect(useScene.document.byKind(definition.kind)).toHaveLength(1)
        expect(useScene.document.get(source.id)).toMatchObject({ links: [] })
      } finally {
        await renderer.unmount()
      }
    })
  }
}

test('Add liquid line beside follows stored links only and creates the complete run in one undo step', async () => {
  const { LinesetNode } = await import('@pascal-app/core')
  const { addLiquidLineBesideSelected } = await import('../lineset/actions')
  const a = LinesetNode.parse({
    id: 'lineset_a',
    parentId: level.id,
    path: [
      [0, 0, 0],
      [2, 0, 0],
    ],
    links: [{ port: 'end', target: 'lineset_b', targetPort: 'start', mode: 'linked' }],
  })
  const b = LinesetNode.parse({
    id: 'lineset_b',
    parentId: level.id,
    path: [
      [2, 0, 0],
      [2, 2, 0],
    ],
    links: [{ port: 'start', target: a.id, targetPort: 'end', mode: 'linked' }],
  })
  const adjacent = LinesetNode.parse({
    parentId: level.id,
    path: [
      [2, 2, 0],
      [4, 2, 0],
    ],
  })
  for (const node of [a, b, adjacent]) useScene.getState().createNode(node, level.id)
  useScene.temporal.getState().clear()
  addLiquidLineBesideSelected(a)
  const liquid = useScene.document.byKind('liquid-line')
  expect(liquid).toHaveLength(2)
  expect(liquid[0]?.path[1]).toEqual(liquid[1]?.path[0])
  expect(liquid[1]?.path[1]?.[1]).toBe(2)
  expect(liquid[0]?.path[0]?.[2]).toBeGreaterThan(0)
  expect(liquid[0]?.links).toEqual([
    expect.objectContaining({ target: liquid[1]!.id, mode: 'linked' }),
  ])
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.document.byKind('liquid-line')).toHaveLength(0)
  addLiquidLineBesideSelected(a, 'right')
  expect(useScene.document.byKind('liquid-line')[0]?.path[0]?.[2]).toBeLessThan(0)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})

test('every migrated kind exposes a move grip and door Shift-radius edits just one corner', async () => {
  const { withGizmoHandles } = await import('@pascal-app/editor')
  for (const definition of drawings) {
    const node = definition.schema.parse({ ...definition.defaults(), parentId: level.id })
    expect(withGizmoHandles(node, []).some((h) => h.kind === 'point' && h.mover)).toBe(true)
  }
  const node = doorDefinition.schema.parse({ ...doorDefinition.defaults(), cornerRadius: 0.1 })
  const handles =
    typeof doorDefinition.handles === 'function'
      ? doorDefinition.handles(node as never)
      : doorDefinition.handles!
  const radius = handles.find((h) => h.kind === 'extent' && h.shape === 'radius')!
  if (radius.kind !== 'extent') throw new Error('Missing radius handle')
  expect(
    radius.apply(node as never, 0.3, {} as never, { shiftKey: true, altKey: false }),
  ).toMatchObject({ openingRadiusMode: 'individual', openingTopRadii: [0.3, 0.1] })
  expect(
    radius.apply(node as never, 0.3, {} as never, { shiftKey: false, altKey: false }),
  ).toMatchObject({ openingRadiusMode: 'all', cornerRadius: 0.3 })
})

for (const definition of drawings) {
  test(`3d ${definition.kind} marks where its first point goes, under the pointer`, async () => {
    useEditor.setState({ tool: definition.kind })
    const renderer = await mount('3d')
    const marks = () =>
      renderer.scene
        .findAll((node) => node.type === 'Group')
        .map((node) => node.instance.position)
        .filter((at) => at.x === 2 && at.z === 1)
    try {
      expect(marks()).toHaveLength(0)
      await move(2, 1)
      expect(marks()).not.toHaveLength(0)
    } finally {
      await renderer.unmount()
    }
  })
}

for (const view of ['2d', '3d'] as const) {
  for (const definition of drawings) {
    test(`${view} ${definition.kind} previews never materialize compiled stand-ins`, async () => {
      useEditor.setState({ tool: definition.kind })
      const standIn = new CompilerStandIn(new RenderCompiler(new Group()), level.id, level.type)
      sceneRegistry.nodes.set(level.id, standIn)
      const materialize = spyOn(standIn, 'materialize')
      const renderer = await mount(view)
      const baseline = useScene.getState().nodes
      try {
        await click(0, 0)
        for (let i = 1; i <= 12; i++) await move(i / 4, i / 8)
        expect(useScene.getState().nodes).toBe(baseline)
        expect(materialize).not.toHaveBeenCalled()
        await key('Escape')
        expect(useScene.getState().nodes).toBe(baseline)
      } finally {
        await renderer.unmount()
        materialize.mockRestore()
        sceneRegistry.nodes.delete(level.id)
      }
    })
  }
}

for (const definition of [linesetDefinition, liquidLineDefinition]) {
  test(`${definition.kind} endpoint follows stored links transiently, then remates a free end atomically`, async () => {
    const { startPlanHandleDrag } = await import('@pascal-app/editor')
    const { useLiveNodeOverrides } = await import('@pascal-app/core')
    const a = definition.schema.parse({
      ...definition.defaults(),
      id: `${definition.kind}_a`,
      parentId: level.id,
      path: [
        [0, 0, 0],
        [2, 0, 0],
      ],
      links: [{ port: 'end', target: `${definition.kind}_b`, targetPort: 'start', mode: 'linked' }],
    })
    const b = definition.schema.parse({
      ...definition.defaults(),
      id: `${definition.kind}_b`,
      parentId: level.id,
      path: [
        [2, 0, 0],
        [4, 0, 0],
      ],
      links: [{ port: 'start', target: a.id, targetPort: 'end', mode: 'linked' }],
    })
    const c = definition.schema.parse({
      ...definition.defaults(),
      parentId: level.id,
      path: [
        [-2.13, 0, 0],
        [-4, 0, 0],
      ],
    })
    for (const node of [a, b, c]) useScene.getState().createNode(node, level.id)
    useScene.temporal.getState().clear()
    const baseline = useScene.getState().nodes
    const handles =
      typeof definition.handles === 'function'
        ? definition.handles(a as never)
        : definition.handles!
    const modifiers = { altKey: false, shiftKey: false }
    const gesture = (endpoint: string, from: [number, number]) =>
      startPlanHandleDrag({
        descriptor: handles.find((h) => h.kind === 'point' && h.endpoint === endpoint)!,
        nodeId: a.id,
        levelId: level.id,
        planPoint: from,
        modifiers,
      })!
    const cancelled = gesture('end', [2, 0])
    cancelled.preview({ planPoint: [2, 1], modifiers })
    expect(useScene.getState().nodes).toBe(baseline)
    expect(useLiveNodeOverrides.getState().overrides.get(b.id)).toMatchObject({
      path: [
        [2, 0, 1],
        [4, 0, 1],
      ],
    })
    cancelled.cancel()
    expect(useScene.getState().nodes).toBe(baseline)
    const linked = gesture('end', [2, 0])
    linked.preview({ planPoint: [2, 1], modifiers })
    linked.commit()
    expect(useScene.document.get(b.id)).toMatchObject({
      path: [
        [2, 0, 1],
        [4, 0, 1],
      ],
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    const free = gesture('start', [0, 0])
    free.preview({ planPoint: [-2.16, 0.02], modifiers })
    free.commit()
    expect(useScene.document.get(a.id)).toMatchObject({
      links: expect.arrayContaining([
        expect.objectContaining({ port: 'start', target: c.id, mode: 'linked' }),
      ]),
    })
    expect(useScene.document.get(c.id)).toMatchObject({
      links: [expect.objectContaining({ target: a.id, mode: 'linked' })],
    })
  })
}

test('site planting works without a selected level and retains its chosen species settings', async () => {
  useViewer.getState().setSelection({ levelId: null, buildingId: null, selectedIds: [] })
  useEditor.setState({
    tool: 'planting',
    toolDefaults: { planting: { pattern: 'rows', ground: 'soil', edging: 'stone' } },
    continuationByContext: { ...previous.editor.continuationByContext, point: 'once' },
  })
  const renderer = await mount('3d')
  try {
    await click(1, 1)
    await click(3, 1)
    await click(3, 3)
    await key('Enter')
    expect(useScene.document.byKind('planting')[0]).toMatchObject({
      parentId: site.id,
      pattern: 'rows',
      ground: 'soil',
      edging: 'stone',
    })
  } finally {
    await renderer.unmount()
  }
})

test('area drawing reaches 64 points without committing and shows a cap message', async () => {
  useEditor.setState({ tool: 'slab' })
  const renderer = await mount('2d')
  try {
    for (let i = 0; i < 64; i++)
      await click(100 * Math.cos((i / 64) * Math.PI * 2), 100 * Math.sin((i / 64) * Math.PI * 2))
    await click(65, 0)
    expect(useEditor.getState().draftVertexCount).toBe(64)
    expect(usePlacementPreview.getState().reason).toContain('64')
    expect(useScene.document.byKind('slab')).toHaveLength(0)
    await key('Enter')
    expect(useScene.document.byKind('slab')[0]?.polygon).toHaveLength(64)
  } finally {
    await renderer.unmount()
  }
})

for (const definition of [linesetDefinition, liquidLineDefinition]) {
  test(`${definition.kind} keeps one node per leg and links each committed leg in its own undo step`, async () => {
    useEditor.setState({
      tool: definition.kind,
      continuationByContext: { ...previous.editor.continuationByContext, point: 'once' },
    })
    const renderer = await mount('2d')
    try {
      await click(1, 1)
      await click(3, 1)
      expect(useScene.document.byKind(definition.kind)).toHaveLength(1)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      await click(3, 3)
      await key('Enter')
      const nodes = useScene.document.byKind(definition.kind)
      expect(nodes).toHaveLength(2)
      expect(nodes.map((n) => n.path)).toEqual([
        [
          [1, 0, 1],
          [3, 0, 1],
        ],
        [
          [3, 0, 1],
          [3, 0, 3],
        ],
      ])
      expect(nodes[0]?.links).toEqual([
        expect.objectContaining({ target: nodes[1]!.id, mode: 'linked' }),
      ])
      expect(useScene.temporal.getState().pastStates).toHaveLength(2)
      useScene.temporal.getState().undo()
      expect(useScene.document.byKind(definition.kind)).toHaveLength(1)
      expect(useScene.document.byKind(definition.kind)[0]?.links ?? []).toEqual([])
      useScene.temporal.getState().undo()
      expect(useScene.document.byKind(definition.kind)).toHaveLength(0)
    } finally {
      await renderer.unmount()
    }
  })
}

test('ceiling Add hole starts an empty drawing gesture without a document write', async () => {
  const { Window } = await import('happy-dom')
  const { act: domAct } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { CeilingNode } = await import('@pascal-app/core')
  const { ParametricInspector } = await import(
    '../../../editor/src/components/ui/panels/parametric-inspector'
  )
  const dom = new Window({ url: 'http://localhost:3002' })
  const replaced = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    const ceiling = CeilingNode.parse({
      parentId: level.id,
      polygon: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    })
    useScene.getState().createNode(ceiling, level.id)
    useViewer.getState().setSelection({ selectedIds: [ceiling.id] })
    await domAct(async () => root.render(<ParametricInspector />))
    const expand = container.querySelector<HTMLElement>('[aria-label="Expand panel"]')
    if (expand) await domAct(async () => expand.click())
    const before = useScene.getState().nodes
    const button = [...container.querySelectorAll<HTMLElement>('button, [role=button]')].find(
      (button) => button.textContent?.toLowerCase().includes('add hole'),
    )!
    expect(button).toBeTruthy()
    await domAct(async () => button.click())
    expect(useInteractionScope.getState().scope).toMatchObject({
      kind: 'reshaping',
      reshape: 'hole',
      nodeId: ceiling.id,
      holeIndex: -1,
    })
    expect(useScene.getState().nodes).toBe(before)
  } finally {
    await domAct(async () => root.unmount())
    Object.assign(globalThis, saved)
    await dom.happyDOM.close()
  }
})

/** A roof with a gutter that runs a metre past its edge, and the downspout tool in hand. */
async function drainage() {
  registerNode(roofDefinition)
  registerNode(roofSegmentDefinition)
  registerNode(gutterDefinition)
  registerNode(downspoutDefinition)
  const roof = RoofNode.parse({ id: 'roof_drained', parentId: level.id })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_drained',
    parentId: roof.id,
    width: 8,
    depth: 6,
    wallHeight: 3,
  })
  const gutter = GutterNode.parse({
    id: 'gutter_drained',
    parentId: segment.id,
    position: [3, 3, 3.3],
    length: 4,
  })
  useScene
    .getState()
    .createNodes([roof, segment, gutter].map((node) => ({ node, parentId: node.parentId! })))
  useScene.temporal.getState().clear()
  useEditor.setState({ tool: 'downspout' })
  const renderer = await create(<PlacementFamilyTool />)
  const hover = (kind: 'node:move' | 'node:click', x: number) =>
    act(async () => {
      emitter.emit(kind, {
        node: gutter,
        position: [x, 3, 3.35],
        localPosition: [x, 3, 3.35],
        nativeEvent: { nativeEvent: { altKey: true } },
        stopPropagation() {},
      } as never)
    })
  return { renderer, gutter, hover }
}
const outlets = () => (useScene.document.get('gutter_drained') as GutterNode).outlets
const shownOutlets = () =>
  (useLiveNodeOverrides.getState().get('gutter_drained') as Partial<GutterNode> | undefined)
    ?.outlets

for (const [how, leave] of [
  ['the window', () => void window.dispatchEvent(new Event('blur'))],
  ['the canvas', () => void emitter.emit('grid:leave', undefined as never)],
] as const)
  test(`a pointer that leaves ${how} takes the outlet it was showing with it`, async () => {
    const { renderer, hover } = await drainage()
    try {
      await hover('node:move', 4.8)
      expect(shownOutlets()).toMatchObject([{ offset: expect.closeTo(1.8) }])
      await act(async () => leave())
      expect(shownOutlets()).toBeUndefined()
      expect(usePlacementPreview.getState().node).toBeNull()
      // A key pressed meanwhile brings nothing back.
      await key('Alt')
      expect(shownOutlets()).toBeUndefined()
      await hover('node:move', 2)
      await hover('node:click', 2)
      expect(outlets()).toMatchObject([{ offset: expect.closeTo(-1) }])
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  })

test('in plan a downspout goes on the gutter past the roof it hangs from', async () => {
  const { renderer } = await drainage()
  useEditor.setState({ isFloorplanHovered: true })
  try {
    // The roof ends at x 4; its gutter at x 5.
    await move(4.8, 3.35, { altKey: true })
    expect(usePlacementPreview.getState()).toMatchObject({ valid: true })
    await click(4.8, 3.35, { altKey: true })
    expect(outlets()).toMatchObject([{ offset: expect.closeTo(1.8) }])
  } finally {
    await renderer.unmount()
  }
})
