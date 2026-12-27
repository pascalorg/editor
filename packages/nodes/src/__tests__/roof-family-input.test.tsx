import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  emitter,
  evaluateSurface,
  LevelNode,
  nodeRegistry,
  nodeSlotDeclarations,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  roofSurfaceFeatureAt,
  SlabNode,
  sceneRegistry,
  useInteractive,
  useScene,
  WallNode,
  worldPoses,
} from '@pascal-app/core'
import {
  createPlacementFamilyGesture,
  isFreeRotatable,
  PlacementFamilyTool,
  useEditor,
  useKeyboard,
  useOpeningGuides,
  usePlacementPreview,
  withGizmoHandles,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { CompilerStandIn, RenderCompiler } from '@pascal-app/viewer/engine'
import { act, create } from '@react-three/test-renderer'
import { Group } from 'three'
import { boxVentDefinition } from '../box-vent/definition'
import { chimneyDefinition } from '../chimney/definition'
import { cupolaDefinition } from '../cupola/definition'
import { composeNodeDefinition } from '../definition-contributions'
import { elementEditContribution } from '../element/definition.edit'
import { elementRenderDefinition } from '../element/definition.render'
import { eyebrowVentDefinition } from '../eyebrow-vent/definition'
import { gutterDefinition } from '../gutter/definition'
import { ridgeVentDefinition } from '../ridge-vent/definition'
import { roofVentDefinition } from '../roof-vent'
import { shelfDefinition } from '../shelf/definition'
import { skylightDefinition } from '../skylight/definition'
import { solarPanelDefinition } from '../solar-panel/definition'
import { turbineVentDefinition } from '../turbine-vent/definition'
import { windowDefinition } from '../window/definition'

const building = BuildingNode.parse({ id: 'building_inputs' })
const level = LevelNode.parse({ id: 'level_inputs', parentId: building.id })
const wall = WallNode.parse({ id: 'wall_inputs', parentId: level.id, start: [0, 0], end: [8, 0] })
const slab = SlabNode.parse({
  id: 'slab_inputs',
  parentId: level.id,
  elevation: 0.4,
  polygon: [
    [0, 0],
    [8, 0],
    [8, 8],
    [0, 8],
  ],
})
const definitions = [
  boxVentDefinition,
  eyebrowVentDefinition,
  turbineVentDefinition,
  cupolaDefinition,
  ridgeVentDefinition,
  solarPanelDefinition,
  chimneyDefinition,
  gutterDefinition,
  skylightDefinition,
]
let restore: () => void
let savedWindow: PropertyDescriptor | undefined
let savedDocument: PropertyDescriptor | undefined
let savedRaf: typeof requestAnimationFrame
let savedCancelRaf: typeof cancelAnimationFrame
let previousEditor: ReturnType<typeof useEditor.getState>
let previousViewer: ReturnType<typeof useViewer.getState>
let previousScene: ReturnType<typeof useScene.getState>
beforeEach(() => {
  savedRaf = globalThis.requestAnimationFrame
  savedCancelRaf = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  previousEditor = useEditor.getState()
  previousViewer = useViewer.getState()
  previousScene = useScene.getState()
  savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  globalThis.window = Object.assign(new EventTarget(), {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  }) as unknown as Window & typeof globalThis
  globalThis.document = { body: { style: {} }, querySelector: () => null } as unknown as Document
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  registerNode(roofVentDefinition)
  for (const definition of definitions)
    if (definition.kind !== 'roof-vent') registerNode(definition)
  registerNode(windowDefinition)
  registerNode(shelfDefinition)
  registerNode(composeNodeDefinition(elementRenderDefinition, elementEditContribution))
  useScene
    .getState()
    .setScene(Object.fromEntries([building, level, wall, slab].map((n) => [n.id, n])), [
      building.id,
    ])
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useEditor.setState({
    mode: 'build',
    tool: 'shelf',
    movingNode: null,
    continuationByContext: { ...previousEditor.continuationByContext, point: 'repeat' },
  })
})
afterEach(() => {
  globalThis.requestAnimationFrame = savedRaf
  globalThis.cancelAnimationFrame = savedCancelRaf
  restore()
  useEditor.setState(previousEditor)
  useViewer.setState(previousViewer)
  useScene.setState(previousScene)
  for (const [key, value] of [
    ['window', savedWindow],
    ['document', savedDocument],
  ] as const) {
    if (value) Object.defineProperty(globalThis, key, value)
    else Reflect.deleteProperty(globalThis, key)
  }
})
const grid = (position: [number, number, number]) =>
  ({ position, normal: [0, 1, 0], nativeEvent: { altKey: false } }) as never
function Keyboard() {
  useKeyboard()
  return null
}
const key = async (value: string) =>
  act(async () => {
    const event = new Event('keydown')
    Object.defineProperty(event, 'key', { value })
    window.dispatchEvent(event)
  })

function roofScene() {
  const roof = RoofNode.parse({ parentId: level.id })
  const a = RoofSegmentNode.parse({
    parentId: roof.id,
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 3,
  })
  const b = RoofSegmentNode.parse({
    parentId: roof.id,
    position: [12, 0, 0],
    rotation: Math.PI / 2,
    width: 8,
    depth: 6,
    pitch: 45,
    wallHeight: 3,
  })
  useScene.getState().createNodes([roof, a, b].map((node) => ({ node, parentId: node.parentId! })))
  clearSceneHistory()
  return { roof, a, b }
}
function eventAt(host: AnyNode, local: [number, number, number], plan: boolean, alt = false) {
  const pose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(host.id)!
  const position = pose.position.map(
    (value, axis) => value + local.reduce((sum, v, i) => sum + v * pose.axes[i]![axis]!, 0),
  )
  const feature = roofSurfaceFeatureAt(host, local)
  return {
    node: host,
    position,
    normal: feature ? evaluateSurface(host, feature, local[0], local[2]).axes[1] : [0, 1, 0],
    stopPropagation() {},
    surfaceHit: { hostId: host.id },
    nativeEvent: { altKey: alt, target: plan ? new PlanTarget() : undefined },
  } as never
}
class PlanTarget {
  closest(selector: string) {
    return selector === 'svg' ? this : null
  }
}

for (const definition of definitions)
  for (const plan of [false, true]) {
    test(`${definition.presentation.label} ${plan ? 'plan' : '3D'}: place, rehost, Escape, one undo, clean previews`, async () => {
      const oldElement = globalThis.Element
      globalThis.Element = PlanTarget as never
      const { a, b } = roofScene()
      useEditor.setState({
        mode: 'build',
        tool: definition.kind,
        toolDefaults: {},
        gridSnapStep: 0.5,
        snappingModeByContext: { ...useEditor.getState().snappingModeByContext, item: 'grid' },
        continuationByContext: { ...useEditor.getState().continuationByContext, point: 'once' },
      })
      if (definition.kind === 'roof-vent') {
        const picker = nodeRegistry.get(definition.kind)!.toolOptions![0]!
        const recipe = definition.defaults().shapeSource.recipeId
        expect(picker.choices.map((choice) => choice.value)).toEqual([
          'box-vent',
          'eyebrow-vent',
          'ridge-vent',
          'turbine-vent',
        ])
        picker.set(recipe)
        expect(picker.value()).toBe(recipe)
      }
      const renderer = await create(
        <>
          <Keyboard />
          <PlacementFamilyTool />
        </>,
      )
      try {
        let writes = 0
        const stop = useScene.subscribe(() => writes++)
        const input = eventAt(a, [1.12, 4, 1.12], plan)
        await act(async () => emitter.emit(plan ? 'grid:move' : 'node:move', input))
        expect(writes).toBe(0)
        const preview = usePlacementPreview.getState().node!
        expect(preview).toMatchObject({
          parentId: a.id,
          roofSegmentId: a.id,
          surfaceBinding: { target: a.id },
        })
        expect(typeof (preview as { rotation: unknown }).rotation).toBe('number')
        await act(async () => emitter.emit(plan ? 'grid:click' : 'node:click', input))
        stop()
        const placed = useScene.document.byKind(definition.kind)[0]!
        expect(placed).toMatchObject({ parentId: a.id, roofSegmentId: a.id })
        if (definition.kind === 'roof-vent') {
          const { shapeSource } = definition.defaults()
          expect(placed).toMatchObject({ shapeSource })
          expect(nodeRegistry.forNode(placed)?.capabilities.paint?.materialTarget).toBe('roof-vent')
          const slots = {
            'box-vent': ['base', 'top'],
            'eyebrow-vent': ['hood', 'front'],
            'ridge-vent': ['surface'],
            'turbine-vent': ['base', 'head'],
          }
          expect(nodeSlotDeclarations(placed)?.map((slot) => slot.slotId) ?? []).toEqual(
            slots[shapeSource.recipeId],
          )
          expect(useScene.document.get((placed as { typeId: string }).typeId)).toMatchObject({
            type: 'element-type',
            shapeSource,
          })
        }
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        const standIn = new CompilerStandIn(new RenderCompiler(new Group()), placed.id, placed.type)
        sceneRegistry.nodes.set(placed.id, standIn)
        const materialize = spyOn(standIn, 'materialize')
        clearSceneHistory()
        await act(async () => useEditor.getState().setMovingNode(placed))
        const stopMove = useScene.subscribe(() => writes++)
        writes = 0
        const moved = eventAt(b, [1.36, 4, -1.36], plan)
        await act(async () => emitter.emit(plan ? 'grid:move' : 'node:move', moved))
        expect(writes).toBe(0)
        expect(materialize).not.toHaveBeenCalled()
        expect(usePlacementPreview.getState().node).toMatchObject({
          parentId: b.id,
          roofSegmentId: b.id,
        })
        await key('Escape')
        expect(useScene.document.get(placed.id)).toEqual(placed)
        expect(useScene.temporal.getState().pastStates).toHaveLength(0)
        await act(async () => useEditor.getState().setMovingNode(placed))
        await act(async () => emitter.emit(plan ? 'grid:click' : 'node:click', moved))
        stopMove()
        expect(useScene.document.get(placed.id)).toMatchObject({
          parentId: b.id,
          roofSegmentId: b.id,
        })
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        useScene.temporal.getState().undo()
        expect(useScene.document.get(placed.id)).toEqual(placed)
        materialize.mockRestore()
        sceneRegistry.nodes.delete(placed.id)
      } finally {
        await renderer.unmount()
        globalThis.Element = oldElement
      }
    })
  }

test('ridge and eave yaw is constrained; skylight R opens, fixed and legacy skylights never turn', async () => {
  const { a } = roofScene()
  for (const definition of [ridgeVentDefinition, gutterDefinition, skylightDefinition]) {
    const node = definition.schema.parse({
      ...definition.defaults(),
      parentId: a.id,
      roofSegmentId: a.id,
      rotation: 0.7,
    })
    expect(isFreeRotatable(node)).toBe(false)
    expect(withGizmoHandles(node, []).some((h) => h.kind === 'point' && h.mover)).toBe(true)
    expect(withGizmoHandles(node, []).some((h) => h.kind === 'angle')).toBe(false)
  }
  for (const skylightType of ['flat', 'opening'] as const) {
    const node = skylightDefinition.schema.parse({
      parentId: a.id,
      roofSegmentId: a.id,
      skylightType,
      rotation: 0.7,
    })
    useScene.getState().createNode(node, a.id)
    useEditor.setState({ mode: 'select', tool: null })
    useViewer.getState().setSelection({ selectedIds: [node.id] })
    const renderer = await create(<Keyboard />)
    try {
      await key('r')
      expect(useScene.document.get(node.id)).toMatchObject({ rotation: 0.7 })
      expect(useInteractive.getState().skylightAnimations[node.id]?.to).toBe(
        skylightType === 'opening' ? 1 : undefined,
      )
    } finally {
      await renderer.unmount()
    }
  }
})

test('roof family grid uses surface metres, Alt is raw, ridge runs stay on their line, and turned skylights keep yaw', () => {
  const { a } = roofScene()
  for (const definition of definitions) {
    const node = definition.schema.parse({
      ...definition.defaults(),
      rotation: definition.kind === 'skylight' ? 0.73 : 0,
    })
    const controller = createPlacementFamilyGesture({
      node,
      definition: definition.placement!,
      moving: definition.kind === 'skylight',
    })
    const gesture = controller.start()
    const input = {
      host: a,
      feature: 'slope:front',
      point: [1.12, 4, 1.12] as [number, number, number],
      parentId: level.id,
      gridStep: 0.5,
      view: '3d' as const,
    }
    gesture.preview(input)
    const snapped = controller.proposal()!.node as typeof node
    expect('surfaceBinding' in snapped && snapped.surfaceBinding).toBeDefined()
    if (definition === ridgeVentDefinition) {
      expect(snapped.position[2]).toBeCloseTo(0)
      expect(snapped.surfaceBinding!.u / 0.5).toBeCloseTo(
        Math.round(snapped.surfaceBinding!.u / 0.5),
      )
    } else if (definition.kind === 'gutter') {
      expect(snapped.surfaceBinding!.feature).toBe('eave:+Z')
      expect(snapped.position[2]).toBeGreaterThan(a.depth / 2)
    } else {
      expect(snapped.position[0]).toBeCloseTo(1)
      // 1.5 metres down this 30-degree face projects to 1.299 metres in plan.
      expect(snapped.position[2]).toBeCloseTo(1.5 * Math.cos(Math.PI / 6))
    }
    if (definition.kind === 'skylight') expect(snapped.rotation).toBeCloseTo(0.73)
    const from3D = structuredClone(snapped)
    gesture.preview({ ...input, view: '2d' })
    expect(controller.proposal()!.node).toEqual(from3D)
    gesture.preview({ ...input, alt: true })
    const free = controller.proposal()!.node as typeof node
    if (definition.kind !== 'gutter' && definition !== ridgeVentDefinition) {
      expect(free.position[0]).toBeCloseTo(1.12)
      expect(free.position[2]).toBeCloseTo(1.12)
    }
    gesture.cancel()
  }
})

test('ridge placement refuses flat roofs and ordinary roof placements refuse past-eave hits', async () => {
  const { a } = roofScene()
  useScene.getState().updateNode(a.id, { roofType: 'flat' })
  const flat = useScene.document.get(a.id)!
  useEditor.setState({
    mode: 'build',
    tool: 'roof-vent',
    toolDefaults: { 'roof-vent': ridgeVentDefinition.defaults() },
  })
  const renderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    await act(async () => emitter.emit('node:click', eventAt(flat, [0, 3, 0], false)))
    expect(useScene.document.byKind('roof-vent')).toHaveLength(0)
    await act(async () =>
      useEditor.setState({
        tool: 'roof-vent',
        toolDefaults: { 'roof-vent': boxVentDefinition.defaults() },
      }),
    )
    await act(async () => emitter.emit('node:click', eventAt(flat, [20, 3, 0], false)))
    expect(useScene.document.byKind('roof-vent')).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
})

test('surface placements publish face distances, sibling alignment and equal-spacing badges without scene writes', async () => {
  const { a } = roofScene()
  for (const u of [-2, 2]) {
    const node = boxVentDefinition.schema.parse({
      parentId: a.id,
      roofSegmentId: a.id,
      surfaceBinding: { target: a.id, feature: 'slope:front', u, v: 1, offset: 0, pose: 'normal' },
    })
    useScene.getState().createNode(node, a.id)
  }
  useEditor.setState({
    mode: 'build',
    tool: 'roof-vent',
    snappingModeByContext: { ...useEditor.getState().snappingModeByContext, item: 'off' },
  })
  const renderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    await act(async () =>
      emitter.emit('node:move', eventAt(useScene.document.get(a.id)!, [0, 4, 1], false)),
    )
    const guides = useOpeningGuides.getState().guides
    expect(guides.some((g) => g.kind === 'dimension')).toBe(true)
    expect(guides.filter((g) => g.kind === 'badge')).toHaveLength(2)
    expect(guides.filter((g) => g.kind === 'align-line')).toHaveLength(2)
    expect(writes).toBe(0)
    stop()
    await key('Escape')
    expect(useOpeningGuides.getState().guides).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
})

for (const plan of [false, true]) {
  test(`fresh skylight faces down the back slope in ${plan ? 'plan' : '3D'}`, async () => {
    const { a } = roofScene()
    useEditor.setState({ tool: 'skylight' })
    const renderer = await create(
      <>
        <Keyboard />
        <PlacementFamilyTool />
      </>,
    )
    try {
      const event = eventAt(a, [1, 4, -1], plan)
      await act(async () => emitter.emit(plan ? 'grid:click' : 'node:click', event))
      const placed = useScene.document.byKind('skylight')[0]!
      expect(placed.surfaceBinding?.feature).toBe('slope:back')
      expect(placed.surfaceRotation ?? 0).toBeCloseTo(0)
      expect(Math.abs(placed.rotation)).toBeCloseTo(Math.PI)
    } finally {
      await renderer.unmount()
    }
  })
}

for (const kind of ['roof-vent', 'gutter'] as const) {
  test(`${kind} ignores R and T through placement commit`, async () => {
    const { a } = roofScene()
    useEditor.setState({
      tool: kind,
      toolDefaults: { 'roof-vent': ridgeVentDefinition.defaults() },
    })
    const renderer = await create(
      <>
        <Keyboard />
        <PlacementFamilyTool />
      </>,
    )
    try {
      const event = eventAt(a, [1, 4, 1], false)
      await act(async () => emitter.emit('node:move', event))
      const before = structuredClone(usePlacementPreview.getState().node)
      await key('r')
      expect(usePlacementPreview.getState().node).toEqual(before)
      await key('t')
      expect(usePlacementPreview.getState().node).toEqual(before)
      await act(async () => emitter.emit('node:click', event))
      expect(useScene.document.byKind(kind)[0]).toMatchObject({
        rotation: (before as AnyNode & { rotation: number }).rotation,
      })
    } finally {
      await renderer.unmount()
    }
  })
}

test('window refuses a railing through a real commit click', async () => {
  useScene.getState().updateNode(wall.id, { wallType: 'railing' })
  useEditor.setState({ tool: 'window' })
  const renderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    const hit = {
      node: useScene.document.get(wall.id),
      position: [3, 1, 0.1],
      normal: [0, 0, 1],
      nativeEvent: { altKey: false },
      stopPropagation() {},
    } as never
    await act(async () => emitter.emit('node:move', hit))
    expect(usePlacementPreview.getState().valid).toBe(false)
    await act(async () => emitter.emit('node:click', hit))
    expect(useScene.document.byKind('window')).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
})

test('an unbound roof accessory moves onto a slope with zero surface offset', async () => {
  const { a } = roofScene()
  const node = boxVentDefinition.schema.parse({
    ...boxVentDefinition.defaults(),
    parentId: a.id,
    roofSegmentId: a.id,
    position: [0, 3, 0],
  })
  useScene.getState().createNode(node, a.id)
  useEditor.getState().setTool(null)
  useEditor.getState().setMovingNode(node)
  const renderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    await act(async () => emitter.emit('node:click', eventAt(a, [1, 4, 1], false)))
    expect(useScene.document.get(node.id)).toMatchObject({
      surfaceBinding: { target: a.id, offset: 0 },
    })
  } finally {
    await renderer.unmount()
  }
})

test('chimney preview uses the bound roof segment to build its body', async () => {
  const { a } = roofScene()
  const { default: ChimneyPreview } = await import('../chimney/preview')
  const { buildChimneyGeometry } = await import('../chimney/geometry')
  const node = chimneyDefinition.schema.parse({
    ...chimneyDefinition.defaults(),
    roofSegmentId: a.id,
    parentId: a.id,
    position: [1, 3, 1],
  })
  const renderer = await create(<ChimneyPreview node={node} />)
  const expected = buildChimneyGeometry(node, a)
  try {
    const mesh = renderer.scene.findAllByType('Mesh')[0]!.instance as import('three').Mesh
    expect(mesh.geometry.getAttribute('position').array).toEqual(
      expected.body.getAttribute('position').array,
    )
  } finally {
    expected.body.dispose()
    expected.cap?.dispose()
    expected.flues?.dispose()
    expected.cricket?.dispose()
    await renderer.unmount()
  }
})
