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
  SKYLIGHT_TYPE_PRESETS,
  SkylightNode,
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
import { skylightDefinition } from './definition'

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
    skylightDefinition,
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

function seedSkylight(overrides: Partial<SkylightNode> = {}) {
  const building = BuildingNode.parse({ id: 'building_skylight', children: [] })
  const level = LevelNode.parse({
    id: 'level_skylight',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const roof = RoofNode.parse({ id: 'roof_skylight', parentId: level.id, children: [] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_skylight',
    parentId: roof.id,
    width: 6,
    depth: 4,
    wallHeight: 3,
    roofHeight: 2,
    children: [],
  })
  const skylight = SkylightNode.parse({
    id: 'skylight_test',
    parentId: segment.id,
    roofSegmentId: segment.id,
    skylightType: 'flat',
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
        { node: skylight, parentId: segment.id },
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: [skylight.id],
    selectedSubId: null,
  })
  clearSceneHistory()
  return { segment, skylight }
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

describe('skylight generated inspector', () => {
  test('uses generated preset field with 0 custom rows, omits world position/rotation (Q5), and converts openingAngle deg/rad', async () => {
    expect(skylightDefinition.parametrics?.customPanel).toBeUndefined()
    const fields = skylightDefinition.parametrics?.groups.flatMap((g) => g.fields) ?? []
    expect(fields.filter((f) => f.kind === 'custom')).toHaveLength(0)
    expect(fields.filter((f) => f.kind === 'preset')).toHaveLength(1)

    const { skylight } = seedSkylight({ skylightType: 'flat' })
    await renderInspector(skylight.id)

    // No world-position or rotation sliders (Q5)
    expect(container.querySelector('button[aria-label="Edit X"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Z"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Rotation"]')).toBeNull()

    // Hovering type preset cards writes nothing to the store
    const typeRadios = [
      ...container.querySelectorAll('[data-preset-field="skylightType"] button[role="radio"]'),
    ] as HTMLButtonElement[]
    expect(typeRadios).toHaveLength(5)
    let hoverWrites = 0
    const stopHoverWatch = useScene.subscribe(() => hoverWrites++)
    await act(async () => {
      for (const radio of typeRadios) {
        radio.dispatchEvent(new dom.PointerEvent('pointerenter', { bubbles: false }) as never)
        radio.dispatchEvent(new dom.PointerEvent('pointermove', { bubbles: true }) as never)
        radio.dispatchEvent(new dom.MouseEvent('mouseenter', { bubbles: false }) as never)
      }
    })
    stopHoverWatch()
    expect(hoverWrites).toBe(0)

    // Type gallery writes full preset in 1 undo step
    clearSceneHistory()
    const openingCard = container.querySelector(
      'button[data-preset-id="opening"]',
    ) as HTMLButtonElement | null
    expect(openingCard).not.toBeNull()
    await act(async () => openingCard!.click())
    const afterOpening = useScene.getState().nodes[skylight.id] as SkylightNode
    expect(afterOpening.skylightType).toBe('opening')
    expect(afterOpening.openingAngle).toBeCloseTo(SKYLIGHT_TYPE_PRESETS.opening.openingAngle, 5)
    expect(afterOpening.operationState).toBe(SKYLIGHT_TYPE_PRESETS.opening.operationState)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(openingCard!.getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()

    // Opening angle displays degrees and stores radians (clamped to 80°) and preserves the selected Type
    await editSlider('Opening angle', '45')
    expect((useScene.getState().nodes[skylight.id] as SkylightNode).openingAngle).toBeCloseTo(
      Math.PI / 4,
      5,
    )
    expect(container.querySelector('button[aria-label="Edit Opening angle"]')?.textContent).toBe(
      '45°',
    )
    expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()
    expect(openingCard!.getAttribute('aria-checked')).toBe('true')
    await editSlider('Opening angle', '120')
    expect((useScene.getState().nodes[skylight.id] as SkylightNode).openingAngle).toBeCloseTo(
      (80 * Math.PI) / 180,
      5,
    )

    // Lantern and sliding type-specific rows switch cleanly (and via keyboard ArrowRight)
    const lanternCard = container.querySelector(
      'button[data-preset-id="lantern"]',
    ) as HTMLButtonElement
    await act(async () => lanternCard.click())
    expect(container.querySelector('button[aria-label="Edit Lantern height"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="Edit Opening angle"]')).toBeNull()

    clearSceneHistory()
    lanternCard.focus()
    await act(async () => {
      lanternCard.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'End', bubbles: true }) as never,
      )
    })
    expect((useScene.getState().nodes[skylight.id] as SkylightNode).skylightType).toBe('sliding')
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(container.querySelector('button[aria-label="Edit Track width"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="Edit Lantern height"]')).toBeNull()
  })

  test('every slider drag previews without store writes and commits in one undo step', async () => {
    const { skylight } = seedSkylight({
      skylightType: 'opening',
      openingAngle: Math.PI / 8,
      operationState: 0.5,
      motorHousing: true,
      curb: true,
    })
    await renderInspector(skylight.id)
    const read = (key: keyof SkylightNode) => () =>
      (useScene.getState().nodes[skylight.id] as SkylightNode)[key]

    for (const [label, key] of [
      ['Glass thickness', 'glassThickness'],
      ['Operation state', 'operationState'],
      ['Opening angle', 'openingAngle'],
      ['Motor housing size', 'motorHousingSize'],
      ['Width', 'width'],
      ['Height', 'height'],
      ['Frame thickness', 'frameThickness'],
      ['Frame depth', 'frameDepth'],
      ['Cutout offset', 'cutoutOffset'],
      ['Curb height', 'curbHeight'],
    ] as const) {
      await assertDragCommitsInOneUndoStep(skylight.id, label, read(key))
    }
  })
})
