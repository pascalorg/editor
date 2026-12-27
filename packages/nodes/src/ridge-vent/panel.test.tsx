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
  RidgeVentNode,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  roofLineCoordinates,
  roofSurfaceLines,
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
import { ridgeVentDefinition } from './definition'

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
    ridgeVentDefinition,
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

function seedRidgeVent(
  overrides: Partial<RidgeVentNode> = {},
  segmentOverrides: Partial<RoofSegmentNode> = {},
) {
  const building = BuildingNode.parse({ id: 'building_rvent', children: [] })
  const level = LevelNode.parse({
    id: 'level_rvent',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const roof = RoofNode.parse({ id: 'roof_rvent', parentId: level.id, children: [] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_rvent',
    parentId: roof.id,
    width: 6,
    depth: 4,
    wallHeight: 3,
    roofHeight: 2,
    children: [],
    ...segmentOverrides,
  })
  const vent = RidgeVentNode.parse({
    id: 'rvent_test',
    parentId: segment.id,
    roofSegmentId: segment.id,
    style: 'standard',
    endCaps: true,
    length: 2.0,
    width: 0.3,
    height: 0.1,
    position: [0, 5, 0],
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
        { node: vent, parentId: segment.id },
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: [vent.id],
    selectedSubId: null,
  })
  clearSceneHistory()
  return { segment, vent }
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

describe('ridge-vent generated inspector', () => {
  test('leaves customInspector with 0 custom rows and omits X/Y/Z/rotation rows (Q5)', async () => {
    expect(ridgeVentDefinition.parametrics?.customPanel).toBeUndefined()
    const fields = ridgeVentDefinition.parametrics?.groups.flatMap((g) => g.fields) ?? []
    expect(fields.filter((f) => f.kind === 'custom')).toHaveLength(0)
    expect(fields.map((f) => f.key)).toEqual(['style', 'endCaps', 'length', 'width', 'height'])

    const { vent } = seedRidgeVent()
    await renderInspector(vent.id)
    expect(container.querySelector('button[aria-label="Edit X"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Y"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Z"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Rotation"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Length"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="Edit Width"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="Edit Height"]')).not.toBeNull()
  })

  test('every slider drag previews without store writes and commits in one undo step', async () => {
    const { vent } = seedRidgeVent()
    await renderInspector(vent.id)
    const read = (key: keyof RidgeVentNode) => () =>
      (useScene.getState().nodes[vent.id] as RidgeVentNode)[key]

    for (const [label, key] of [
      ['Length', 'length'],
      ['Width', 'width'],
      ['Height', 'height'],
    ] as const) {
      await assertDragCommitsInOneUndoStep(vent.id, label, read(key))
    }
  })

  test('bound ridge-vent renders a generated distance-along-ridge row with line bounds, live preview, and one-undo commit', async () => {
    const { segment, vent } = seedRidgeVent({
      surfaceBinding: {
        target: 'rseg_rvent',
        feature: 'ridge:main',
        u: 2,
        v: 0,
        offset: 0,
        pose: 'vertical',
      },
    })
    const line = roofSurfaceLines(segment).find((l) => l.feature === 'ridge:main')!
    const lineInfo = roofLineCoordinates(line, [0, 0, 0])
    await renderInspector(vent.id)

    // Still 0 custom rows and no X/Y/Z/rotation controls
    const fields = ridgeVentDefinition.parametrics?.groups.flatMap((g) => g.fields) ?? []
    expect(fields.filter((f) => f.kind === 'custom')).toHaveLength(0)
    expect(container.querySelector('button[aria-label="Edit X"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Y"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Z"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Rotation"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Distance along ridge"]')).not.toBeNull()

    // Typing a distance updates binding.u and resolves position along the ridge line
    clearSceneHistory()
    await editSlider('Distance along ridge', '4.25')
    const afterTyped = useScene.getState().nodes[vent.id] as RidgeVentNode
    expect(afterTyped.surfaceBinding?.u).toBeCloseTo(4.25, 4)
    expect(afterTyped.position[0]).toBeCloseTo(line.start[0] + 4.25 * lineInfo.dx, 4)
    expect(afterTyped.position[2]).toBeCloseTo(line.start[1] + 4.25 * lineInfo.dz, 4)
    expect(afterTyped.rotation).toBeCloseTo(line.rotation, 4)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Line bounds clamp below 0 and above line length
    await editSlider('Distance along ridge', '999')
    expect((useScene.getState().nodes[vent.id] as RidgeVentNode).surfaceBinding?.u).toBeCloseTo(
      lineInfo.length,
      2,
    )
    await editSlider('Distance along ridge', '-5')
    expect((useScene.getState().nodes[vent.id] as RidgeVentNode).surfaceBinding?.u).toBeCloseTo(
      0,
      4,
    )

    // Dragging previews resolved position with zero store writes and commits in one undo step
    await editSlider('Distance along ridge', '2')
    clearSceneHistory()
    const button = container.querySelector(
      'button[aria-label="Edit Distance along ridge"]',
    ) as HTMLButtonElement
    const handle = button.closest('.group')!.querySelector('.cursor-ew-resize') as HTMLElement
    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    await act(async () => {
      handle.dispatchEvent(
        new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }) as never,
      )
      // deltaX = 40 => 10 steps * 0.05m = +0.5m => u = 2.5
      handle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 140, pointerId: 1, bubbles: true }) as never,
      )
    })
    expect(storeWrites).toBe(0)
    const preview = useLiveNodeOverrides.getState().get(vent.id) as
      | Partial<RidgeVentNode>
      | undefined
    expect(preview?.surfaceBinding?.u).toBeCloseTo(2.5, 4)
    expect(preview?.position?.[0]).toBeCloseTo(line.start[0] + 2.5 * lineInfo.dx, 4)
    expect(preview?.position?.[2]).toBeCloseTo(line.start[1] + 2.5 * lineInfo.dz, 4)
    await act(async () => {
      handle.dispatchEvent(
        new dom.PointerEvent('pointerup', { clientX: 140, pointerId: 1, bubbles: true }) as never,
      )
    })
    stop()
    const committed = useScene.getState().nodes[vent.id] as RidgeVentNode
    expect(committed.surfaceBinding?.u).toBeCloseTo(2.5, 4)
    expect(committed.position[0]).toBeCloseTo(preview!.position![0], 4)
    expect(committed.position[2]).toBeCloseTo(preview!.position![2], 4)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    await act(async () => {
      useScene.temporal.getState().undo()
    })
    const undone = useScene.getState().nodes[vent.id] as RidgeVentNode
    expect(undone.surfaceBinding?.u).toBeCloseTo(2, 4)
    expect(undone.position[0]).toBeCloseTo(line.start[0] + 2 * lineInfo.dx, 4)
  })
})
