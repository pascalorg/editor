import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SOLAR_PANEL_PRESETS,
  SolarPanelNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  InspectedNodesContext,
  Inspector,
  useEditor,
  useInspectorExpanded,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { buildingDefinition } from '../building'
import { levelDefinition } from '../level'
import { roofDefinition } from '../roof'
import { roofSegmentDefinition } from '../roof-segment'
import { solarPanelDefinition } from './definition'
import { computeAutoFit } from './geometry'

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
  for (const def of [
    buildingDefinition,
    levelDefinition,
    roofDefinition,
    roofSegmentDefinition,
    solarPanelDefinition,
  ]) {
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
    useLiveNodeOverrides.getState().clearAll()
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

function seedSolarPanel(overrides: Partial<SolarPanelNode> = {}) {
  const building = BuildingNode.parse({ id: 'building_solar', children: [] })
  const level = LevelNode.parse({
    id: 'level_solar',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const roof = RoofNode.parse({ id: 'roof_solar', parentId: level.id, children: [] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_solar',
    parentId: roof.id,
    width: 8,
    depth: 6,
    wallHeight: 3,
    roofHeight: 2,
    children: [],
  })
  const panel = SolarPanelNode.parse({
    id: 'solarpanel_test',
    parentId: segment.id,
    roofSegmentId: segment.id,
    panelTypePreset: 'residential',
    ...SOLAR_PANEL_PRESETS.residential,
    rows: 2,
    columns: 3,
    position: [0, 3.5, 1.5],
    rotation: 0,
    ...overrides,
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
        { node: roof, parentId: level.id },
        { node: segment, parentId: roof.id },
        { node: panel, parentId: segment.id },
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: [panel.id],
    selectedSubId: null,
  })
  clearSceneHistory()
  return { segment, panel }
}

async function renderInspector(nodeId: AnyNodeId) {
  await act(async () => {
    root.render(
      <InspectedNodesContext.Provider value={[nodeId]}>
        <Inspector nodeId={nodeId} />
      </InspectedNodesContext.Provider>,
    )
  })
}

async function editSlider(labelText: string, typedValue: string) {
  const button = container.querySelector(
    `button[aria-label="Edit ${labelText}"]`,
  ) as HTMLButtonElement | null
  expect(button, `Expected slider "${labelText}"`).not.toBeNull()
  await act(async () => {
    button!.click()
  })
  const input = container.querySelector(
    `input[aria-label="${labelText}"]`,
  ) as HTMLInputElement | null
  expect(input, `Expected input "${labelText}"`).not.toBeNull()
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

async function assertDragCommitsInOneUndoStep(
  nodeId: AnyNodeId,
  labelText: string,
  readValue: () => unknown,
  deltaX = 24,
) {
  clearSceneHistory()
  const before = structuredClone(readValue())
  const button = container.querySelector(
    `button[aria-label="Edit ${labelText}"]`,
  ) as HTMLButtonElement | null
  expect(button, `Expected slider "${labelText}"`).not.toBeNull()
  const handle = button!.closest('.group')?.querySelector('.cursor-ew-resize') as HTMLElement | null
  expect(handle, `Expected drag handle for "${labelText}"`).not.toBeNull()

  let storeWrites = 0
  const stop = useScene.subscribe(() => storeWrites++)

  await act(async () => {
    handle!.dispatchEvent(
      new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }) as never,
    )
    handle!.dispatchEvent(
      new dom.PointerEvent('pointermove', {
        clientX: 100 + deltaX,
        pointerId: 1,
        bubbles: true,
      }) as never,
    )
  })
  expect(storeWrites).toBe(0)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(useLiveNodeOverrides.getState().get(nodeId)).toBeDefined()

  await act(async () => {
    handle!.dispatchEvent(
      new dom.PointerEvent('pointerup', {
        clientX: 100 + deltaX,
        pointerId: 1,
        bubbles: true,
      }) as never,
    )
  })
  stop()

  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  expect(useLiveNodeOverrides.getState().get(nodeId)).toBeUndefined()
  expect(readValue()).not.toEqual(before)

  await act(async () => {
    useScene.temporal.getState().undo()
  })
  expect(readValue()).toEqual(before)
}

describe('solar-panel generated inspector', () => {
  test('uses generated preset field with 0 custom rows, derive clears preset to Custom, hover writes nothing, keyboard works, and actions work', async () => {
    expect(solarPanelDefinition.parametrics?.customPanel).toBeUndefined()
    const fields = solarPanelDefinition.parametrics?.groups.flatMap((g) => g.fields) ?? []
    expect(fields.filter((f) => f.kind === 'custom')).toHaveLength(0)
    expect(fields.filter((f) => f.kind === 'preset')).toHaveLength(1)

    const { segment, panel } = seedSolarPanel()
    await renderInspector(panel.id)

    const presetRadios = [
      ...container.querySelectorAll('[data-preset-field="panelTypePreset"] button[role="radio"]'),
    ] as HTMLButtonElement[]
    expect(presetRadios).toHaveLength(4)

    // Hovering preset cards writes nothing to the store
    let hoverWrites = 0
    const stopHoverWatch = useScene.subscribe(() => hoverWrites++)
    await act(async () => {
      for (const radio of presetRadios) {
        radio.dispatchEvent(new dom.PointerEvent('pointerenter', { bubbles: false }) as never)
        radio.dispatchEvent(new dom.PointerEvent('pointermove', { bubbles: true }) as never)
        radio.dispatchEvent(new dom.MouseEvent('mouseenter', { bubbles: false }) as never)
      }
    })
    stopHoverWatch()
    expect(hoverWrites).toBe(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    // Preset card click writes preset + dimensions in 1 undo step
    clearSceneHistory()
    const compactCard = container.querySelector(
      'button[data-preset-id="compact"]',
    ) as HTMLButtonElement | null
    expect(compactCard).not.toBeNull()
    expect(compactCard!.querySelector('svg')).not.toBeNull()
    await act(async () => compactCard!.click())
    const afterPreset = useScene.getState().nodes[panel.id] as SolarPanelNode
    expect(afterPreset.panelTypePreset).toBe('compact')
    expect(afterPreset.panelWidth).toBe(SOLAR_PANEL_PRESETS.compact.panelWidth)
    expect(afterPreset.panelHeight).toBe(SOLAR_PANEL_PRESETS.compact.panelHeight)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(compactCard!.getAttribute('aria-checked')).toBe('true')

    // Keyboard ArrowRight switches preset in 1 undo step
    clearSceneHistory()
    compactCard!.focus()
    await act(async () => {
      compactCard!.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }) as never,
      )
    })
    const afterArrow = useScene.getState().nodes[panel.id] as SolarPanelNode
    expect(afterArrow.panelTypePreset).toBe('frameless')
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Editing a preset-owned field clears panelTypePreset via derive and shows Custom
    await editSlider('Panel width', '1.25')
    expect((useScene.getState().nodes[panel.id] as SolarPanelNode).panelTypePreset).toBeUndefined()
    expect(container.querySelector('[data-preset-status="custom"]')?.textContent?.trim()).toBe(
      'Custom',
    )

    // Portrait / landscape action swaps panelWidth and panelHeight in 1 undo step
    clearSceneHistory()
    const beforeFlip = useScene.getState().nodes[panel.id] as SolarPanelNode
    const flipBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Portrait / landscape',
    )
    expect(flipBtn).toBeDefined()
    await act(async () => flipBtn!.click())
    const afterFlip = useScene.getState().nodes[panel.id] as SolarPanelNode
    expect(afterFlip.panelWidth).toBe(beforeFlip.panelHeight)
    expect(afterFlip.panelHeight).toBe(beforeFlip.panelWidth)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Auto-fit to roof action updates rows/columns in 1 undo step
    clearSceneHistory()
    const expectedFit = computeAutoFit(segment, afterFlip)
    expect(expectedFit).not.toBeNull()
    const autoFitBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Auto-fit to roof',
    )
    expect(autoFitBtn).toBeDefined()
    await act(async () => autoFitBtn!.click())
    const afterFit = useScene.getState().nodes[panel.id] as SolarPanelNode
    expect(afterFit.rows).toBe(expectedFit!.rows)
    expect(afterFit.columns).toBe(expectedFit!.columns)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('every slider drag previews without store writes and commits in one undo step', async () => {
    const { panel } = seedSolarPanel({ mountingType: 'tilted' })
    await renderInspector(panel.id)
    const read = (key: keyof SolarPanelNode) => () =>
      (useScene.getState().nodes[panel.id] as SolarPanelNode)[key]

    for (const [label, key] of [
      ['Rows', 'rows'],
      ['Columns', 'columns'],
      ['Gap x', 'gapX'],
      ['Gap y', 'gapY'],
      ['Panel width', 'panelWidth'],
      ['Panel height', 'panelHeight'],
      ['Frame thickness', 'frameThickness'],
      ['Frame depth', 'frameDepth'],
      ['Tilt angle', 'tiltAngle'],
      ['Standoff height', 'standoffHeight'],
    ] as const) {
      await assertDragCommitsInOneUndoStep(panel.id, label, read(key))
    }
  })
})
