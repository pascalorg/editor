import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNode,
  type AnyNodeId,
  BlockNode,
  BoxVentNode,
  BuildingNode,
  ChimneyNode,
  ConstructionDimensionNode,
  CupolaNode,
  clearSceneHistory,
  createI18n,
  createSceneApi,
  DormerNode,
  DownspoutNode,
  downspoutLink,
  EyebrowVentNode,
  emitter,
  GutterNode,
  getScaledDimensions,
  ItemNode,
  LawnNode,
  LevelNode,
  nodeRegistry,
  outletLink,
  PlantingNode,
  RidgeVentNode,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SKYLIGHT_TYPE_PRESETS,
  SkylightNode,
  SlabNode,
  SOLAR_PANEL_PRESETS,
  SolarPanelNode,
  SpawnNode,
  StairNode,
  StairSegmentNode,
  surfaceFeatures,
  TurbineVentNode,
  UnitNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import {
  cancelActiveTool,
  InspectedNodesContext,
  Inspector as ParametricInspector,
  useDrawingView,
  useEditor,
  useFloorplanMode,
  useHandleGroup,
  useInspectorExpanded,
} from '@pascal-app/editor'
import { useGeometryStatus, useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { builtinPlugin } from '../index'
import { inspectorRows, row } from './inspector-rows'
import { computeUniformity } from './uniformity-counts'

const MIGRATED_KINDS = [
  'roof-vent',
  'cupola',
  'spawn',
  'solar-panel',
  'chimney',
  'skylight',
] as const

const EXPECTED_CUSTOM_ROWS: Record<(typeof MIGRATED_KINDS)[number], number> = {
  'roof-vent': 0,
  cupola: 0,
  spawn: 0,
  'solar-panel': 0,
  chimney: 0,
  skylight: 0,
}

let dom: Window
let root: Root
let container: HTMLElement
let restore: () => Promise<void>

beforeEach(() => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const editor = useEditor.getState()
  const inspector = useInspectorExpanded.getState()

  jest.useFakeTimers()
  dom = new Window({ url: 'http://localhost/' })
  Object.assign(dom.HTMLElement.prototype, {
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
  })
  const replaced = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    SVGElement: dom.SVGElement,
    Node: dom.Node,
    NodeFilter: dom.NodeFilter,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    InputEvent: dom.InputEvent,
    MouseEvent: dom.MouseEvent,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
    FocusEvent: dom.FocusEvent,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  }
  const g = globalThis as Record<string, unknown>
  const globals = Object.fromEntries(Object.keys(replaced).map((key) => [key, g[key]]))
  Object.assign(globalThis, replaced)

  nodeRegistry._reset()
  for (const def of builtinPlugin.nodes) {
    registerNode(def as never)
  }

  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)

  restore = async () => {
    await act(async () => root.unmount())
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
    useScene.document.transient.clearAll()
    useLiveNodeOverrides.getState().clearAll()
    useLiveTransforms.getState().clearAll()
    restoreRegistry()
    useScene.setState(scene)
    useViewer.setState(viewer, true)
    useEditor.setState(editor)
    useInspectorExpanded.setState(inspector, true)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})

afterEach(async () => {
  useFloorplanMode.getState().dismissNotice()
  await restore()
})

function seedBaseScene() {
  const building = BuildingNode.parse({ id: 'building_s6b5d', children: [] })
  const level = LevelNode.parse({
    id: 'level_s6b5d',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const slab = SlabNode.parse({
    id: 'slab_s6b5d',
    parentId: level.id,
    elevation: 0.2,
    polygon: [
      [-6, -6],
      [6, -6],
      [6, 6],
      [-6, 6],
    ],
  })
  const roof = RoofNode.parse({
    id: 'roof_s6b5d',
    parentId: level.id,
    children: [],
  })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_s6b5d',
    parentId: roof.id,
    roofType: 'gable',
    width: 6,
    depth: 4,
    wallHeight: 3,
    pitch: 30,
    children: [],
  })

  useScene.setState({
    nodes: {},
    rootNodeIds: [],
    dirtyNodes: new Set(),
    readOnly: false,
    installedPlugins: [],
  })
  useScene.transaction(() => {
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNodes([
        { node: building },
        { node: level, parentId: building.id },
        { node: slab, parentId: level.id },
        { node: roof, parentId: level.id },
        { node: segment, parentId: roof.id },
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: [],
    selectedSubId: null,
  })
  useEditor.setState({ mode: 'select', tool: null } as never)
  useEditor.getState().setMovingNode(null)
  clearSceneHistory()

  return { building, level, slab, roof, segment }
}

function addNode(node: AnyNode, parentId: AnyNodeId) {
  useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
    tx.createNode(node, parentId)
  })
  clearSceneHistory()
}

async function mountInspector(nodeId: AnyNodeId) {
  useViewer.getState().setSelection({ selectedIds: [nodeId] })
  await act(async () => {
    root.render(
      <InspectedNodesContext.Provider value={[nodeId]}>
        <ParametricInspector nodeId={nodeId} />
      </InspectedNodesContext.Provider>,
    )
  })
}

function findSliderButton(labelText: string): HTMLButtonElement | null {
  return container.querySelector(
    `button[aria-label="Edit ${labelText}"]`,
  ) as HTMLButtonElement | null
}

function findDragHandleForSlider(labelText: string): HTMLElement {
  const button = findSliderButton(labelText)
  expect(button, `Expected slider "${labelText}"`).not.toBeNull()
  const row = button!.closest('.group') as HTMLElement | null
  expect(row).not.toBeNull()
  const handle = row!.querySelector('.cursor-ew-resize') as HTMLElement | null
  expect(handle).not.toBeNull()
  return handle!
}

async function editSlider(
  labelText: string,
  typedValue: string,
  button = findSliderButton(labelText),
) {
  expect(button, `Expected slider button for "${labelText}"`).not.toBeNull()
  await act(async () => {
    button!.click()
  })
  const input = container.querySelector(
    `input[aria-label="${labelText}"]`,
  ) as HTMLInputElement | null
  expect(input, `Expected slider input for "${labelText}"`).not.toBeNull()
  await act(async () => {
    input!.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, typedValue)
    input!.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
    input!.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '0', bubbles: true }) as never)
  })
  await act(async () => {
    input!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
}

async function clickButtonByText(text: string) {
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
  expect(btn, `Expected button "${text}"`).toBeDefined()
  await act(async () => {
    btn!.click()
  })
}

async function verifySliderDragOneUndoNoMidWrites(
  nodeId: AnyNodeId,
  labelText: string,
  fieldKey: string,
  deltaPx = 40,
) {
  clearSceneHistory()
  const initialValue = (useScene.getState().nodes[nodeId] as Record<string, unknown>)[fieldKey]
  let storeWrites = 0
  const unsub = useScene.subscribe(() => {
    storeWrites++
  })

  const handle = findDragHandleForSlider(labelText)
  await act(async () => {
    handle.dispatchEvent(
      new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 11, bubbles: true }) as never,
    )
    handle.dispatchEvent(
      new dom.PointerEvent('pointermove', {
        clientX: 100 + deltaPx / 2,
        pointerId: 11,
        bubbles: true,
      }) as never,
    )
    handle.dispatchEvent(
      new dom.PointerEvent('pointermove', {
        clientX: 100 + deltaPx,
        pointerId: 11,
        bubbles: true,
      }) as never,
    )
  })

  expect(storeWrites).toBe(0)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(useLiveNodeOverrides.getState().get(nodeId)).toBeDefined()

  await act(async () => {
    handle.dispatchEvent(
      new dom.PointerEvent('pointerup', {
        clientX: 100 + deltaPx,
        pointerId: 11,
        bubbles: true,
      }) as never,
    )
  })
  unsub()

  const committedValue = (useScene.getState().nodes[nodeId] as Record<string, unknown>)[fieldKey]
  expect(committedValue).not.toEqual(initialValue)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  expect(useLiveNodeOverrides.getState().get(nodeId)).toBeUndefined()

  await act(async () => {
    useScene.temporal.getState().undo()
  })
  expect((useScene.getState().nodes[nodeId] as Record<string, unknown>)[fieldKey]).toEqual(
    initialValue,
  )
}

describe('S6B-5D generated inspectors uniformity gate', () => {
  test('all nine kinds leave customInspector, delete their panel.tsx, and match customRows inventory', async () => {
    const report = await computeUniformity()
    for (const kind of MIGRATED_KINDS) {
      expect(report.customInspector).not.toContain(kind)
      expect(report.customRows[kind] ?? 0).toBe(EXPECTED_CUSTOM_ROWS[kind])
      expect(existsSync(join(import.meta.dir, '..', kind, 'panel.tsx'))).toBe(false)
    }
  })
})

describe('S6B-5D spawn generated inspector', () => {
  test('exposes plain position fields, angle rotation in degrees, and drags in one undo step', async () => {
    const { level, slab } = seedBaseScene()
    const spawn = SpawnNode.parse({
      id: 'spawn_s6b5d',
      parentId: level.id,
      position: [1, 0.2, 2],
      rotation: Math.PI / 2,
      surfaceBinding: { target: slab.id, feature: 'top', u: 1, v: 2, offset: 0, pose: 'vertical' },
    })
    addNode(spawn, level.id)
    await mountInspector(spawn.id)

    expect(findSliderButton('X')).not.toBeNull()
    expect(findSliderButton('Y')).not.toBeNull()
    expect(findSliderButton('Z')).not.toBeNull()
    expect(findSliderButton('Rotation')?.textContent).toBe('90°')

    // Plain position fields: no ±2 m sliding window clamp.
    await editSlider('X', '10')
    expect((useScene.getState().nodes[spawn.id] as SpawnNode).position[0]).toBeCloseTo(10, 5)

    // Angle unit shows degrees and writes radians.
    await editSlider('Rotation', '45')
    expect((useScene.getState().nodes[spawn.id] as SpawnNode).rotation).toBeCloseTo(Math.PI / 4, 6)

    await verifySliderDragOneUndoNoMidWrites(spawn.id, 'X', 'position')
  })
})

describe('S6B-5D box-vent generated inspector', () => {
  test('fixes style enum, labels dome hoodOverhang as Hood overhang, applies 6 dynamic bounds and host position bounds', async () => {
    const { segment } = seedBaseScene()
    const vent = BoxVentNode.parse({
      id: 'bvent_s6b5d',
      parentId: segment.id,
      roofSegmentId: segment.id,
      style: 'cap',
      width: 0.4,
      depth: 0.4,
      height: 0.15,
      position: [0, 3.5, 0],
    })
    addNode(vent, segment.id)
    await mountInspector(vent.id)

    // Style enum is box / cap / dome (no stale standard / low-profile).
    const buttons = [...container.querySelectorAll('button')].map((b) => b.textContent?.trim())
    expect(buttons).toContain('Box')
    expect(buttons).toContain('Cap')
    expect(buttons).toContain('Dome')
    expect(buttons).not.toContain('Standard')
    expect(buttons).not.toContain('Low profile')

    // Cap dynamic bounds: hoodOverhang <= max(0.02, width), capHeight <= height - 0.01, capGap <= height - capHeight - 0.005.
    await editSlider('Hood overhang', '1.0')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).hoodOverhang).toBeCloseTo(0.4, 5)
    await editSlider('Cap height', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).capHeight).toBeCloseTo(0.14, 5)
    await editSlider('Cap gap', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).capGap).toBeCloseTo(0.005, 5)

    // Dome shows "Hood overhang" (not "Base flange") clamped to 0.2 m.
    await clickButtonByText('Dome')
    expect(findSliderButton('Hood overhang')).not.toBeNull()
    expect(findSliderButton('Base flange')).toBeNull()
    expect(findSliderButton('Dome curvature')).not.toBeNull()
    await editSlider('Hood overhang', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).hoodOverhang).toBeCloseTo(0.2, 5)

    // Box shows baseInset, baseHeight, cornerBevel with dynamic bounds and hides Hood overhang.
    await clickButtonByText('Box')
    expect(findSliderButton('Hood overhang')).toBeNull()
    await editSlider('Base inset', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).baseInset).toBeCloseTo(0.195, 5)
    await editSlider('Base height', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).baseHeight).toBeCloseTo(0.145, 5)
    await editSlider('Corner bevel', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).cornerBevel).toBeCloseTo(0.004, 5)

    // Host-bounded position X clamps to segment.width / 2 (= 3 m).
    await editSlider('X', '9')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).position[0]).toBeCloseTo(3, 5)

    await verifySliderDragOneUndoNoMidWrites(vent.id, 'Width', 'width')
  })
})

describe('S6B-5D eyebrow-vent generated inspector', () => {
  test('shows backRatio only for slant-box, clamps position to host, and drags in one undo step', async () => {
    const { segment } = seedBaseScene()
    const vent = EyebrowVentNode.parse({
      id: 'eyebrow-vent_s6b5d',
      parentId: segment.id,
      roofSegmentId: segment.id,
      style: 'scoop',
      position: [0, 3.5, 0],
    })
    addNode(vent, segment.id)
    await mountInspector(vent.id)

    expect(findSliderButton('Louver count')).not.toBeNull()
    expect(findSliderButton('Back ratio')).toBeNull()

    await clickButtonByText('Slant box')
    expect(findSliderButton('Back ratio')).not.toBeNull()

    await editSlider('Z', '9')
    expect((useScene.getState().nodes[vent.id] as EyebrowVentNode).position[2]).toBeCloseTo(2, 5)

    await verifySliderDragOneUndoNoMidWrites(vent.id, 'Width', 'width')
  })
})

describe('S6B-5D turbine-vent generated inspector', () => {
  test('exposes spinSpeed where 0 stops it with no Play/Pause button, dynamic neckHeight bound, and one undo step drag', async () => {
    const { segment } = seedBaseScene()
    const vent = TurbineVentNode.parse({
      id: 'tvent_s6b5d',
      parentId: segment.id,
      roofSegmentId: segment.id,
      height: 0.4,
      spinSpeed: 1.5,
      position: [0, 3.5, 0],
    })
    addNode(vent, segment.id)
    await mountInspector(vent.id)

    const buttonLabels = [...container.querySelectorAll('button')].map((b) => b.textContent?.trim())
    expect(buttonLabels).not.toContain('Play')
    expect(buttonLabels).not.toContain('Pause')
    expect(findSliderButton('Spin speed')).not.toBeNull()

    // Spin speed 0 stops the turbine.
    await editSlider('Spin speed', '0')
    expect((useScene.getState().nodes[vent.id] as TurbineVentNode).spinSpeed).toBe(0)

    // Dynamic neckHeight bound <= height * 0.5 (= 0.2 m).
    await editSlider('Neck height', '0.3')
    expect((useScene.getState().nodes[vent.id] as TurbineVentNode).neckHeight).toBeCloseTo(0.2, 5)

    await verifySliderDragOneUndoNoMidWrites(vent.id, 'Spin speed', 'spinSpeed')
  })
})

describe('S6B-5D cupola generated inspector', () => {
  test('renders roofStyle and finial toggle, host-bounded position, and drags in one undo step', async () => {
    const { segment } = seedBaseScene()
    const cupola = CupolaNode.parse({
      id: 'cupola_s6b5d',
      parentId: segment.id,
      roofSegmentId: segment.id,
      roofStyle: 'dome',
      finial: true,
      position: [0, 4, 0],
    })
    addNode(cupola, segment.id)
    await mountInspector(cupola.id)

    expect(findSliderButton('Width')).not.toBeNull()
    expect(findSliderButton('Height')).not.toBeNull()
    expect(findSliderButton('Rotation')).not.toBeNull()

    await clickButtonByText('Pyramid')
    expect((useScene.getState().nodes[cupola.id] as CupolaNode).roofStyle).toBe('pyramid')

    await verifySliderDragOneUndoNoMidWrites(cupola.id, 'Height', 'height')
  })
})

describe('S6B-5D ridge-vent generated inspector', () => {
  test('omits X/Y/Z and rotation rows (slides only along ridge) and drags dimensions in one undo step', async () => {
    const { segment } = seedBaseScene()
    const vent = RidgeVentNode.parse({
      id: 'rvent_s6b5d',
      parentId: segment.id,
      roofSegmentId: segment.id,
      length: 2,
    })
    addNode(vent, segment.id)
    await mountInspector(vent.id)

    expect(findSliderButton('Length')).not.toBeNull()
    expect(findSliderButton('Width')).not.toBeNull()
    expect(findSliderButton('Height')).not.toBeNull()
    expect(findSliderButton('X')).toBeNull()
    expect(findSliderButton('Y')).toBeNull()
    expect(findSliderButton('Z')).toBeNull()
    expect(findSliderButton('Rotation')).toBeNull()

    await verifySliderDragOneUndoNoMidWrites(vent.id, 'Length', 'length')
  })
})

describe('S6B-5D solar-panel generated inspector', () => {
  test('applies generated preset field, clears preset on dimension edits via derive, and wires Auto-fit and Portrait / landscape actions', async () => {
    const { segment } = seedBaseScene()
    const panel = SolarPanelNode.parse({
      id: 'solarpanel_s6b5d',
      parentId: segment.id,
      roofSegmentId: segment.id,
      panelTypePreset: 'residential',
      rows: 1,
      columns: 1,
      panelWidth: SOLAR_PANEL_PRESETS.residential.panelWidth,
      panelHeight: SOLAR_PANEL_PRESETS.residential.panelHeight,
      frameThickness: SOLAR_PANEL_PRESETS.residential.frameThickness,
      frameDepth: SOLAR_PANEL_PRESETS.residential.frameDepth,
      position: [0, 3.5, 1],
    })
    addNode(panel, segment.id)
    await mountInspector(panel.id)

    // Preset card click writes preset + dimensions in one undo step.
    clearSceneHistory()
    const compactBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Compact'),
    )
    expect(compactBtn).toBeDefined()
    await act(async () => {
      compactBtn!.click()
    })
    const afterCompact = useScene.getState().nodes[panel.id] as SolarPanelNode
    expect(afterCompact.panelTypePreset).toBe('compact')
    expect(afterCompact.panelWidth).toBeCloseTo(SOLAR_PANEL_PRESETS.compact.panelWidth, 5)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Editing a preset-owned dimension clears panelTypePreset via derive.
    await editSlider('Panel width', '1.25')
    const afterCustom = useScene.getState().nodes[panel.id] as SolarPanelNode
    expect(afterCustom.panelWidth).toBeCloseTo(1.25, 5)
    expect(afterCustom.panelTypePreset).toBeUndefined()
    expect(container.querySelector('[data-preset-status="custom"]')?.textContent?.trim()).toBe(
      'Custom',
    )

    // Portrait / landscape action swaps panelWidth and panelHeight.
    const beforeFlip = useScene.getState().nodes[panel.id] as SolarPanelNode
    await clickButtonByText('Portrait / landscape')
    const afterFlip = useScene.getState().nodes[panel.id] as SolarPanelNode
    expect(afterFlip.panelWidth).toBeCloseTo(beforeFlip.panelHeight, 5)
    expect(afterFlip.panelHeight).toBeCloseTo(beforeFlip.panelWidth, 5)

    // Auto-fit to roof computes rows & columns for the host segment.
    await clickButtonByText('Auto-fit to roof')
    const afterFit = useScene.getState().nodes[panel.id] as SolarPanelNode
    expect(afterFit.columns).toBeGreaterThanOrEqual(1)
    expect(afterFit.rows).toBeGreaterThanOrEqual(1)

    // Tilt angle appears only when mountingType is tilted.
    expect(findSliderButton('Tilt angle')).toBeNull()
    await clickButtonByText('Tilted')
    expect(findSliderButton('Tilt angle')).not.toBeNull()

    await verifySliderDragOneUndoNoMidWrites(panel.id, 'Panel width', 'panelWidth')
  })
})

describe('S6B-5D chimney generated inspector', () => {
  test('omits world position/rotation sliders, applies style preset custom row, derives cap flag, enforces dynamic bounds, and drags in one undo step', async () => {
    const { segment } = seedBaseScene()
    const chimney = ChimneyNode.parse({
      id: 'chimney_s6b5d',
      parentId: segment.id,
      roofSegmentId: segment.id,
      width: 0.6,
      depth: 0.6,
      heightAboveRidge: 1.0,
      panelStyle: 'rectangular',
    })
    addNode(chimney, segment.id)
    await mountInspector(chimney.id)

    // World position and rotation sliders are gone (Q5).
    expect(findSliderButton('X')).toBeNull()
    expect(findSliderButton('Y')).toBeNull()
    expect(findSliderButton('Z')).toBeNull()
    expect(findSliderButton('Rotation')).toBeNull()

    // Dynamic bounds on cornerBevel, flueDiameter, panelMargin.
    await editSlider('Corner bevel', '0.5')
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).cornerBevel).toBeCloseTo(0.295, 5)
    await editSlider('Flue diameter', '1.0')
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).flueDiameter).toBeCloseTo(0.6, 5)

    // Preset custom row applies the Modern preset in one undo step.
    clearSceneHistory()
    await clickButtonByText('Modern')
    const afterModern = useScene.getState().nodes[chimney.id] as ChimneyNode
    expect(afterModern.panelStyle).toBe('rectangular')
    expect(afterModern.bandStyle).toBe('none')
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Selecting Cap shape = None derives cap: false and hides Cap overhang.
    const capSection = container.querySelector('[data-panel-section="Cap"]')
    const noneCapBtn = [...(capSection?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent?.trim() === 'None',
    )
    expect(noneCapBtn).toBeDefined()
    await act(async () => {
      noneCapBtn!.click()
    })
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).cap).toBe(false)
    expect(findSliderButton('Cap overhang')).toBeNull()

    await verifySliderDragOneUndoNoMidWrites(chimney.id, 'Height above ridge', 'heightAboveRidge')
  })
})

describe('S6B-5D skylight generated inspector', () => {
  test('omits world position/rotation sliders, applies 19-field type gallery preset, uses rad->deg for openingAngle, and drags in one undo step', async () => {
    const { segment } = seedBaseScene()
    const skylight = SkylightNode.parse({
      id: 'skylight_s6b5d',
      parentId: segment.id,
      roofSegmentId: segment.id,
      skylightType: 'flat',
    })
    addNode(skylight, segment.id)
    await mountInspector(skylight.id)

    // World position and rotation sliders are gone (Q5 / Q3).
    expect(findSliderButton('X')).toBeNull()
    expect(findSliderButton('Y')).toBeNull()
    expect(findSliderButton('Z')).toBeNull()
    expect(findSliderButton('Rotation')).toBeNull()
    expect(findSliderButton('Opening angle')).toBeNull()

    // Type gallery writes full preset in one undo step and shows Opening controls.
    clearSceneHistory()
    await clickButtonByText('Opening skylight')
    const afterOpening = useScene.getState().nodes[skylight.id] as SkylightNode
    expect(afterOpening.skylightType).toBe('opening')
    expect(afterOpening.width).toBeCloseTo(SKYLIGHT_TYPE_PRESETS.opening.width, 5)
    expect(afterOpening.openingAngle).toBeCloseTo(SKYLIGHT_TYPE_PRESETS.opening.openingAngle, 5)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // openingAngle displays degrees, stores radians, clamps at 80°.
    expect(findSliderButton('Opening angle')).not.toBeNull()
    await editSlider('Opening angle', '45')
    expect((useScene.getState().nodes[skylight.id] as SkylightNode).openingAngle).toBeCloseTo(
      Math.PI / 4,
      5,
    )
    expect(findSliderButton('Opening angle')?.textContent).toBe('45°')
    await editSlider('Opening angle', '90')
    expect((useScene.getState().nodes[skylight.id] as SkylightNode).openingAngle).toBeCloseTo(
      (80 * Math.PI) / 180,
      5,
    )

    // Sliding type reveals Track width and hides Opening angle.
    await clickButtonByText('Sliding skylight')
    expect(findSliderButton('Opening angle')).toBeNull()
    expect(findSliderButton('Track width')).not.toBeNull()

    await verifySliderDragOneUndoNoMidWrites(skylight.id, 'Width', 'width')
  })
})

describe('roof segment generated inspector', () => {
  const live = () => useScene.getState().nodes.rseg_s6b5d as RoofSegmentNode
  const steps = () => useScene.temporal.getState().pastStates.length
  const undo = () => act(async () => useScene.temporal.getState().undo())
  const text = () => container.textContent ?? ''
  const field = <T extends HTMLElement>(label: string, tag: 'select' | 'input') => {
    const found = [...container.querySelectorAll(tag)].find(
      (element) => element.getAttribute('aria-label') === label,
    )
    expect(found, `Expected ${tag} "${label}"`).toBeDefined()
    return found as unknown as T
  }
  const choose = (label: string, value: string) =>
    act(async () => {
      const select = field<HTMLSelectElement>(label, 'select')
      select.value = value
      select.dispatchEvent(new dom.Event('change', { bubbles: true }) as never)
    })
  const setInput = (input: HTMLInputElement, value: string) => {
    input.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set?.call(
      input,
      value,
    )
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
    input.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '0', bubbles: true }) as never)
  }
  const type = (label: string, value: string) =>
    act(async () => {
      const input = field<HTMLInputElement>(label, 'input')
      setInput(input, value)
      input.dispatchEvent(new dom.FocusEvent('focusout', { bubbles: true }) as never)
    })
  const openSection = (title: string) =>
    act(async () => {
      const header = [...container.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === title,
      )
      expect(header, `Expected section "${title}"`).toBeDefined()
      header!.click()
    })
  const pickPreset = (id: string) =>
    act(async () => {
      const card = container.querySelector(`[data-preset-id="${id}"]`) as HTMLButtonElement | null
      expect(card, `Expected preset "${id}"`).not.toBeNull()
      card!.click()
    })
  const setup = async (patch: Partial<RoofSegmentNode> = {}) => {
    const seeded = seedBaseScene()
    if (Object.keys(patch).length)
      useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
        tx.updateNode(seeded.segment.id, patch as Partial<AnyNode>)
      })
    clearSceneHistory()
    await mountInspector(seeded.segment.id)
    return seeded
  }

  test('sizes preview on drag and commit once; the pitch presets write the pitch', async () => {
    await setup()
    await verifySliderDragOneUndoNoMidWrites('rseg_s6b5d' as AnyNodeId, 'Width', 'width')
    await pickPreset('26.57')
    expect(live().pitch).toBeCloseTo(26.57, 5)
    expect(container.querySelector('[data-preset-id="26.57"]')?.getAttribute('aria-checked')).toBe(
      'true',
    )
    await editSlider('Angle', '30')
    expect(live().pitch).toBe(30)
  })

  test('the eave overhang is edited as it reads in plan', async () => {
    await setup()
    await editSlider('Eave overhang', '0.5')
    expect(live().overhang).toBeCloseTo(0.5 / Math.cos(Math.PI / 6), 5)
    expect(findSliderButton('Eave overhang')?.textContent).toStartWith('0.50')
  })

  test('a conical form is round, loses its trim and its own vents, in one step', async () => {
    const { segment } = await setup({
      trim: { ...RoofSegmentNode.parse({}).trim!, left: 1 } as RoofSegmentNode['trim'],
    })
    expect(text()).toContain('Trimmed')
    await press(toggleNamed('Auto ridge vent'))
    const vents = () =>
      useScene.document
        .byKind('roof-vent')
        .filter((node) => node.shapeSource.recipeId === 'ridge-vent')
    expect(vents()).toHaveLength(1)
    expect(steps()).toBe(1)

    clearSceneHistory()
    await pickPreset('conical')
    expect(live()).toMatchObject({
      roofType: 'conical',
      width: 6,
      depth: 6,
      conicalFullCircle: true,
      trim: { left: 0 },
    })
    expect(vents()).toHaveLength(0)
    expect(steps()).toBe(1)
    expect(findSliderButton('Diameter')).not.toBeNull()
    expect(findSliderButton('Depth')).toBeNull()
    await undo()
    expect(live()).toMatchObject({ roofType: 'gable', depth: 4, trim: { left: 1 } })
    expect(vents().map((vent) => vent.parentId)).toEqual([segment.id])
  })

  test('Auto ridge vent brings its vent and takes it away, a step each', async () => {
    await setup()
    const toggle = () => press(toggleNamed('Auto ridge vent'))
    await toggle()
    expect(
      useScene.document
        .byKind('roof-vent')
        .filter((node) => node.shapeSource.recipeId === 'ridge-vent'),
    ).toHaveLength(1)
    await toggle()
    expect(
      useScene.document
        .byKind('roof-vent')
        .filter((node) => node.shapeSource.recipeId === 'ridge-vent'),
    ).toHaveLength(0)
    expect(steps()).toBe(2)
  })

  test("a lean-to's plane keeps the form its lean-to chose", async () => {
    await setup({ metadata: { managedByLeanTo: 'lean_a', leanToRole: 'roof-segment' } })
    await pickPreset('hip')
    expect(live().roofType).toBe('gable')
    expect(steps()).toBe(0)
  })

  test('trimming opens from its row, says so there, and Done goes back to the roof', async () => {
    const { roof, segment } = await setup({
      trim: { ...RoofSegmentNode.parse({}).trim!, left: 1 } as RoofSegmentNode['trim'],
    })
    const row = () => container.querySelector(`[data-list-item="${segment.id}/trim"]`)!
    await act(async () => (row().querySelector('[data-list-select]') as HTMLElement).click())
    expect(useHandleGroup.getState().active).toEqual({ nodeId: segment.id, group: 'trim' })
    expect(row().textContent).toContain('Footprint (Editing)')

    // Reset is at hand while the arrows are, and leaves them up.
    await act(async () => (row().querySelector('[data-list-remove]') as HTMLElement).click())
    expect(live().trim?.left ?? 0).toBe(0)
    expect(row().querySelector('[data-list-remove]')).toBeNull()
    expect(steps()).toBe(1)
    expect(useHandleGroup.getState().active).toEqual({ nodeId: segment.id, group: 'trim' })

    await clickButtonByText('Done')
    expect(useHandleGroup.getState().active).toBeNull()
    expect(useViewer.getState().selection.selectedIds).toEqual([roof.id])
  })

  test('trimming closes on Escape before the segment is let go, and with the form that takes none', async () => {
    const { segment } = await setup()
    const open = () =>
      act(async () =>
        (
          container.querySelector(
            `[data-list-item="${segment.id}/trim"] [data-list-select]`,
          ) as HTMLElement
        ).click(),
      )
    await open()
    await act(async () => void cancelActiveTool())
    expect(useHandleGroup.getState().active).toBeNull()
    expect(useViewer.getState().selection.selectedIds).toEqual([segment.id])

    await open()
    expect(useHandleGroup.getState().active).not.toBeNull()
    await pickPreset('conical')
    expect(useHandleGroup.getState().active).toBeNull()
  })

  test('undo is not spent on closing the trim arrows', async () => {
    const { segment } = await setup()
    await act(async () =>
      (
        container.querySelector(
          `[data-list-item="${segment.id}/trim"] [data-list-select]`,
        ) as HTMLElement
      ).click(),
    )
    await act(async () => void emitter.emit('tool:cancel', { history: true }))
    expect(useHandleGroup.getState().active).toEqual({ nodeId: segment.id, group: 'trim' })
  })

  test('deleting a plane goes back to its roof', async () => {
    const { roof } = await setup()
    addNode(RoofSegmentNode.parse({ id: 'rseg_other', parentId: roof.id }), roof.id as AnyNodeId)
    const [remove] = [...container.querySelectorAll('button')].filter((button) =>
      button.textContent?.trim().startsWith('Delete'),
    )
    await act(async () => remove!.click())
    expect(useScene.getState().nodes['rseg_s6b5d' as AnyNodeId]).toBeUndefined()
    expect(useViewer.getState().selection.selectedIds).toEqual([roof.id])
  })

  test('layers: a plain deck states them, Edit layers stores them, and each is edited in one step', async () => {
    const { roof } = await setup()
    const other = RoofSegmentNode.parse({ id: 'rseg_other', parentId: roof.id })
    addNode(other, roof.id as AnyNodeId)
    expect(text()).toContain('Architectural shingle')
    expect(live().buildUp).toBeUndefined()

    await clickButtonByText('Edit layers')
    const preset = live().buildUp!
    expect(preset.presetId).toBeDefined()

    // A name is no change of material.
    await type('Roofing name', 'GAF Timberline HDZ')
    expect(live().buildUp).toMatchObject({
      presetId: preset.presetId!,
      roofing: { kind: preset.roofing.kind, name: 'GAF Timberline HDZ' },
    })
    await choose('Framing', 'rafters')
    expect(live().buildUp).toMatchObject({
      structure: { ...preset.structure, system: 'rafters' },
      roofing: { name: 'GAF Timberline HDZ' },
    })
    expect(live().buildUp!.presetId).toBeUndefined()
    const covering = live().shingleThickness
    await choose('Roofing', 'concrete-tile')
    expect(live().buildUp!.roofing.name).toBeUndefined()
    expect(live().shingleThickness).not.toBe(covering)
    expect(steps()).toBe(4)

    await clickButtonByText('Apply to all planes of this roof')
    expect((useScene.getState().nodes.rseg_other as RoofSegmentNode).buildUp).toEqual(
      live().buildUp,
    )
    expect(steps()).toBe(5)
  })

  test('glazing: the grid, a colour and one panel', async () => {
    await setup()
    await clickButtonByText('Glazed')
    expect(live().roofSystem).toBe('glazed')
    expect(text()).not.toContain('Edit layers')

    const across = () => live().glazing!.across
    await act(async () => {
      const [layout] = [...container.querySelectorAll('select')].filter(
        (element) => element.getAttribute('aria-label') === 'Layout',
      ) as unknown as HTMLSelectElement[]
      layout!.value = 'count'
      layout!.dispatchEvent(new dom.Event('change', { bubbles: true }) as never)
    })
    await editSlider('Panels', '5')
    expect(across()).toMatchObject({ layout: 'count', count: 5 })
    await editSlider('Frame width', '80')
    expect(live().glazing!.frameWidth).toBeCloseTo(0.08, 6)
    await editSlider('Opacity', '40')
    expect(live().glazing!.glassOpacity).toBeCloseTo(0.4, 6)

    // The picker previews as it moves and is one step when it closes.
    clearSceneHistory()
    const swatch = field<HTMLInputElement>('Glass tint', 'input')
    await act(async () => setInput(swatch, '#112233'))
    await act(async () => setInput(swatch, '#223344'))
    expect(steps()).toBe(0)
    expect(useLiveNodeOverrides.getState().get('rseg_s6b5d' as AnyNodeId)).toMatchObject({
      glazing: { glassColor: '#223344' },
    })
    await act(async () => {
      swatch.dispatchEvent(new dom.FocusEvent('focusout', { bubbles: true }) as never)
    })
    expect(live().glazing!.glassColor).toBe('#223344')
    expect(steps()).toBe(1)

    // Closing the picker is the edit, with the swatch still focused; leaving it adds nothing.
    await act(async () => setInput(swatch, '#334455'))
    await act(async () => {
      swatch.dispatchEvent(new dom.Event('change', { bubbles: true }) as never)
    })
    expect(live().glazing!.glassColor).toBe('#334455')
    await act(async () => {
      swatch.dispatchEvent(new dom.FocusEvent('focusout', { bubbles: true }) as never)
    })
    expect(steps()).toBe(2)
    // Escape takes the preview back.
    const shown = () => useLiveNodeOverrides.getState().get('rseg_s6b5d' as AnyNodeId)
    await act(async () => setInput(swatch, '#445566'))
    expect(shown()).toBeDefined()
    await act(async () => {
      swatch.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never,
      )
    })
    expect(shown()).toBeUndefined()
    expect(swatch.value).toBe('#334455')
    await act(async () => {
      swatch.dispatchEvent(new dom.FocusEvent('focusout', { bubbles: true }) as never)
    })
    expect(live().glazing!.glassColor).toBe('#334455')
    expect(steps()).toBe(2)

    // Turning the rows to another panel saves nothing; its infill does.
    clearSceneHistory()
    await openSection('Individual panels')
    await choose('Roof face', 'back')
    await editSlider('Column', '3')
    expect(steps()).toBe(0)
    const infill = [...container.querySelectorAll('[role="group"]')].find(
      (group) => group.getAttribute('aria-label') === 'Panel infill',
    )!
    const pick = (label: string) =>
      act(async () => {
        const option = [...infill.querySelectorAll('button')].find(
          (button) => button.textContent?.trim() === label,
        )
        option!.click()
      })
    await pick('Solid')
    expect(live().glazing!.panels).toEqual([{ face: 'back', column: 2, row: 0, type: 'solid' }])
    expect(steps()).toBe(1)
    // The rows stay on that panel after the edit.
    expect(findSliderButton('Column')?.textContent).toBe('3')
    await editSlider('Column', '1')
    await pick('Empty')
    expect(live().glazing!.panels).toEqual([
      { face: 'back', column: 2, row: 0, type: 'solid' },
      { face: 'back', column: 0, row: 0, type: 'empty' },
    ])
    await pick('Default')
    expect(live().glazing!.panels).toEqual([{ face: 'back', column: 2, row: 0, type: 'solid' }])

    // A pick the inspector goes away under is dropped, preview and all.
    const color = live().glazing!.glassColor
    await act(async () => setInput(field<HTMLInputElement>('Glass tint', 'input'), '#556677'))
    expect(shown()).toBeDefined()
    await act(async () => root.render(null))
    expect(shown()).toBeUndefined()
    expect(live().glazing!.glassColor).toBe(color)
  })

  test('a form glazing does not fit says which ones it does', async () => {
    await setup({ roofType: 'hip' })
    expect(text()).toContain('Glazing is available for gable, straight shed, and barrel roofs.')
    expect(
      [...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Glazed'),
    ).toBe(false)
  })

  test('says when the shape could not be rebuilt', async () => {
    const { segment } = await setup()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    await act(async () =>
      useGeometryStatus.setState({
        failures: new Map([[segment.id as AnyNodeId, 'invalid-geometry' as never]]),
      }),
    )
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Retry roof geometry')
    await act(async () => useGeometryStatus.setState({ failures: new Map() }))
  })
})

describe('what a row shows besides its own node', () => {
  const overrides = (id: string) =>
    useLiveNodeOverrides.getState().get(id as AnyNodeId) as Record<string, unknown> | undefined
  const scrub = async (label: string, from: number, to: number) => {
    const send = (type: string, clientX: number) =>
      act(async () => {
        findDragHandleForSlider(label).dispatchEvent(
          new dom.PointerEvent(type, { bubbles: true, clientX, pointerId: 1 }) as never,
        )
      })
    await send('pointerdown', from)
    await send('pointermove', to)
    return () => send('pointercancel', to)
  }

  test('hardware that is off has no spacing row, on a gutter and on a downspout', async () => {
    const { segment } = seedBaseScene()
    const gutter = GutterNode.parse({ id: 'gutter_rows', parentId: segment.id })
    const downspout = DownspoutNode.parse({ id: 'downspout_rows', parentId: segment.id })
    addNode(gutter, segment.id as AnyNodeId)
    addNode(downspout, segment.id as AnyNodeId)
    for (const [node, label, off] of [
      [gutter, 'Hanger spacing', { hangerStyle: 'none' }],
      [downspout, 'Strap spacing', { strapStyle: 'none' }],
    ] as const) {
      await mountInspector(node.id as AnyNodeId)
      expect(findSliderButton(label)).not.toBeNull()
      await act(async () => useScene.getState().updateNode(node.id as AnyNodeId, off as never))
      expect(findSliderButton(label)).toBeNull()
    }
    // A downspout's two lengths have names of their own.
    expect(container.textContent).toContain('Length mode')
    expect(container.textContent).toContain('To ground')
    expect(container.textContent).toContain('Custom')
  })

  test('Offset slides the outlet on the gutter as it is dragged, and gives it back when dropped', async () => {
    const { segment } = seedBaseScene()
    const gutter = GutterNode.parse({
      id: 'gutter_rows',
      parentId: segment.id,
      length: 4,
      outlets: [{ id: 'outlet_rows', offset: 0.5 }],
      links: [outletLink('downspout_rows', 'outlet_rows')],
    })
    const downspout = DownspoutNode.parse({
      id: 'downspout_rows',
      parentId: segment.id,
      links: [downspoutLink('gutter_rows', 'outlet_rows')],
    })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.applyNodeChanges({
        create: [gutter, downspout].map((node) => ({ node, parentId: segment.id as AnyNodeId })),
      })
    })
    clearSceneHistory()
    await mountInspector(downspout.id as AnyNodeId)
    const drop = await scrub('Offset', 0, 40)
    expect(overrides(gutter.id)).toMatchObject({ outlets: [{ offset: expect.closeTo(1) }] })
    expect((useScene.document.get(gutter.id) as GutterNode).outlets[0]!.offset).toBe(0.5)
    await drop()
    expect(overrides(gutter.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('a stair is climbed anew from the floor under it while the floor’s row is dragged', async () => {
    const { level, slab, building } = seedBaseScene()
    const upper = LevelNode.parse({ id: 'level_risen', parentId: building.id, level: 1 })
    const stair = StairNode.parse({
      id: 'stair_risen',
      parentId: level.id,
      fromLevelId: level.id,
      toLevelId: upper.id,
      uniformRisers: true,
      position: [2, 0, 1],
      children: ['sseg_risen'],
    })
    const flight = StairSegmentNode.parse({ id: 'sseg_risen', parentId: stair.id, height: 2.8 })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.applyNodeChanges({
        create: [upper, stair, flight].map((node) => ({
          node,
          parentId: node.parentId as AnyNodeId,
        })),
      })
    })
    clearSceneHistory()
    await mountInspector(slab.id as AnyNodeId)
    const before = useScene.getState().nodes
    const drop = await scrub('Surface', 0, 40)
    const elevation = overrides(slab.id)!.elevation as number
    expect(elevation).toBeGreaterThan(0.2)
    // As the arrow on the slab shows it: the row and the arrow are one preview.
    const handles = nodeRegistry.get('slab')!.handles as (node: SlabNode) => {
      kind: string
      axis?: string
      shape?: string
      apply: (n: SlabNode, value: number) => Record<string, unknown>
    }[]
    const arrow = handles(slab).find(
      (handle) => handle.kind === 'extent' && handle.axis === 'y' && handle.shape !== 'tracker',
    )!
    const row = overrides(flight.id)
    expect(row?.height).toBeCloseTo(3)
    await drop()
    useLiveNodeOverrides.getState().set(slab.id, arrow.apply(slab, elevation - 0.15))
    expect(overrides(flight.id)).toEqual(row)
    useLiveNodeOverrides.getState().clear(slab.id)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    expect(useScene.getState().nodes).toBe(before)
  })

  test('several roofs selected read their turn in degrees', async () => {
    const { roof } = seedBaseScene()
    const { MultiParametricInspector } = await import(
      '../../../editor/src/components/ui/panels/multi-parametric-inspector'
    )
    const second = RoofNode.parse({ id: 'roof_second', parentId: roof.parentId })
    addNode(second, roof.parentId as AnyNodeId)
    for (const { id } of [roof, second])
      useScene.getState().updateNode(id as AnyNodeId, { rotation: Math.PI / 2 } as never)
    useViewer.getState().setSelection({ selectedIds: [roof.id, second.id] as never })
    await act(async () => root.render(<MultiParametricInspector />))
    expect(findSliderButton('Rotation')?.textContent).toBe('90°')
  })
})

describe('a fitting', () => {
  test.each(['duct-fitting', 'pipe-fitting'] as const)(
    'the turn of a %s is read and typed in degrees',
    async (kind) => {
      const { level } = seedBaseScene()
      const { schema, defaults } = nodeRegistry.get(kind)!
      const fitting = schema.parse({
        ...defaults(),
        parentId: level.id,
        rotation: [0, Math.PI / 4, 0],
      }) as AnyNode
      addNode(fitting, level.id)
      await mountInspector(fitting.id)
      const turn = () =>
        [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit Y"]')].at(-1)!
      if (!turn()) await clickButtonByText('Placement')
      expect(turn().textContent).toBe('45.0°')

      await editSlider('Y', '90', turn())
      const { rotation } = useScene.getState().nodes[fitting.id] as AnyNode & { rotation: number[] }
      expect(rotation[1]).toBeCloseTo(Math.PI / 2, 6)
    },
  )
})

test('a drain in an imperial project reads in feet and inches, its material by its trade name', async () => {
  const { level } = seedBaseScene()
  const { schema, defaults } = nodeRegistry.get('pipe-segment')!
  const pipe = schema.parse({
    ...defaults(),
    parentId: level.id,
    path: [
      [0, 0.3048, 0],
      [3, 0.3048, 0],
    ],
  }) as AnyNode
  addNode(pipe, level.id)
  const { unit } = useViewer.getState()
  useViewer.setState({ unit: 'imperial' })
  try {
    await mountInspector(pipe.id)
    await act(async () => {
      await import('../pipe-segment/grade-inspector')
    })
    const text = () => container.textContent ?? ''
    expect(text()).toContain('start 1\'0" · end 1\'0"')
    expect(text()).not.toContain('(m)')
    expect(text()).toContain('PVC')
    expect(text()).not.toContain('Pvc')
  } finally {
    useViewer.setState({ unit })
  }
})

describe('several roof vents selected together', () => {
  const selectVents = async (vents: AnyNode[]) => {
    const { MultiParametricInspector } = await import(
      '../../../editor/src/components/ui/panels/multi-parametric-inspector'
    )
    for (const vent of vents) addNode(vent, vent.parentId as AnyNodeId)
    useViewer.getState().setSelection({ selectedIds: vents.map(({ id }) => id) as never })
    await act(async () => root.render(<MultiParametricInspector />))
  }
  const turbine = (id: string, parentId: string) =>
    TurbineVentNode.parse({ id, parentId, roofSegmentId: parentId }) as AnyNode
  const fieldOf = (id: string, key: string) =>
    (useScene.getState().nodes[id as AnyNodeId] as Record<string, unknown>)[key]

  test('two turbines offer the turbine styles, and one press writes both', async () => {
    const { segment } = seedBaseScene()
    await selectVents([turbine('tvent_a', segment.id), turbine('tvent_b', segment.id)])
    const labels = [...container.querySelectorAll('button')].map((b) => b.textContent?.trim())
    expect(labels).not.toContain('Dome')
    expect(findSliderButton('Spin speed')).not.toBeNull()
    await clickButtonByText('Cylinder')
    for (const id of ['tvent_a', 'tvent_b']) expect(fieldOf(id, 'style')).toBe('cylinder')
    await clickButtonByText('Globe')
    expect(fieldOf('tvent_a', 'style')).toBe('globe')
  })

  test('a box vent and a turbine share only what both have, within what both take', async () => {
    const { segment } = seedBaseScene()
    await selectVents([
      BoxVentNode.parse({
        id: 'bvent_a',
        parentId: segment.id,
        roofSegmentId: segment.id,
      }) as AnyNode,
      turbine('tvent_a', segment.id),
    ])
    const labels = [...container.querySelectorAll('button')].map((b) => b.textContent?.trim())
    for (const own of ['Dome', 'Cap', 'Globe', 'Cylinder']) expect(labels).not.toContain(own)
    expect(findSliderButton('Spin speed')).toBeNull()
    expect(findSliderButton('Width')).toBeNull()
    // A box may be lower than a turbine: one edit keeps to what both take.
    await editSlider('Height', '0.1')
    for (const id of ['bvent_a', 'tvent_a']) expect(fieldOf(id, 'height')).toBeCloseTo(0.2, 5)
  })
})

const live = <N extends AnyNode>(node: N) => useScene.getState().nodes[node.id as AnyNodeId] as N
const buttonNamed = (name: string) =>
  [...container.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === name || b.getAttribute('aria-label') === name,
  )
const toggleNamed = (name: string) =>
  [...container.querySelectorAll('button[role="checkbox"]')].find(
    (e) => e.textContent?.trim() === name,
  )
const press = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => (element as HTMLElement).click())
}
const undoOne = async () => {
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  await act(async () => useScene.temporal.getState().undo())
}

/** Holds a slider: what it shows meanwhile is read before `drop`. */
async function hold(label: string, by: number) {
  const handle = findDragHandleForSlider(label)
  const send = (type: string, clientX: number) =>
    act(async () => {
      handle.dispatchEvent(
        new dom.PointerEvent(type, { clientX, pointerId: 11, bubbles: true }) as never,
      )
    })
  await send('pointerdown', 100)
  await send('pointermove', 100 + by)
  return () => send('pointerup', 100 + by)
}
const shownOf = (label: string) => Number.parseFloat(findSliderButton(label)!.textContent!)

const desk = (fields: Record<string, unknown> = {}, asset: Record<string, unknown> = {}) =>
  ItemNode.parse({
    id: 'item_special',
    name: 'Oak Desk',
    position: [0, 0, 0],
    asset: {
      id: 'desk-1',
      category: 'furniture',
      name: 'Oak Desk',
      thumbnail: '',
      src: '/models/desk.glb',
      dimensions: [1.8, 0.75, 0.9],
      ...asset,
    },
    ...fields,
  })

describe('the special panels on the generated inspector: item', () => {
  test('is titled by the item, with its picture only from an allowed host', async () => {
    const { level } = seedBaseScene()
    const item = desk({ parentId: level.id })
    addNode(item, level.id)
    const icons = () =>
      [...container.querySelectorAll('img')].map((img) => {
        const src = img.getAttribute('src')!
        return new URL(src, 'http://localhost').searchParams.get('url') ?? src
      })
    await mountInspector(item.id)
    expect(container.textContent).toContain('Oak Desk')
    for (const thumbnail of [
      'http://203.0.113.11/thumb.png',
      'http://169.254.169.254/latest/meta-data/',
      'javascript:alert(1)',
      '//evil.example/thumb.png',
      'https://cdn.example.com/t.png',
    ]) {
      // Written straight into the store, as live sync or a plugin could, skipping the schema.
      await act(async () =>
        useScene.setState((s) => ({
          nodes: { ...s.nodes, [item.id]: { ...item, asset: { ...item.asset, thumbnail } } },
        })),
      )
      if (thumbnail.startsWith('https:')) expect(icons()).toContain(thumbnail)
      else {
        expect(icons()).not.toContain(thumbnail)
        expect(icons()).toContain('/icons/item.webp')
      }
    }
  })

  test('sizes keep their proportions while the switch is on, each edit one undo', async () => {
    const { level } = seedBaseScene()
    const item = desk({ parentId: level.id })
    addNode(item, level.id)
    await mountInspector(item.id)
    expect(findSliderButton('XYZ')).not.toBeNull()
    expect(findSliderButton('Width')?.textContent).toContain('1.8')
    await editSlider('Width', '0.9')
    expect(live(item).scale).toEqual([0.5, 0.5, 0.5])
    expect(getScaledDimensions(live(item))).toEqual([0.9, 0.375, 0.45])
    await undoOne()
    expect(live(item).scale).toEqual([1, 1, 1])

    // The same width again writes nothing.
    clearSceneHistory()
    await editSlider('Width', '1.8')
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    await verifySliderDragOneUndoNoMidWrites(item.id, 'Width', 'scale')
    await verifySliderDragOneUndoNoMidWrites(item.id, 'XYZ', 'scale')
    await verifySliderDragOneUndoNoMidWrites(item.id, 'X', 'position')
  })

  test('unlocked, each side goes on its own; the switch is no edit of the scene', async () => {
    const { level } = seedBaseScene()
    const item = desk({ parentId: level.id })
    addNode(item, level.id)
    await mountInspector(item.id)
    await press(toggleNamed('Lock proportions'))
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(findSliderButton('XYZ')).toBeNull()
    await editSlider('Width', '0.9')
    expect(live(item).scale).toEqual([0.5, 1, 1])
  })

  test('a width that comes back through the base size is no edit', async () => {
    const { level } = seedBaseScene()
    const item = desk(
      { parentId: level.id, scale: [0.1, 0.1, 0.1] },
      { dimensions: [1.4, 0.75, 0.9] },
    )
    addNode(item, level.id)
    await mountInspector(item.id)
    await editSlider('Width', '0.14')
    expect(live(item).scale).toEqual([0.1, 0.1, 0.1])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('a drag taken back leaves the item as it was, on it and not on the next one', async () => {
    const { level } = seedBaseScene()
    const item = desk({ parentId: level.id })
    const other = desk({ id: 'item_other', parentId: level.id })
    addNode(item, level.id)
    addNode(other, level.id)
    await mountInspector(item.id)
    const handle = findDragHandleForSlider('Width')
    await act(async () => {
      for (const [type, clientX] of [
        ['pointerdown', 100],
        ['pointermove', 140],
      ] as const)
        handle.dispatchEvent(
          new dom.PointerEvent(type, { clientX, pointerId: 11, bubbles: true }) as never,
        )
    })
    expect(useLiveNodeOverrides.getState().get(item.id)).toBeDefined()
    await mountInspector(other.id)
    expect(useLiveNodeOverrides.getState().get(item.id)).toBeUndefined()
    expect(live(item).scale).toEqual([1, 1, 1])
    expect(live(other).scale).toEqual([1, 1, 1])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('shows no size of a side the model does not have', async () => {
    const { level } = seedBaseScene()
    const rug = desk({ parentId: level.id }, { dimensions: [2, 0, 1.5] })
    const empty = desk({ id: 'item_empty', parentId: level.id }, { dimensions: [0, 0, 0] })
    addNode(rug, level.id)
    addNode(empty, level.id)
    await mountInspector(rug.id)
    expect(findSliderButton('Width')).not.toBeNull()
    expect(findSliderButton('Height')).toBeNull()
    expect(findSliderButton('Depth')).not.toBeNull()
    await mountInspector(empty.id)
    expect(findSliderButton('XYZ')).not.toBeNull()
    expect(findSliderButton('Width')).toBeNull()
    expect(container.textContent).not.toContain('Dimensions')
  })

  test('says over its position that it does not fit its room', async () => {
    const { level } = seedBaseScene()
    const room = ZoneNode.parse({
      id: 'zone_small',
      name: 'Pantry',
      parentId: level.id,
      spaceRole: 'room',
      polygon: [
        [-0.5, -0.5],
        [0.5, -0.5],
        [0.5, 0.5],
        [-0.5, 0.5],
      ],
    })
    addNode(room, level.id)
    const item = desk({ parentId: level.id })
    addNode(item, level.id)
    await mountInspector(item.id)
    expect(container.textContent).toContain('Too large for Pantry')
  })

  test('warns and shows the linked sizes while a side is dragged', async () => {
    const { level } = seedBaseScene()
    const room = ZoneNode.parse({
      id: 'zone_pantry',
      name: 'Pantry',
      parentId: level.id,
      spaceRole: 'room',
      polygon: [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
    })
    addNode(room, level.id)
    const item = desk({ parentId: level.id })
    addNode(item, level.id)
    await mountInspector(item.id)
    expect(container.textContent).not.toContain('Too large for Pantry')
    const drop = await hold('Width', 200)
    expect(live(item).scale).toEqual([1, 1, 1])
    expect(container.textContent).toContain('Too large for Pantry')
    expect(shownOf('Height')).toBeGreaterThan(0.75)
    expect(shownOf('XYZ')).toBeGreaterThan(1)
    await drop()
  })

  test('one drag moves it two metres and turns it an eighth; a tilt goes half way round', async () => {
    const { level } = seedBaseScene()
    const item = desk({ parentId: level.id, position: [1, 0, 0] })
    addNode(item, level.id)
    await mountInspector(item.id)
    await (await hold('X', 5000))()
    expect(live(item).position).toEqual([3, 0, 0])
    const rows = inspectorRows(nodeRegistry.get('item')!.parametrics)
    const degrees = (key: string) =>
      [row(rows, key).field.min, row(rows, key).field.max].map((at) =>
        Math.round((at * 180) / Math.PI),
      )
    expect(degrees('rotationX')).toEqual([-180, 180])
    expect(degrees('rotationY')).toEqual([-45, 45])
    row(rows, 'rotationZ').set(Math.PI / 2)
    expect(live(item).rotation).toEqual([0, 0, Math.PI / 2])
  })

  test('its switch is a checkbox the keyboard reaches', async () => {
    const { level } = seedBaseScene()
    const item = desk({ parentId: level.id })
    addNode(item, level.id)
    await mountInspector(item.id)
    const toggle = toggleNamed('Lock proportions') as HTMLElement
    // A button takes the focus, and Space presses it.
    expect(toggle.tagName).toBe('BUTTON')
    expect(toggle.getAttribute('type')).toBe('button')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    // The canvas pans on Space: it listens where React does, and would keep it from the button.
    const pan = (event: Event) => event.preventDefault()
    container.addEventListener('keydown', pan)
    const space = new dom.KeyboardEvent('keydown', {
      code: 'Space',
      key: ' ',
      bubbles: true,
      cancelable: true,
    })
    toggle.dispatchEvent(space as never)
    container.removeEventListener('keydown', pan)
    expect(space.defaultPrevented).toBe(false)
    await press(toggle)
    expect(toggleNamed('Lock proportions')!.getAttribute('aria-checked')).toBe('false')
  })

  test('turns by 45 degrees from the actions', async () => {
    const { level } = seedBaseScene()
    const item = desk({ parentId: level.id })
    addNode(item, level.id)
    await mountInspector(item.id)
    await clickButtonByText('+45°')
    expect(Math.abs(live(item).rotation[1])).toBeCloseTo(Math.PI / 4, 6)
    await undoOne()
    expect(live(item).rotation[1]).toBe(0)
  })
})

describe('the special panels on the generated inspector: block, unit, dimension', () => {
  test('a block has its position rows and its slots', async () => {
    const { level } = seedBaseScene()
    const block = BlockNode.parse({
      ...nodeRegistry.get('block')!.defaults(),
      id: 'block_special',
      name: 'Plinth',
      type: 'block',
      parentId: level.id,
    })
    addNode(block, level.id)
    await mountInspector(block.id)
    await act(async () => {
      await nodeRegistry.get('block')!.parametrics!.trailingSection!()
    })
    expect(container.textContent).toContain('Plinth')
    expect(container.textContent).toContain('Slots')
    await editSlider('X', '1.23')
    expect(live(block).position[0]).toBeCloseTo(1.23, 6)
    await undoOne()
    expect(live(block).position[0]).toBe(block.position[0])
  })

  test('a unit names, sorts, lists and reports; Focus goes once it is focused', async () => {
    const { level, building } = seedBaseScene()
    const zone = ZoneNode.parse({
      id: 'zone_special',
      name: '',
      parentId: level.id,
      spaceRole: 'room',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ],
    })
    addNode(zone, level.id)
    const unit = UnitNode.parse({
      id: 'unit_special',
      name: 'Flat 1',
      parentId: building.id,
      members: [zone.id],
    })
    addNode(unit, building.id)
    await mountInspector(unit.id)
    for (const shown of ['Flat 1', 'Members', 'Room', '12.0', '12.00', 'Levels', 'Gross area'])
      expect(container.textContent).toContain(shown)
    await clickButtonByText('Focus')
    expect(useViewer.getState().focusedUnitId).toBe(unit.id)
    expect(buttonNamed('Focus')).toBeUndefined()

    // Escape takes a name back and lets go of the field.
    const name = container.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    await act(async () => {
      name.focus()
      name.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(name, 'B')
      name.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
      name.dispatchEvent(new dom.KeyboardEvent('keyup', { key: 'B', bubbles: true }) as never)
    })
    expect(name.value).toBe('B')
    await act(async () => {
      name.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never,
      )
    })
    expect(document.activeElement).not.toBe(name)
    expect(name.value).toBe('Flat 1')
    expect(live(unit).name).toBe('Flat 1')

    // What has nothing to do with it does not make its rows again.
    const { target } = nodeRegistry.get('unit')!.parametrics!
    const groups = spyOn(target as Required<NonNullable<typeof target>>, 'groups')
    const actions = spyOn(target!, 'actions')
    await act(async () => {
      for (let i = 0; i < 20; i++) {
        useViewer.setState({ hoveredId: `wall_${i}` } as never)
        useDrawingView.setState({ annotationLayoutOverrides: {} })
      }
    })
    expect(groups).not.toHaveBeenCalled()
    expect(actions).not.toHaveBeenCalled()
    groups.mockRestore()
    actions.mockRestore()
  })

  test('names rooms and modes in the language of the panel', async () => {
    const { level, building } = seedBaseScene()
    const zone = ZoneNode.parse({
      id: 'zone_bed',
      name: 'Bedroom',
      parentId: level.id,
      spaceRole: 'room',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 3],
      ],
    })
    addNode(zone, level.id)
    const unit = UnitNode.parse({ id: 'unit_fr', parentId: building.id, members: [zone.id] })
    addNode(unit, building.id)
    const french = createI18n({ locale: 'fr' })
    const translate = spyOn(french, '_').mockImplementation(
      ((message: { id: string }) => `fr:${message.id}`) as never,
    )
    const context = {
      sceneApi: createSceneApi(useScene),
      subId: null,
      select: () => {},
      display: { unit: 'metric', metricNotation: 'meters', locale: 'fr', i18n: french },
    } as const
    const groups = nodeRegistry.get('unit')!.parametrics!.target!.groups!(unit as never, context)
    expect(JSON.stringify(groups)).toContain('fr:')
    const target = nodeRegistry.get('construction-dimension')!.parametrics!.target!
    if (!target.groups) throw new Error('no groups')
    const linear = ConstructionDimensionNode.parse({
      ...nodeRegistry.get('construction-dimension')!.defaults(),
      id: 'construction-dimension_fr',
      type: 'construction-dimension',
    })
    expect(target.value(linear as never, 'mode', context)).toBe(
      'fr:node.constructionDimension.mode.linear',
    )
    translate.mockRestore()
  })

  test('a dimension keeps its text override empty as the measured value', async () => {
    const { level } = seedBaseScene()
    const dimension = ConstructionDimensionNode.parse({
      ...nodeRegistry.get('construction-dimension')!.defaults(),
      id: 'construction-dimension_special',
      type: 'construction-dimension',
      textOverride: 'EQ',
      parentId: level.id,
    })
    addNode(dimension, level.id)
    await mountInspector(dimension.id)
    for (const shown of [
      'Mode',
      'Feature count',
      'Primary drawing',
      'Floor plan presentation',
      'Floor plan suppressed segments',
      'Prefix',
      'Suffix',
      'Text override',
      'Datum policy',
      'Terminator',
      'Text position',
      'Imperial precision',
      'Metric notation',
      'Extension gap',
      'Extension overshoot',
    ])
      expect(container.textContent).toContain(shown)
    // No centre to mark on a linear one.
    expect(toggleNamed('Center mark')).toBeUndefined()
    const { target } = nodeRegistry.get('construction-dimension')!.parametrics!
    target!.commit(live(dimension), { textOverride: '  ' }, {
      sceneApi: createSceneApi(useScene),
      subId: null,
      select: () => {},
    } as never)
    expect(live(dimension).textOverride).toBeNull()

    // How it reads in a drawing is that drawing's own, and the rows follow the drawing in view.
    const rows = () => inspectorRows(nodeRegistry.get('construction-dimension')!.parametrics)
    row(rows(), 'suppressed:floor-plan').set('2, 4')
    await act(async () => row(rows(), 'presentation:floor-plan').set('controlled'))
    expect(row(rows(), 'suppressed:floor-plan').value).toBe('2, 4')
    expect(row(rows(), 'controllingDimensionId').value).toBe('')
    const controller = container.querySelector('select[aria-label="Foundation controller"]')!
    expect(controller.hasAttribute('disabled')).toBe(true)
    expect(controller.textContent).toBe('No foundation dimensions')
    await act(async () => useDrawingView.setState({ drawingType: 'site-plan' }))
    expect(container.textContent).toContain('Site plan suppressed segments')
    expect(container.textContent).not.toContain('Floor plan suppressed segments')
    expect(row(rows(), 'suppressed:site-plan').value).toBe('')
    await act(async () => useDrawingView.setState({ drawingType: 'floor-plan' }))

    // Nothing moves a dimension: a copy would lie unseen on it.
    expect(buttonNamed('Duplicate')).toBeUndefined()
  })
})

describe('the special panels on the generated inspector: planting and lawn', () => {
  const outline = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ]
  test('a plant is edited in its own section, one undo; the last one stays', async () => {
    const { level } = seedBaseScene()
    const bed = PlantingNode.parse({
      ...nodeRegistry.get('planting')!.defaults(),
      id: 'planting_special',
      type: 'planting',
      parentId: level.id,
      plants: [{}],
    })
    addNode(bed, level.id)
    await mountInspector(bed.id)
    expect(container.querySelector('[aria-label^="Remove"]')).toBeNull()
    await editSlider('Spread', '0.5')
    expect(live(bed).plants[0]!.spread).toBeCloseTo(0.5, 6)
    await undoOne()
    clearSceneHistory()
    const flowered = live(bed).plants[0]!.flowerColor !== undefined
    await press(toggleNamed('Flowers'))
    expect(live(bed).plants[0]!.flowerColor !== undefined).toBe(!flowered)
    await clickButtonByText('Add plant')
    expect(live(bed).plants).toHaveLength(2)
    expect(container.textContent).toContain('Plant 2')
    for (let count = 2; count < 8; count++) await clickButtonByText('Add plant')
    expect(live(bed).plants).toHaveLength(8)
    expect(buttonNamed('Add plant')!.hasAttribute('disabled')).toBe(true)
  })

  test.each([
    [
      'changes places',
      [
        ['clover', 2],
        ['daisy', 1],
      ],
    ],
    [
      'is replaced',
      [
        ['yarrow', 7],
        ['clover', 2],
      ],
    ],
    [
      'changes places and values',
      [
        ['clover', 5],
        ['daisy', 4],
      ],
    ],
  ] as const)('a drag is let go when its entry %s', async (_, entries) => {
    const theirs = entries.map(([species, share]) => ({ species, share }))
    const { level } = seedBaseScene()
    const lawn = LawnNode.parse({
      id: 'lawn_shared',
      parentId: level.id,
      outline,
      flowers: [
        { species: 'daisy', share: 1 },
        { species: 'clover', share: 2 },
      ],
    })
    addNode(lawn, level.id)
    await mountInspector(lawn.id)
    const drop = await hold('Relative share', 40)
    expect(useLiveNodeOverrides.getState().get(lawn.id)).toBeDefined()
    await act(async () =>
      useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
        tx.updateNode(lawn.id, { flowers: theirs } as never),
      ),
    )
    expect(useLiveNodeOverrides.getState().get(lawn.id)).toBeUndefined()
    await drop()
    expect(live(lawn).flowers).toEqual(theirs)
  })

  describe('someone else edits the list while an entry is held', () => {
    const open = async () => {
      const { level } = seedBaseScene()
      const lawn = LawnNode.parse({
        id: 'lawn_held',
        parentId: level.id,
        outline,
        flowers: [
          { species: 'daisy', share: 1 },
          { species: 'clover', share: 2 },
        ],
      })
      addNode(lawn, level.id)
      clearSceneHistory()
      await mountInspector(lawn.id)
      return lawn
    }
    const theirs = (lawn: LawnNode, ...entries: [string, number][]) => {
      const flowers = entries.map(([species, share]) => ({ species, share }))
      return act(async () =>
        useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
          tx.updateNode(lawn.id, { flowers } as never),
        ),
      )
    }
    const shares = (lawn: LawnNode) =>
      live(lawn).flowers.map(({ species, share }) => [species, share])
    const steps = () => useScene.temporal.getState().pastStates.length
    const send = (target: Element, type: string, clientX: number) =>
      act(async () => {
        target.dispatchEvent(
          new dom.PointerEvent(type, { clientX, pointerId: 11, bubbles: true }) as never,
        )
      })
    const type = async (text: string) => {
      await act(async () => findSliderButton('Relative share')!.click())
      const input = container.querySelector<HTMLInputElement>('input[aria-label="Relative share"]')!
      await act(async () => {
        input.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
        const { set } = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!
        set!.call(input, text)
        input.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
        input.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '0', bubbles: true }) as never)
      })
      // A click that puts the caret elsewhere in the text.
      await send(input, 'pointerdown', 10)
      await send(input, 'pointerup', 10)
      return input
    }
    const leave = {
      Enter: () => new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      blur: () => new dom.FocusEvent('focusout', { bubbles: true }),
    }
    const lists: [string, [string, number][]][] = [
      [
        'replaced',
        [
          ['yarrow', 7],
          ['clover', 2],
        ],
      ],
      [
        'moved',
        [
          ['clover', 2],
          ['daisy', 1],
        ],
      ],
      ['gone', [['clover', 2]]],
    ]

    test.each(lists)('pressed and not yet dragged, its entry %s: it is let go', async (_, list) => {
      const lawn = await open()
      const handle = findDragHandleForSlider('Relative share')
      await send(handle, 'pointerdown', 100)
      await theirs(lawn, ...list)
      await send(handle, 'pointermove', 140)
      await send(handle, 'pointerup', 140)
      expect(shares(lawn)).toEqual(list)
      expect(steps()).toBe(0)
      expect(useLiveNodeOverrides.getState().get(lawn.id)).toBeUndefined()
    })

    for (const [way, event] of Object.entries(leave))
      test.each(lists)(`typed in, its entry %s: ${way} writes nothing`, async (_, list) => {
        const lawn = await open()
        const input = await type('5')
        await theirs(lawn, ...list)
        const now = container.querySelector('input[aria-label="Relative share"]') ?? input
        await act(async () => void now.dispatchEvent(event() as never))
        expect(shares(lawn)).toEqual(list)
        expect(steps()).toBe(0)
      })

    const swap = (lawn: LawnNode, flowers: unknown) =>
      useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
        tx.updateNode(lawn.id, { flowers } as never),
      )
    const yarrow = [
      { species: 'yarrow', share: 7 },
      { species: 'clover', share: 2 },
    ]
    const wasSaid = () => !!useFloorplanMode.getState().notice

    for (const way of ['Enter', 'Tab', 'blur'])
      test(`its entry replaced in the same moment as ${way}: nothing is written, and that is said`, async () => {
        const lawn = await open()
        const input = await type('5')
        await act(async () => {
          swap(lawn, yarrow)
          if (way !== 'blur')
            input.dispatchEvent(
              new dom.KeyboardEvent('keydown', { key: way, bubbles: true }) as never,
            )
          if (way !== 'Enter') input.blur()
        })
        expect(live(lawn).flowers).toEqual(yarrow as never)
        expect(steps()).toBe(0)
        expect(wasSaid()).toBe(true)
      })

    test('its entry replaced in the same moment as a slider is let go: nothing is written', async () => {
      const lawn = await open()
      const handle = findDragHandleForSlider('Relative share')
      await send(handle, 'pointerdown', 100)
      await send(handle, 'pointermove', 140)
      await act(async () => {
        swap(lawn, [{ ...yarrow[0], share: 1 }, yarrow[1]])
        handle.dispatchEvent(
          new dom.PointerEvent('pointerup', {
            clientX: 140,
            pointerId: 11,
            bubbles: true,
          }) as never,
        )
      })
      expect(shares(lawn)).toEqual([
        ['yarrow', 1],
        ['clover', 2],
      ])
      expect(steps()).toBe(0)
    })

    test('its entry replaced while its list of choices is open: the choice is not written', async () => {
      const lawn = await open()
      const pick = container.querySelector<HTMLSelectElement>('select[aria-label="Species"]')!
      await act(async () => pick.focus())
      await act(async () => swap(lawn, yarrow))
      const choose = () =>
        act(async () => {
          pick.value = 'daisy'
          pick.dispatchEvent(new dom.Event('change', { bubbles: true }) as never)
        })
      await choose()
      expect(live(lawn).flowers).toEqual(yarrow as never)
      expect(steps()).toBe(0)
      expect(wasSaid()).toBe(true)
      // Chosen again, it is of the entry that stands there now.
      await choose()
      expect(shares(lawn)[0]).toEqual(['daisy', 7])
      expect(steps()).toBe(1)
    })

    const others: [string, [string, number][]][] = [
      [
        'added',
        [
          ['daisy', 1],
          ['clover', 2],
          ['yarrow', 4],
        ],
      ],
      ['removed', [['daisy', 1]]],
      [
        'changed',
        [
          ['daisy', 1],
          ['clover', 9],
        ],
      ],
    ]
    test.each(others)('an entry after it %s: typing and dragging go on', async (_, list) => {
      const lawn = await open()
      const input = await type('5')
      await theirs(lawn, ...list)
      expect(container.contains(input)).toBe(true)
      await act(async () => void input.dispatchEvent(leave.Enter() as never))
      expect(shares(lawn)).toEqual([['daisy', 5], ...list.slice(1)])
      const slid = await open()
      const handle = findDragHandleForSlider('Relative share')
      await send(handle, 'pointerdown', 100)
      await send(handle, 'pointermove', 140)
      await theirs(slid, ...list)
      await send(handle, 'pointerup', 140)
      expect(shares(slid)[0]![1]).toBeGreaterThan(1)
      expect(shares(slid).slice(1)).toEqual(list.slice(1))
      expect(wasSaid()).toBe(false)
    })

    test('typed in, another entry changed: both are kept', async () => {
      const lawn = await open()
      const input = await type('5')
      await theirs(lawn, ['daisy', 1], ['clover', 9])
      await act(async () => void input.dispatchEvent(leave.Enter() as never))
      expect(shares(lawn)).toEqual([
        ['daisy', 5],
        ['clover', 9],
      ])
      expect(steps()).toBe(1)
      // The row is free again: what they do next does not start it over.
      const button = findSliderButton('Relative share')
      await theirs(lawn, ['daisy', 6], ['clover', 9])
      expect(findSliderButton('Relative share')).toBe(button)
    })
  })

  test('a lawn holds its flowers, their colors and its strokes', async () => {
    const { level } = seedBaseScene()
    const lawn = LawnNode.parse({
      id: 'lawn_special',
      parentId: level.id,
      outline,
      strokes: [{ points: [[1, 1]], radiusM: 0.5, effect: 'bare', strength: 1 }],
    })
    addNode(lawn, level.id)
    await mountInspector(lawn.id)
    expect(container.textContent).toContain('1. Bare ground')
    await clickButtonByText('Add flower species')
    expect(live(lawn).flowers).toEqual([{ species: 'daisy', share: 1 }])
    await press(toggleNamed('Custom flower color'))
    expect(live(lawn).flowers[0]!.color).toBe('#fff4dd')
    await press(toggleNamed('Custom flower color'))
    expect(live(lawn).flowers[0]!.color).toBeUndefined()
    await clickButtonByText('Add flower species')
    await clickButtonByText('Add flower species')
    expect(buttonNamed('Add flower species')!.hasAttribute('disabled')).toBe(true)
  })
})

describe('the special panels on the generated inspector: dormer', () => {
  const roofed = (turn = 0) => {
    const { roof, segment } = seedBaseScene()
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) =>
      tx.updateNode(segment.id, { position: [2, 0, 1], rotation: turn } as never),
    )
    const dormer = DormerNode.parse({
      id: 'dormer_special',
      parentId: segment.id,
      roofSegmentId: segment.id,
      position: [1, 0.4, 0.5],
      rotation: 0,
    })
    addNode(dormer, segment.id)
    return { roof, segment, dormer }
  }

  test('reads and writes its place in the building, whatever way its plane is turned', async () => {
    const { dormer } = roofed(Math.PI / 2)
    await mountInspector(dormer.id)
    // A quarter turn takes the plane's (1, 0.5) to (0.5, -1), from (2, 1).
    expect(findSliderButton('X')?.textContent).toContain('2.5')
    expect(Number.parseFloat(findSliderButton('Z')!.textContent!)).toBeCloseTo(0, 6)
    expect(findSliderButton('Rotation')?.textContent).toBe('90°')
    await editSlider('X', '2.8')
    expect(live(dormer).position[0]).toBeCloseTo(1, 6)
    expect(live(dormer).position[1]).toBe(0.4)
    expect(live(dormer).position[2]).toBeCloseTo(0.8, 6)
    await undoOne()
    await editSlider('Rotation', '45')
    expect(live(dormer).rotation).toBeCloseTo(-Math.PI / 4, 6)
    await verifySliderDragOneUndoNoMidWrites(dormer.id, 'Width', 'width')
  })

  test('moved over another plane it joins it, turned as it was', async () => {
    const { roof, dormer } = roofed()
    const next = RoofSegmentNode.parse({
      id: 'rseg_next',
      parentId: roof.id,
      roofType: 'gable',
      width: 6,
      depth: 4,
      position: [10, 0, 1],
      rotation: Math.PI / 2,
    })
    addNode(next, roof.id)
    await mountInspector(dormer.id)
    await editSlider('X', '10')
    expect(live(dormer)).toMatchObject({ parentId: next.id, roofSegmentId: next.id })
    expect(live(dormer).position[1]).toBe(0)
    expect(live(dormer).rotation).toBeCloseTo(-Math.PI / 2, 6)
    expect(findSliderButton('X')?.textContent).toContain('10')
    await undoOne()
    expect(live(dormer).roofSegmentId).toBe(dormer.roofSegmentId)
  })

  const bound = (segment: RoofSegmentNode) =>
    DormerNode.parse({
      id: 'dormer_bound',
      parentId: segment.id,
      roofSegmentId: segment.id,
      width: 0.81,
      surfaceBinding: {
        target: segment.id,
        feature: surfaceFeatures(segment).find((feature) => feature.startsWith('slope:'))!,
        u: 0,
        v: 0.5,
        offset: 0,
        pose: 'vertical',
      },
    })

  test('one bound to its slope stays bound where it is put, there or on another plane', async () => {
    const { roof, segment } = seedBaseScene()
    const next = RoofSegmentNode.parse({
      id: 'rseg_next',
      parentId: roof.id,
      roofType: 'gable',
      width: 6,
      depth: 4,
      position: [10, 0, 0],
    })
    addNode(next, roof.id)
    const dormer = bound(segment)
    addNode(dormer, segment.id)
    await mountInspector(dormer.id)
    await editSlider('X', '1.5')
    expect(live(dormer).position[0]).toBeCloseTo(1.5, 6)
    expect(live(dormer).surfaceBinding).toMatchObject({ target: segment.id })
    expect(live(dormer).surfaceBinding!.u).toBeCloseTo(1.5, 6)
    await undoOne()
    clearSceneHistory()
    await editSlider('X', '10')
    expect(live(dormer)).toMatchObject({
      parentId: next.id,
      roofSegmentId: next.id,
      surfaceBinding: { target: next.id },
    })
    expect(live(dormer).position[0]).toBeCloseTo(0, 6)
    expect(shownOf('X')).toBeCloseTo(10, 6)
    await undoOne()
    expect(live(dormer).surfaceBinding).toMatchObject({ target: segment.id })
  })

  test('there is room for a window as soon as it is dragged wide; deleted, its plane is next', async () => {
    const { segment } = seedBaseScene()
    const dormer = bound(segment)
    addNode(dormer, segment.id)
    await mountInspector(dormer.id)
    await act(async () => {
      await nodeRegistry.get('dormer')!.parametrics!.trailingSection!()
    })
    await clickButtonByText('Add Window')
    expect(buttonNamed('Add Window')!.hasAttribute('disabled')).toBe(true)
    const drop = await hold('Width', 200)
    expect(live(dormer).width).toBe(0.81)
    expect(buttonNamed('Add Window')!.hasAttribute('disabled')).toBe(false)
    await drop()
    await clickButtonByText('Delete dormer')
    expect(live(dormer)).toBeUndefined()
    expect(useViewer.getState().selection.selectedIds).toEqual([segment.id])
  })

  test('has its windows under its settings', async () => {
    const { dormer } = roofed()
    await mountInspector(dormer.id)
    await act(async () => {
      await nodeRegistry.get('dormer')!.parametrics!.trailingSection!()
    })
    expect(container.textContent).toContain('Roof Type')
    expect(container.textContent).toContain('No windows')
    await clickButtonByText('Add Window')
    const [id] = live(dormer).children
    expect(live({ id } as AnyNode)).toMatchObject({ type: 'window', dormerId: dormer.id })
    await undoOne()
    expect(live(dormer).children).toHaveLength(0)
    await clickButtonByText('Shed')
    expect(live(dormer).roofType).toBe('shed')
    expect(findSliderButton('Pitch Rise')).not.toBeNull()
    await clickButtonByText('Rise Front')
    expect(live(dormer).shedHighSide).toBe('front')
  })
})
