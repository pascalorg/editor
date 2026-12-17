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
  registerNode,
  SpawnNode,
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
import { spawnDefinition } from './definition'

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
  for (const def of [buildingDefinition, levelDefinition, spawnDefinition]) {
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

function seedSpawn(overrides: Partial<SpawnNode> = {}) {
  const building = BuildingNode.parse({ id: 'building_spawn', children: [] })
  const level = LevelNode.parse({
    id: 'level_spawn',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const spawn = SpawnNode.parse({
    id: 'spawn_test',
    parentId: level.id,
    position: [1, 0, 2],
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
        { node: spawn, parentId: level.id },
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: [spawn.id],
    selectedSubId: null,
  })
  clearSceneHistory()
  return { level, spawn }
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

describe('spawn generated inspector', () => {
  test('leaves customInspector with 0 custom rows, plain unbounded position fields, and degree rotation (Q5)', async () => {
    expect(spawnDefinition.parametrics?.customPanel).toBeUndefined()
    const fields = spawnDefinition.parametrics?.groups.flatMap((g) => g.fields) ?? []
    expect(fields.filter((f) => f.kind === 'custom')).toHaveLength(0)

    const { spawn } = seedSpawn({ position: [1, 0, 2], rotation: 0 })
    await renderInspector(spawn.id)

    // Plain position fields accept values far beyond the old ±2 m sliding window
    await editSlider('X', '50')
    expect((useScene.getState().nodes[spawn.id] as SpawnNode).position[0]).toBeCloseTo(50, 5)
    await editSlider('Y', '12')
    expect((useScene.getState().nodes[spawn.id] as SpawnNode).position[1]).toBeCloseTo(12, 5)
    await editSlider('Z', '-30')
    expect((useScene.getState().nodes[spawn.id] as SpawnNode).position[2]).toBeCloseTo(-30, 5)

    // Rotation shows degrees and stores radians
    await editSlider('Rotation', '90')
    expect((useScene.getState().nodes[spawn.id] as SpawnNode).rotation).toBeCloseTo(Math.PI / 2, 5)
    expect(container.querySelector('button[aria-label="Edit Rotation"]')?.textContent).toBe('90°')
  })

  test('Escape cancels an in-progress slider drag with 0 store writes and 0 undo steps', async () => {
    const { spawn } = seedSpawn({ position: [1, 0, 2] })
    await renderInspector(spawn.id)
    clearSceneHistory()

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    const xBtn = container.querySelector('button[aria-label="Edit X"]') as HTMLButtonElement
    const handle = xBtn.closest('.group')?.querySelector('.cursor-ew-resize') as HTMLElement

    await act(async () => {
      handle.dispatchEvent(
        new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }) as never,
      )
      handle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 124, pointerId: 1, bubbles: true }) as never,
      )
    })
    expect(storeWrites).toBe(0)
    expect(useLiveNodeOverrides.getState().get(spawn.id)).toBeDefined()

    await act(async () => {
      window.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never,
      )
    })
    stop()

    expect(storeWrites).toBe(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useLiveNodeOverrides.getState().get(spawn.id)).toBeUndefined()
    expect((useScene.getState().nodes[spawn.id] as SpawnNode).position).toEqual([1, 0, 2])
  })

  test('every slider drag previews without store writes and commits in one undo step', async () => {
    const { spawn } = seedSpawn()
    await renderInspector(spawn.id)
    const read = (key: keyof SpawnNode) => () =>
      (useScene.getState().nodes[spawn.id] as SpawnNode)[key]

    for (const [label, key] of [
      ['X', 'position'],
      ['Y', 'position'],
      ['Z', 'position'],
      ['Rotation', 'rotation'],
    ] as const) {
      await assertDragCommitsInOneUndoStep(spawn.id, label, read(key))
    }
  })
})
