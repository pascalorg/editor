import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNodeId,
  BuildingNode,
  ChimneyNode,
  clearSceneHistory,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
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
import { chimneyDefinition } from './definition'
import { chimneyPresets } from './presets'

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
    chimneyDefinition,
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

function seedChimney(overrides: Partial<ChimneyNode> = {}) {
  const building = BuildingNode.parse({ id: 'building_chimney', children: [] })
  const level = LevelNode.parse({
    id: 'level_chimney',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const roof = RoofNode.parse({ id: 'roof_chimney', parentId: level.id, children: [] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_chimney',
    parentId: roof.id,
    width: 6,
    depth: 4,
    wallHeight: 3,
    roofHeight: 2,
    children: [],
  })
  const chimney = ChimneyNode.parse({
    id: 'chimney_test',
    parentId: segment.id,
    roofSegmentId: segment.id,
    width: 0.6,
    depth: 0.6,
    heightAboveRidge: 1.0,
    position: [0, 0, 0],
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
        { node: chimney, parentId: segment.id },
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: [chimney.id],
    selectedSubId: null,
  })
  clearSceneHistory()
  return { segment, chimney }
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

async function expandSection(title: string) {
  const section = container.querySelector(`[data-panel-section="${title}"]`)
  expect(section, `Expected section "${title}"`).not.toBeNull()
  if (!section!.querySelector('[data-panel-section-body]')) {
    const toggle = section!.querySelector('button') as HTMLButtonElement
    await act(async () => toggle.click())
  }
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

describe('chimney generated inspector', () => {
  test('uses generated preset field with 0 custom rows, omits world position/rotation (Q5), and uses groups', async () => {
    expect(chimneyDefinition.parametrics?.customPanel).toBeUndefined()
    const fields = chimneyDefinition.parametrics?.groups.flatMap((g) => g.fields) ?? []
    expect(fields.filter((f) => f.kind === 'custom')).toHaveLength(0)
    expect(fields.filter((f) => f.kind === 'preset')).toHaveLength(1)
    expect(chimneyDefinition.parametrics?.groups.map((g) => g.label)).toEqual([
      'Style',
      'Footprint',
      'Height',
      'Cap',
      'Flues',
      'Shoulder',
      'Bands',
      'Cricket',
      'Panels',
    ])

    const { chimney } = seedChimney({ width: 0.6, depth: 0.5, panelStyle: 'rectangular' })
    await renderInspector(chimney.id)

    // No world-position or rotation sliders (Q5)
    expect(container.querySelector('button[aria-label="Edit X"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Z"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Rotation"]')).toBeNull()

    // Hovering style preset buttons writes nothing to the store
    const styleRadios = [
      ...container.querySelectorAll('[data-preset-field="stylePreset"] button[role="radio"]'),
    ] as HTMLButtonElement[]
    expect(styleRadios).toHaveLength(3)
    let hoverWrites = 0
    const stopHoverWatch = useScene.subscribe(() => hoverWrites++)
    await act(async () => {
      for (const radio of styleRadios) {
        radio.dispatchEvent(new dom.PointerEvent('pointerenter', { bubbles: false }) as never)
        radio.dispatchEvent(new dom.PointerEvent('pointermove', { bubbles: true }) as never)
        radio.dispatchEvent(new dom.MouseEvent('mouseenter', { bubbles: false }) as never)
      }
    })
    stopHoverWatch()
    expect(hoverWrites).toBe(0)

    // Style preset applies preset in 1 undo step and marks active radio
    clearSceneHistory()
    const modernBtn = container.querySelector(
      'button[data-preset-id="modern"]',
    ) as HTMLButtonElement | null
    expect(modernBtn).not.toBeNull()
    await act(async () => modernBtn!.click())
    const afterPreset = useScene.getState().nodes[chimney.id] as ChimneyNode
    expect(afterPreset.panelStyle).toBe(chimneyPresets.modern.panelStyle)
    expect(afterPreset.capShape).toBe(chimneyPresets.modern.capShape)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(modernBtn!.getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()

    // Keyboard ArrowRight switches to Round in 1 undo step, ArrowLeft returns to Modern
    clearSceneHistory()
    modernBtn!.focus()
    await act(async () => {
      modernBtn!.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }) as never,
      )
    })
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).bodyShape).toBe('round')
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    const roundBtn = container.querySelector('button[data-preset-id="round"]') as HTMLButtonElement
    await act(async () => {
      roundBtn.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }) as never,
      )
    })
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).panelStyle).toBe('rectangular')

    // Dynamic bounds: cornerBevel max = min(0.6, 0.5)/2 - 0.005 = 0.245
    await editSlider('Corner bevel', '1')
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).cornerBevel).toBeCloseTo(0.245, 5)
    // Editing a preset-owned field shows Custom
    expect(container.querySelector('[data-preset-status="custom"]')?.textContent?.trim()).toBe(
      'Custom',
    )

    // Dynamic bounds: flueDiameter max = max(0.4, width=0.6) = 0.6
    await editSlider('Flue diameter', '2')
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).flueDiameter).toBeCloseTo(0.6, 5)

    // Dynamic bounds: flueWallThickness max = max(0.1, flueDiameter/2 - 0.01) = 0.29
    await editSlider('Flue wall thickness', '1')
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).flueWallThickness).toBeCloseTo(
      0.29,
      5,
    )

    // Dynamic bounds: panelMargin max = max(0.5, width/2 - 0.05) = 0.5
    await expandSection('Panels')
    await editSlider('Panel margin', '2')
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).panelMargin).toBeCloseTo(0.5, 5)

    // Cap shape 'none' derives cap: false
    const capSection = container.querySelector('[data-panel-section="Cap"]')!
    const noneBtn = [...capSection.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'None',
    )
    expect(noneBtn).toBeDefined()
    await act(async () => noneBtn!.click())
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).cap).toBe(false)
  })

  test('heightAboveRidge preserves centimetre precision when displaying, typing, and dragging', async () => {
    const { chimney } = seedChimney({ heightAboveRidge: 0.25 })
    await renderInspector(chimney.id)

    const heightBtn = container.querySelector(
      'button[aria-label="Edit Height above ridge"]',
    ) as HTMLButtonElement | null
    expect(heightBtn).not.toBeNull()
    expect(heightBtn!.textContent).toContain('0.25')

    clearSceneHistory()
    await editSlider('Height above ridge', '1.37')
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).heightAboveRidge).toBeCloseTo(
      1.37,
      5,
    )
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    await editSlider('Height above ridge', '0.25')
    expect((useScene.getState().nodes[chimney.id] as ChimneyNode).heightAboveRidge).toBeCloseTo(
      0.25,
      5,
    )

    await assertDragCommitsInOneUndoStep(
      chimney.id,
      'Height above ridge',
      () => (useScene.getState().nodes[chimney.id] as ChimneyNode).heightAboveRidge,
    )
  })

  test('every slider drag previews without store writes and commits in one undo step', async () => {
    const { chimney } = seedChimney({
      flueCount: 2,
      flueSpacing: 0.5,
      shoulderStyle: 'tapered',
      bandStyle: 'single',
      cricketStyle: 'simple',
      panelStyle: 'rectangular',
    })
    await renderInspector(chimney.id)
    for (const section of ['Shoulder', 'Bands', 'Cricket', 'Panels']) {
      await expandSection(section)
    }

    const read = (key: keyof ChimneyNode) => () =>
      (useScene.getState().nodes[chimney.id] as ChimneyNode)[key]

    for (const [label, key] of [
      ['Width', 'width'],
      ['Depth', 'depth'],
      ['Body hollow depth', 'bodyHollowDepth'],
      ['Body hollow margin', 'bodyHollowMargin'],
      ['Corner bevel', 'cornerBevel'],
      ['Height above ridge', 'heightAboveRidge'],
      ['Cutout offset', 'cutoutOffset'],
      ['Cap overhang', 'capOverhang'],
      ['Cap thickness', 'capThickness'],
      ['Flue count', 'flueCount'],
      ['Flue diameter', 'flueDiameter'],
      ['Flue height', 'flueHeight'],
      ['Flue spacing', 'flueSpacing'],
      ['Flue wall thickness', 'flueWallThickness'],
      ['Shoulder height', 'shoulderHeight'],
      ['Shoulder extent', 'shoulderExtent'],
      ['Band height', 'bandHeight'],
      ['Band extent', 'bandExtent'],
      ['Band offset', 'bandOffset'],
      ['Cricket length', 'cricketLength'],
      ['Cricket height', 'cricketHeight'],
      ['Panel depth', 'panelDepth'],
      ['Panel height', 'panelHeight'],
      ['Panel offset top', 'panelOffsetTop'],
      ['Panel margin', 'panelMargin'],
    ] as const) {
      await assertDragCommitsInOneUndoStep(chimney.id, label, read(key))
    }
  })
})
