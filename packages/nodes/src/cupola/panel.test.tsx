import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNodeId,
  BuildingNode,
  CupolaNode,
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
import { cupolaDefinition } from './definition'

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
    cupolaDefinition,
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

function seedCupola(overrides: Partial<CupolaNode> = {}) {
  const building = BuildingNode.parse({ id: 'building_cupola', children: [] })
  const level = LevelNode.parse({
    id: 'level_cupola',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const roof = RoofNode.parse({ id: 'roof_cupola', parentId: level.id, children: [] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_cupola',
    parentId: roof.id,
    width: 6,
    depth: 4,
    wallHeight: 3,
    pitch: 45,
    children: [],
  })
  const cupola = CupolaNode.parse({
    id: 'cupola_test',
    parentId: segment.id,
    roofSegmentId: segment.id,
    roofStyle: 'dome',
    finial: true,
    width: 0.8,
    depth: 0.8,
    height: 1.0,
    position: [0, 3.5, 0],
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
        { node: cupola, parentId: segment.id },
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: [cupola.id],
    selectedSubId: null,
  })
  clearSceneHistory()
  return { segment, cupola }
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

describe('cupola generated inspector', () => {
  test('leaves customInspector with 0 custom rows and renders finial as a boolean toggle', async () => {
    expect(cupolaDefinition.parametrics?.customPanel).toBeUndefined()
    const fields = cupolaDefinition.parametrics?.groups.flatMap((g) => g.fields) ?? []
    expect(fields.filter((f) => f.kind === 'custom')).toHaveLength(0)
    expect(fields.find((f) => f.key === 'finial')?.kind).toBe('boolean')

    const { cupola } = seedCupola()
    await renderInspector(cupola.id)
    const finialToggle = [...container.querySelectorAll('div')].find(
      (el) => el.textContent?.trim() === 'Finial' && el.classList.contains('cursor-pointer'),
    ) as HTMLElement | null
    expect(finialToggle).not.toBeNull()
    await act(async () => finialToggle!.click())
    expect((useScene.getState().nodes[cupola.id] as CupolaNode).finial).toBe(false)
  })

  test('every slider drag previews without store writes and commits in one undo step', async () => {
    const { cupola } = seedCupola()
    await renderInspector(cupola.id)
    const read = (key: keyof CupolaNode) => () =>
      (useScene.getState().nodes[cupola.id] as CupolaNode)[key]

    for (const [label, key] of [
      ['Width', 'width'],
      ['Depth', 'depth'],
      ['Height', 'height'],
      ['X', 'position'],
      ['Y', 'position'],
      ['Z', 'position'],
      ['Rotation', 'rotation'],
    ] as const) {
      await assertDragCommitsInOneUndoStep(cupola.id, label, read(key))
    }
  })

  test('bound Y edit inverts offset surface pose and ridge crossing rebinds face and rotation', async () => {
    const { cupola } = seedCupola({
      surfaceBinding: {
        target: 'rseg_cupola',
        feature: 'slope:front',
        u: 0,
        v: 1,
        offset: 0,
        pose: 'normal',
      },
      surfaceRotation: 0,
      position: [0, 4, 1],
      rotation: 0,
    })
    await renderInspector(cupola.id)

    await editSlider('Y', '5')
    const afterY = useScene.getState().nodes[cupola.id] as CupolaNode
    expect(afterY.position[0]).toBeCloseTo(0, 4)
    expect(afterY.position[1]).toBeCloseTo(5, 4)
    expect(afterY.position[2]).toBeCloseTo(1, 4)
    expect(afterY.surfaceBinding?.offset).toBeCloseTo(Math.SQRT1_2, 4)

    await editSlider('X', '1')
    const afterX = useScene.getState().nodes[cupola.id] as CupolaNode
    expect(afterX.position[0]).toBeCloseTo(1, 4)
    expect(afterX.position[1]).toBeCloseTo(5, 4)
    expect(afterX.position[2]).toBeCloseTo(1, 4)

    await editSlider('Y', '4')
    await editSlider('Z', '-1')
    const afterRidge = useScene.getState().nodes[cupola.id] as CupolaNode
    expect(afterRidge.surfaceBinding?.feature).toBe('slope:back')
    expect(afterRidge.position[1]).toBeCloseTo(4, 4)
    expect(afterRidge.position[2]).toBeCloseTo(-1, 4)
    expect(Math.abs(afterRidge.rotation)).toBeCloseTo(Math.PI, 4)
  })
})
