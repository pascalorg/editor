import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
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
  BoxVentNode,
  BuildingNode,
  ChimneyNode,
  CupolaNode,
  clearSceneHistory,
  DownspoutNode,
  downspoutLink,
  EyebrowVentNode,
  emitter,
  GutterNode,
  LevelNode,
  nodeRegistry,
  outletLink,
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
  TurbineVentNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  cancelActiveTool,
  InspectedNodesContext,
  Inspector as ParametricInspector,
  useEditor,
  useHandleGroup,
  useInspectorExpanded,
} from '@pascal-app/editor'
import { useGeometryStatus, useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { builtinPlugin } from '../index'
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

afterEach(async () => restore())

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
    await act(async () => {
      const row = [...container.querySelectorAll('div')].find(
        (element) =>
          element.childElementCount === 0 && element.textContent?.trim() === 'Auto ridge vent',
      )
      row!.click()
    })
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
    const toggle = () =>
      act(async () => {
        const row = [...container.querySelectorAll('div')].find(
          (element) =>
            element.childElementCount === 0 && element.textContent?.trim() === 'Auto ridge vent',
        )
        row!.click()
      })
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
