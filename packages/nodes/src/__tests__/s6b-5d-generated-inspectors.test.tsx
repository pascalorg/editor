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
  EyebrowVentNode,
  LevelNode,
  nodeRegistry,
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
  TurbineVentNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  InspectedNodesContext,
  Inspector as ParametricInspector,
  useEditor,
  useInspectorExpanded,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { builtinPlugin } from '../index'
import { computeUniformity } from './uniformity-counts'

const MIGRATED_KINDS = [
  'box-vent',
  'eyebrow-vent',
  'ridge-vent',
  'turbine-vent',
  'cupola',
  'spawn',
  'solar-panel',
  'chimney',
  'skylight',
] as const

const EXPECTED_CUSTOM_ROWS: Record<(typeof MIGRATED_KINDS)[number], number> = {
  'box-vent': 0,
  'eyebrow-vent': 0,
  'ridge-vent': 0,
  'turbine-vent': 0,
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

async function editSlider(labelText: string, typedValue: string) {
  const button = findSliderButton(labelText)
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
