import { isNativeWall } from '@pascal-app/core'
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNode,
  type AnyNodeId,
  BaseNode,
  Binding,
  BuildingNode,
  ColumnNode,
  clearSceneHistory,
  ElementNode,
  getNodeIntentHeightRange,
  LevelNode,
  nodeRegistry,
  nodeType,
  objectId,
  PlanBinding,
  registerNode,
  StructuralGridNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { describeZoneOutline } from '@pascal-app/viewer/ui'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { z } from 'zod'
import { endFloorEdit } from '../../../lib/floor-edit-session'
import { cancelGestures, hasLiveGestures } from '../../../lib/gesture-lifecycle'
import { useInspectorExpanded } from '../../../lib/inspector-expanded'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import { IntentActiveBindingsSection } from './intent-binding-controls'
import { InspectedNodesContext } from './panel-wrapper'
import { ParametricInspector } from './parametric-inspector'
import { RoomOpeningsField } from './room-openings-field'
import { OpenRoomPanel, RoomPanel } from './room-panel'

let dom: Window
let root: Root
let container: HTMLElement
let restore: () => Promise<void>

const HostedPanelSchema = BaseNode.extend({
  id: objectId('hosted-panel'),
  type: nodeType('hosted-panel'),
  width: z.number().default(1),
  rotation: z.number().default(0),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
})

const BoundFixtureSchema = BaseNode.extend({
  id: objectId('bound-fixture'),
  type: nodeType('bound-fixture'),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  rotation: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  height: z.number().default(2.4),
  base: Binding.optional(),
  top: Binding.optional(),
  planBinding: PlanBinding.optional(),
})

function wallSpan(host: AnyNode | null): number {
  if (!host || !isNativeWall(host)) return 10
  return Math.hypot(host.end[0] - host.start[0], host.end[1] - host.start[1])
}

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

  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)

  restore = async () => {
    cancelGestures('unmount')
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

  nodeRegistry._reset()
  registerNode({
    kind: 'building',
    schemaVersion: 1,
    schema: BuildingNode,
    category: 'structure',
    defaults: () => ({ object: 'node', parentId: null, visible: true, metadata: {}, children: [] }),
    capabilities: { selectable: false, deletable: false, duplicable: false },
    presentation: { label: 'Building' },
    parametrics: { groups: [] },
  } as never)
  registerNode({
    kind: 'level',
    schemaVersion: 1,
    schema: LevelNode,
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      level: 0,
      children: [],
    }),
    capabilities: { selectable: false, deletable: true, duplicable: false },
    presentation: { label: 'Level' },
    parametrics: { groups: [] },
  } as never)
  registerNode({
    kind: 'wall',
    elementBase: true, schemaVersion: 13,
    schema: WallNode,
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      start: [0, 0],
      end: [4, 0],
      children: [],
    }),
    capabilities: { selectable: true, deletable: true, movable: { axes: ['x', 'z'], snapToGrid: true } },
    presentation: { label: 'Wall' },
    parametrics: { groups: [] },
  } as never)
  registerNode({
    kind: 'column',
    elementBase: true,
    schemaVersion: 4,
    schema: ColumnNode,
    intent: { plan: true },
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      position: [0, 0, 0],
    }),
    capabilities: { selectable: true, deletable: true, movable: { axes: ['x', 'z'], snapToGrid: true } },
    presentation: { label: 'Column' },
    parametrics: { groups: [] },
  } as never)
  registerNode({
    kind: 'element',
    schemaVersion: 1,
    schema: ElementNode,
    intent: { top: true, base: true, plan: true },
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      position: [0, 0, 0],
    }),
    capabilities: { selectable: true, deletable: true, movable: { axes: ['x', 'z'], snapToGrid: true } },
    presentation: { label: 'Element' },
    parametrics: {
      groups: [
        {
          label: 'Dimensions',
          fields: [{ key: 'height', kind: 'number', unit: 'm', min: 0.1, max: 20, step: 0.1 }],
        },
      ],
    },
  } as never)
  registerNode({
    kind: 'structural-grid',
    schemaVersion: 1,
    schema: StructuralGridNode,
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      label: 'A',
      start: [0, 0],
      end: [0, 10],
    }),
    capabilities: { selectable: true, deletable: true },
    presentation: { label: 'Grid axis' },
    parametrics: { groups: [] },
  } as never)
  registerNode({
    kind: 'hosted-panel',
    schemaVersion: 1,
    schema: HostedPanelSchema,
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      width: 1,
      rotation: 0,
      position: [0, 0, 0],
    }),
    capabilities: {
      selectable: true,
      deletable: true,
      duplicable: true,
      movable: { axes: ['x', 'z'], snapToGrid: true },
    },
    presentation: { label: 'Hosted panel' },
    parametrics: {
      groups: [
        {
          label: 'Dimensions',
          fields: [
            {
              key: 'width',
              kind: 'number',
              unit: 'm',
              min: 0.2,
              max: 10,
              bounds: (node: z.infer<typeof HostedPanelSchema>, host: AnyNode | null) => ({
                min: node.position[0] > 0 ? node.position[0] * 0.1 : undefined,
                max: wallSpan(host),
              }),
              step: 0.1,
            },
            {
              key: 'rotation',
              kind: 'number',
              unit: 'rad',
              min: -Math.PI,
              max: Math.PI,
              step: Math.PI / 12,
            },
            {
              key: 'position',
              kind: 'vec3',
            },
          ],
        },
      ],
    },
  } as never)
  registerNode({
    kind: 'bound-fixture',
    schemaVersion: 1,
    schema: BoundFixtureSchema,
    intent: { top: true, base: true, plan: true },
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      height: 2.4,
    }),
    capabilities: {
      selectable: true,
      deletable: true,
      duplicable: true,
      movable: { axes: ['x', 'z'], snapToGrid: true },
    },
    presentation: { label: 'Bound fixture' },
    parametrics: {
      groups: [
        {
          label: 'Dimensions',
          fields: [
            {
              key: 'height',
              kind: 'number',
              unit: 'm',
              min: 0.1,
              max: 20,
              bounds: (_node: z.infer<typeof BoundFixtureSchema>, host: AnyNode | null) => ({
                max:
                  host && host.type === 'level' && typeof host.height === 'number'
                    ? host.height + 1
                    : undefined,
              }),
              step: 0.1,
            },
          ],
        },
      ],
    },
  } as never)
})

afterEach(async () => restore())

function seedScene() {
  const building = BuildingNode.parse({ id: 'building_s6b2', children: [] })
  const level1 = LevelNode.parse({
    id: 'level_s6b2_1',
    parentId: building.id,
    level: 0,
    height: 3,
    name: 'Level 1',
    children: [],
  })
  const level2 = LevelNode.parse({
    id: 'level_s6b2_2',
    parentId: building.id,
    level: 1,
    height: 3,
    name: 'Level 2',
    children: [],
  })
  const axisA = StructuralGridNode.parse({
    id: 'structural-grid_s6b2_a',
    parentId: building.id,
    label: 'A',
    start: [2, 0],
    end: [2, 10],
  })
  const axis1 = StructuralGridNode.parse({
    id: 'structural-grid_s6b2_1',
    parentId: building.id,
    label: '1',
    start: [0, 4],
    end: [10, 4],
  })
  const wall = WallNode.parse({
    id: 'wall_s6b2',
    parentId: level1.id,
    start: [0, 0],
    end: [4, 0],
    children: [],
  })
  const panel = HostedPanelSchema.parse({
    id: 'hosted-panel_s6b2',
    parentId: wall.id,
    width: 1.5,
    rotation: Math.PI / 2,
    position: [0, 0, 0],
  })
  const element = ElementNode.parse({
    id: 'element_s6b2',
    parentId: level1.id,
    containedIn: level1.id,
    bimClass: 'building-element-proxy',
    position: [2, 0.2, 4],
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    params: { width: 1, depth: 1, height: 2 },
    base: { target: level1.id, feature: 'elevation', offset: 0.2 },
    planBinding: {
      primary: { target: axisA.id, feature: 'axis', offset: 0 },
      secondary: { target: axis1.id, feature: 'axis', offset: 0 },
    },
  })
  const col = ColumnNode.parse({
    id: 'column_s6b2',
    parentId: level1.id,
    position: [2, 0, 3],
    planBinding: {
      primary: { target: axisA.id, feature: 'axis', offset: 0 },
      along: 3,
    },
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
        { node: level1, parentId: building.id },
        { node: level2, parentId: building.id },
        { node: axisA, parentId: building.id },
        { node: axis1, parentId: building.id },
        { node: wall, parentId: level1.id },
        { node: panel as unknown as AnyNode, parentId: wall.id },
        { node: element, parentId: level1.id },
        { node: col, parentId: level1.id },
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level1.id,
    selectedIds: [],
    selectedSubId: null,
  })
  useEditor.setState({ mode: 'select', tool: null } as never)
  useEditor.getState().setMovingNode(null)
  clearSceneHistory()
  return { building, level1, level2, axisA, axis1, wall, panel, element, col }
}

async function editSlider(labelText: string, typedValue: string) {
  const button = container.querySelector(
    `button[aria-label="Edit ${labelText}"]`,
  ) as HTMLButtonElement | null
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

function findDragHandleForSlider(labelText: string): HTMLElement {
  const button = container.querySelector(
    `button[aria-label="Edit ${labelText}"]`,
  ) as HTMLButtonElement | null
  expect(button, `Expected slider "${labelText}"`).not.toBeNull()
  const row = button!.closest('.group') as HTMLElement | null
  expect(row).not.toBeNull()
  const handle = row!.querySelector('.cursor-ew-resize') as HTMLElement | null
  expect(handle).not.toBeNull()
  return handle!
}

describe('S6B-2 generated inspector and live binding controls', () => {
  test('host-dependent min/max bounds clamp to the live host and react when the host changes', async () => {
    const f = seedScene()
    useViewer.getState().setSelection({ selectedIds: [f.panel.id as AnyNodeId] })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[f.panel.id as AnyNodeId]}>
          <ParametricInspector nodeId={f.panel.id as AnyNodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    // Host wall is 4 m long -> typing 6 m clamps to 4 m.
    await editSlider('Width', '6')
    expect((useScene.getState().nodes[f.panel.id as AnyNodeId] as { width: number }).width).toBeCloseTo(
      4,
      5,
    )

    // Shorten host wall to 2.5 m -> max bound reacts and typing 3.5 m clamps to 2.5 m.
    await act(async () => {
      useScene.getState().updateNode(f.wall.id, { end: [2.5, 0] })
    })
    await editSlider('Width', '3.5')
    expect((useScene.getState().nodes[f.panel.id as AnyNodeId] as { width: number }).width).toBeCloseTo(
      2.5,
      5,
    )

    // Node-dependent min bound: position[0] = 5 -> min = 0.5 m.
    await act(async () => {
      useScene.getState().updateNode(f.panel.id as AnyNodeId, { position: [5, 0, 0] } as Partial<AnyNode>)
    })
    await editSlider('Width', '0.1')
    expect((useScene.getState().nodes[f.panel.id as AnyNodeId] as { width: number }).width).toBeCloseTo(
      0.5,
      5,
    )

    // When bounds omits `min` (position[0] = 0), static `field.min` (0.2) still applies.
    await act(async () => {
      useScene.getState().updateNode(f.panel.id as AnyNodeId, { position: [0, 0, 0] } as Partial<AnyNode>)
    })
    await editSlider('Width', '0.05')
    expect((useScene.getState().nodes[f.panel.id as AnyNodeId] as { width: number }).width).toBeCloseTo(
      0.2,
      5,
    )

    // `getNodeIntentHeightRange` reads `bounds` and overrides static `max` while keeping static `min`.
    const fixture = BoundFixtureSchema.parse({
      id: 'bound-fixture_range',
      parentId: f.level1.id,
      height: 2.4,
    })
    const range = getNodeIntentHeightRange(fixture as unknown as AnyNode, useScene.getState().nodes)
    expect(range).toEqual({ min: 0.1, max: 4 })
  })

  test('angle units show degrees while storing radians and enforcing radian bounds', async () => {
    const f = seedScene()
    useViewer.getState().setSelection({ selectedIds: [f.panel.id as AnyNodeId] })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[f.panel.id as AnyNodeId]}>
          <ParametricInspector nodeId={f.panel.id as AnyNodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    const rotationButton = container.querySelector(
      'button[aria-label="Edit Rotation"]',
    ) as HTMLButtonElement | null
    expect(rotationButton).not.toBeNull()
    expect(rotationButton?.textContent).toBe('90°')

    // Typing bare degrees stores radians in one undo step.
    clearSceneHistory()
    await editSlider('Rotation', '45')
    expect(
      (useScene.getState().nodes[f.panel.id as AnyNodeId] as { rotation: number }).rotation,
    ).toBeCloseTo(Math.PI / 4, 6)
    expect(container.querySelector('button[aria-label="Edit Rotation"]')?.textContent).toBe('45°')
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Exceeding +180° clamps to +π rad.
    await editSlider('Rotation', '240')
    expect(
      (useScene.getState().nodes[f.panel.id as AnyNodeId] as { rotation: number }).rotation,
    ).toBeCloseTo(Math.PI, 6)
  })

  test('Duplicate and Select parent appear beside Move and Delete and perform their actions', async () => {
    const f = seedScene()
    useViewer.getState().setSelection({ selectedIds: [f.panel.id as AnyNodeId] })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[f.panel.id as AnyNodeId]}>
          <ParametricInspector nodeId={f.panel.id as AnyNodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    const buttons = [...container.querySelectorAll('button')]
    const findButton = (text: string) => buttons.find((b) => b.textContent?.trim() === text)
    expect(findButton('Move hosted panel')).toBeDefined()
    expect(findButton('Duplicate')).toBeDefined()
    expect(findButton('Select parent')).toBeDefined()
    expect(findButton('Delete hosted panel')).toBeDefined()

    // Select parent switches selection to the host wall.
    await act(async () => {
      findButton('Select parent')!.click()
    })
    expect(useViewer.getState().selection.selectedIds).toEqual([f.wall.id])

    // Re-select panel and click Duplicate -> creates copy and hands it to movingNode.
    await act(async () => {
      useViewer.getState().setSelection({ selectedIds: [f.panel.id as AnyNodeId] })
    })
    const duplicateBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Duplicate',
    )
    expect(duplicateBtn).toBeDefined()
    await act(async () => {
      duplicateBtn!.click()
    })
    const scope = useInteractionScope.getState().scope
    expect(scope.kind).toBe('placing')
    expect('node' in scope ? String(scope.node?.type) : undefined).toBe('hosted-panel')
    expect('nodeId' in scope ? scope.nodeId : undefined).not.toBe(f.panel.id)
    const panels = Object.values(useScene.getState().nodes).filter(
      (n) => (n.type as string) === 'hosted-panel',
    )
    expect(panels).toHaveLength(2)
  })

  test('base and plan binding drags preview live without store writes, cancel on Escape, and commit as one undo step', async () => {
    const f = seedScene()
    useViewer.getState().setSelection({ selectedIds: [f.element.id] })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[f.element.id]}>
          <IntentActiveBindingsSection nodeIds={[f.element.id]} />
        </InspectedNodesContext.Provider>,
      )
    })

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)

    // 1. Base offset drag: preview live -> Escape restores with 0 store writes & 0 undo steps.
    const baseHandle = findDragHandleForSlider('Base offset')
    await act(async () => {
      baseHandle.dispatchEvent(
        new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }) as never,
      )
    })
    await act(async () => {
      baseHandle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 116, pointerId: 1, bubbles: true }) as never,
      )
    })
    expect(storeWrites).toBe(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useLiveTransforms.getState().get(f.element.id)?.position[1]).toBeCloseTo(0.4, 5)
    expect(container.querySelector('[data-intent-chip="base"]')?.textContent).toContain('+ 0.40 m')
    expect(hasLiveGestures()).toBe(true)

    await act(async () => {
      window.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never)
    })
    expect(storeWrites).toBe(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useLiveTransforms.getState().get(f.element.id)).toBeUndefined()
    expect(useLiveNodeOverrides.getState().get(f.element.id)).toBeUndefined()
    expect(hasLiveGestures()).toBe(false)

    // 2. Base offset drag -> pointerUp commits as ONE undo step.
    await act(async () => {
      baseHandle.dispatchEvent(
        new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 2, bubbles: true }) as never,
      )
      baseHandle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 108, pointerId: 2, bubbles: true }) as never,
      )
      baseHandle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 120, pointerId: 2, bubbles: true }) as never,
      )
    })
    expect(storeWrites).toBe(0)
    await act(async () => {
      baseHandle.dispatchEvent(
        new dom.PointerEvent('pointerup', { clientX: 120, pointerId: 2, bubbles: true }) as never,
      )
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect((useScene.getState().nodes[f.element.id] as { position: number[] }).position[1]).toBeCloseTo(
      0.45,
      5,
    )
    expect(useLiveTransforms.getState().get(f.element.id)).toBeUndefined()
    await act(async () => {
      useScene.temporal.getState().undo()
    })
    expect((useScene.getState().nodes[f.element.id] as { position: number[] }).position[1]).toBeCloseTo(
      0.2,
      5,
    )

    // 3. Plan binding Axis offset drag -> live transform moves X, commits in ONE undo step.
    clearSceneHistory()
    storeWrites = 0
    const axisHandle = findDragHandleForSlider('Axis offset')
    await act(async () => {
      axisHandle.dispatchEvent(
        new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 3, bubbles: true }) as never,
      )
      axisHandle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 116, pointerId: 3, bubbles: true }) as never,
      )
    })
    expect(storeWrites).toBe(0)
    expect(useLiveTransforms.getState().get(f.element.id)).toBeDefined()
    expect(container.querySelector('[data-intent-chip="plan-primary"]')?.textContent).toContain(
      '0.20 m',
    )
    await act(async () => {
      axisHandle.dispatchEvent(
        new dom.PointerEvent('pointerup', { clientX: 116, pointerId: 3, bubbles: true }) as never,
      )
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(useLiveTransforms.getState().get(f.element.id)).toBeUndefined()
    await act(async () => {
      useScene.temporal.getState().undo()
    })
    expect((useScene.getState().nodes[f.element.id] as { position: number[] }).position[0]).toBeCloseTo(
      2,
      5,
    )

    // 4. Single-axis Along axis drag on column previews live and commits in ONE undo step.
    clearSceneHistory()
    storeWrites = 0
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[f.col.id]}>
          <IntentActiveBindingsSection nodeIds={[f.col.id]} />
        </InspectedNodesContext.Provider>,
      )
    })
    const alongHandle = findDragHandleForSlider('Along axis')
    await act(async () => {
      alongHandle.dispatchEvent(
        new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 4, bubbles: true }) as never,
      )
      alongHandle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 120, pointerId: 4, bubbles: true }) as never,
      )
    })
    expect(storeWrites).toBe(0)
    expect(useLiveTransforms.getState().get(f.col.id)?.position[2]).toBeCloseTo(3.5, 5)
    await act(async () => {
      alongHandle.dispatchEvent(
        new dom.PointerEvent('pointerup', { clientX: 120, pointerId: 4, bubbles: true }) as never,
      )
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect((useScene.getState().nodes[f.col.id] as { position: number[] }).position[2]).toBeCloseTo(
      3.5,
      5,
    )
    stop()
  })

  test('scripted "change height", "bind base", and "unbind" take no more steps than before', async () => {
    const f = seedScene()
    const fixture = BoundFixtureSchema.parse({
      id: 'bound-fixture_erg',
      parentId: f.level1.id,
      height: 2.4,
      base: { target: f.level1.id, feature: 'elevation', offset: 0 },
    })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNode(fixture as unknown as AnyNode, f.level1.id)
    })
    clearSceneHistory()
    useViewer.getState().setSelection({ selectedIds: [fixture.id as AnyNodeId] })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[fixture.id as AnyNodeId]}>
          <ParametricInspector nodeId={fixture.id as AnyNodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    // Task 1: "change height" — 2 steps (click value, type + Enter), 0 dialogs, 1 undo step.
    let steps = 0
    const heightBtn = container.querySelector('button[aria-label="Edit Height"]') as HTMLButtonElement
    expect(heightBtn).not.toBeNull()
    await act(async () => {
      heightBtn.click()
      steps++
    })
    const heightInput = container.querySelector('input[aria-label="Height"]') as HTMLInputElement
    await act(async () => {
      heightInput.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
      const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set
      setter?.call(heightInput, '3.2')
      heightInput.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
      heightInput.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '2', bubbles: true }) as never)
    })
    await act(async () => {
      heightInput.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never,
      )
      steps++
    })
    expect(steps).toBeLessThanOrEqual(2)
    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length).toBe(0)
    expect((useScene.getState().nodes[fixture.id as AnyNodeId] as { height: number }).height).toBeCloseTo(
      3.2,
      5,
    )
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Task 2: "bind base" (rebind base to Level 2 floor) — 2 steps (open chip, pick datum), 0 dialogs.
    clearSceneHistory()
    steps = 0
    const baseChip = container.querySelector('[data-intent-chip="base"]') as HTMLButtonElement
    expect(baseChip).not.toBeNull()
    await act(async () => {
      baseChip.click()
      steps++
    })
    const level2Option = document.querySelector(
      `[data-intent-datum="${f.level2.id}#elevation"]`,
    ) as HTMLButtonElement | null
    expect(level2Option).not.toBeNull()
    await act(async () => {
      level2Option!.click()
      steps++
    })
    expect(steps).toBeLessThanOrEqual(2)
    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length).toBe(0)
    expect(
      (useScene.getState().nodes[fixture.id as AnyNodeId] as { base?: Binding }).base?.target,
    ).toBe(f.level2.id)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Task 3: "unbind" — 2 steps (open chip, click Unbind), 0 dialogs, 1 undo step.
    clearSceneHistory()
    steps = 0
    const baseChipAfter = container.querySelector('[data-intent-chip="base"]') as HTMLButtonElement
    expect(baseChipAfter).not.toBeNull()
    await act(async () => {
      baseChipAfter.click()
      steps++
    })
    const unbindBtn = document.querySelector('[data-intent-unbind="base"]') as HTMLButtonElement
    expect(unbindBtn).not.toBeNull()
    await act(async () => {
      unbindBtn.click()
      steps++
    })
    expect(steps).toBeLessThanOrEqual(2)
    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length).toBe(0)
    expect(
      (useScene.getState().nodes[fixture.id as AnyNodeId] as { base?: Binding }).base,
    ).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('binding and unbinding top on a mounted target inspector preserves hook order without crashing', async () => {
    const f = seedScene()
    const TargetFixtureSchema = BaseNode.extend({
      id: objectId('target-fixture'),
      type: nodeType('target-fixture'),
      position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
      height: z.number().default(2.4),
      top: Binding.optional(),
    })
    registerNode({
      kind: 'target-fixture',
      schemaVersion: 1,
      schema: TargetFixtureSchema,
      intent: { top: true },
      category: 'structure',
      defaults: () => ({
        object: 'node',
        parentId: null,
        visible: true,
        metadata: {},
        position: [0, 0, 0],
        height: 2.4,
      }),
      capabilities: { selectable: true, deletable: true, duplicable: true },
      presentation: { label: 'Target fixture' },
      parametrics: {
        groups: [],
        target: {
          groups: () => [
            {
              label: 'Dimensions',
              fields: [{ key: 'height', kind: 'number', unit: 'm', min: 0.1, max: 20, step: 0.1 }],
            },
          ],
          value: (node: AnyNode, key: string) => (node as Record<string, unknown>)[key],
          preview: (_node: AnyNode, patch: Record<string, unknown>) => patch,
          commit: (node: AnyNode, patch: Record<string, unknown>) => {
            useScene.getState().updateNode(node.id, patch)
          },
        },
      },
    } as never)

    const node = TargetFixtureSchema.parse({
      id: 'target-fixture_top_hook',
      parentId: f.level1.id,
      height: 2.4,
    })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNode(node as unknown as AnyNode, f.level1.id)
    })
    useViewer.getState().setSelection({ selectedIds: [node.id as AnyNodeId], selectedSubId: null })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[node.id as AnyNodeId]}>
          <ParametricInspector nodeId={node.id as AnyNodeId} />
        </InspectedNodesContext.Provider>,
      )
    })
    expect(container.querySelector('button[aria-label="Edit Height"]')).not.toBeNull()

    // Bind top while the same TargetFieldRenderer stays mounted.
    await act(async () => {
      useScene.getState().updateNode(node.id as AnyNodeId, {
        top: { target: f.level2.id, feature: 'elevation', offset: 0 },
      } as Partial<AnyNode>)
    })
    expect(container.querySelector('[data-intent-chip="top"]')).not.toBeNull()

    // Unbind top while mounted — inspector must stay mounted and show the height slider again.
    await act(async () => {
      useScene.getState().updateNode(node.id as AnyNodeId, { top: undefined } as Partial<AnyNode>)
    })
    expect(container.querySelector('[data-intent-chip="top"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Height"]')).not.toBeNull()
  })

  test('cancelling a vec3 axis slider edit clears its live override on every axis', async () => {
    const f = seedScene()
    useViewer.getState().setSelection({ selectedIds: [f.panel.id as AnyNodeId] })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[f.panel.id as AnyNodeId]}>
          <ParametricInspector nodeId={f.panel.id as AnyNodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)

    for (const axis of ['X', 'Y', 'Z'] as const) {
      const handle = findDragHandleForSlider(axis)
      await act(async () => {
        handle.dispatchEvent(
          new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }) as never,
        )
        handle.dispatchEvent(
          new dom.PointerEvent('pointermove', { clientX: 120, pointerId: 1, bubbles: true }) as never,
        )
      })
      expect(storeWrites).toBe(0)
      expect(useLiveNodeOverrides.getState().get(f.panel.id as AnyNodeId)?.position).toBeDefined()

      await act(async () => {
        window.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never)
      })
      expect(storeWrites).toBe(0)
      expect(useLiveNodeOverrides.getState().get(f.panel.id as AnyNodeId)).toBeUndefined()
      expect(
        (useScene.getState().nodes[f.panel.id as AnyNodeId] as { position: number[] }).position,
      ).toEqual([0, 0, 0])
    }
    stop()
  })

  test('a kind that says what stands in it can be deleted with it or without; any other has one Delete', async () => {
    const f = seedScene()
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
    const show = async () => {
      useViewer.getState().setSelection({ selectedIds: [f.panel.id as AnyNodeId], selectedSubId: null })
      await act(async () => root.render(<ParametricInspector nodeId={f.panel.id as AnyNodeId} />))
    }
    await show()
    expect(findButton('Delete hosted panel')).toBeDefined()
    expect(findButton('Delete with contents')).toBeUndefined()

    await act(async () => root.render(null))
    const definition = nodeRegistry.get('hosted-panel')!
    registerNode({
      ...definition,
      capabilities: { ...definition.capabilities, deletable: { contents: () => [f.level2.id] } },
    } as never)
    await show()
    await act(async () => findButton('Delete with contents')!.click())
    const { nodes } = useScene.getState()
    expect(nodes[f.panel.id as AnyNodeId]).toBeUndefined()
    expect(nodes[f.level2.id as AnyNodeId]).toBeUndefined()

    await act(async () => useScene.temporal.getState().undo())
    await show()
    await act(async () => findButton('Delete hosted panel')!.click())
    expect(useScene.getState().nodes[f.panel.id as AnyNodeId]).toBeUndefined()
    expect(useScene.getState().nodes[f.level2.id as AnyNodeId]).toBeDefined()
  })
})

describe('room extent and openings', () => {
  const polygon = [[0, 0], [4, 0], [4, 3], [0, 3]]

  test.each(['open', 'mezzanine'])('the %s panel has one height for the room, and offers a roof only where there is one', async (kind) => {
    registerNode({
      kind: 'zone',
      schemaVersion: 1,
      schema: ZoneNode,
      capabilities: { selectable: true },
      intent: { top: true },
      category: 'structure',
      defaults: () => ({}),
      presentation: { label: 'Room' },
      parametrics: { groups: [] },
    } as never)
    const { level1 } = seedScene()
    const zone = ZoneNode.parse({
      id: 'zone_loft', name: 'Loft', parentId: level1.id, polygon, spaceRole: 'room',
      floor: kind === 'mezzanine' ? { support: 'open' } : undefined,
    })
    useScene.getState().createNode(zone, level1.id)
    await act(async () => root.render(
      kind === 'open' ? <OpenRoomPanel zoneId={zone.id} onClose={() => {}} />
      : <RoomPanel room={{ ...describeZoneOutline(level1.id, zone), mezzanine: { hostZoneId: '' } }} />
    ))
    expect(container.querySelector('[data-intent-attach="base"]')).toBeNull()
    const labels = [...container.querySelectorAll('*')].filter((e) => !e.children.length)
    expect(labels.filter((e) => e.textContent === 'Height')).toHaveLength(1)
    expect(container.querySelector('[data-intent-attach="top"]')).toBeNull()
  })

  test('an open room counts only the floor a high room below leaves it', async () => {
    const { level1, level2 } = seedScene()
    const below = ZoneNode.parse({
      id: 'zone_loft', parentId: level1.id, name: 'Loft', spaceRole: 'room', top: { value: 6 },
      polygon: [[0, 0], [2, 0], [2, 3], [0, 3]],
    })
    const open = ZoneNode.parse({ id: 'zone_open', name: 'Landing', parentId: level2.id, polygon, spaceRole: 'room' })
    useScene.getState().createNode(open, level2.id)
    const shown = async () => {
      await act(async () => root.render(<OpenRoomPanel zoneId={open.id} onClose={() => {}} />))
      return container.querySelector('[data-open-room-panel] p')!.textContent
    }
    expect(await shown()).toStartWith('12')
    await act(async () => useScene.getState().createNode(below, level1.id))
    expect(await shown()).toStartWith('6')
  })

  test('Edit floor groups generated cuts into a link to the room below', async () => {
    const { level1, level2 } = seedScene()
    const loft = ZoneNode.parse({
      id: 'zone_loft', parentId: level1.id, polygon, name: 'Loft', spaceRole: 'room',
      top: { value: 6 },
    })
    const upper = ZoneNode.parse({ id: 'zone_upper', name: 'Library', parentId: level2.id, polygon, spaceRole: 'room' })
    useScene.getState().createNode(upper, level2.id)
    useScene.getState().createNode(loft, level1.id)
    try {
      await act(async () => root.render(<RoomOpeningsField zoneId={upper.id} surface="floor" />))
      await act(async () => container.querySelector<HTMLButtonElement>('[data-edit-floor]')!.click())
      const rows = container.querySelectorAll<HTMLButtonElement>('[data-floor-opening-row]')
      expect(rows).toHaveLength(1)
      expect(rows[0]?.textContent).toContain('Opening made by Loft')
      await act(async () => rows[0]!.click())
      expect(useEditor.getState().room?.zoneId).toBe(loft.id)
      expect(useViewer.getState().selection.selectedIds).toEqual([])
    } finally {
      await act(async () => endFloorEdit())
    }
  })
})

test.each([7, 5])(
  'Edit floor measures only the contributors inside a bedroom starting at %i',
  async (start) => {
    const { level1, level2 } = seedScene()
    const add = (id: string, name: string, x: number, end: number, upper = false) => {
      const parentId = upper ? level2.id : level1.id
      const room = ZoneNode.parse({
        id,
        name,
        parentId,
        spaceRole: 'room',
        top: upper ? undefined : { value: 5 },
        polygon: [
          [x, 0],
          [end, 0],
          [end, 4],
          [x, 4],
        ],
      })
      useScene.getState().createNode(room, parentId)
      return room
    }
    add('zone_living', 'Living', 0, 6)
    const hall = add('zone_hall', 'Hall', 6, 8)
    const bedroom = add('zone_bedroom', 'Bedroom', start, 10, true)
    try {
      await act(async () => root.render(<RoomOpeningsField zoneId={bedroom.id} surface="floor" />))
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-edit-floor]')!.click(),
      )
      const rows = container.querySelectorAll<HTMLButtonElement>('[data-floor-opening-row]')
      expect(rows).toHaveLength(start === 7 ? 1 : 2)
      const row = (name: string) =>
        Array.from(rows).find((r) => r.textContent?.includes('Opening made by ' + name))
      expect(row('Hall')?.textContent).toContain(start === 7 ? '4.00' : '8.00')
      if (start === 5) expect(row('Living')?.textContent).toContain('4.00')
      await act(async () => row('Hall')!.click())
      expect(useEditor.getState().room?.zoneId).toBe(hall.id)
    } finally {
      await act(async () => endFloorEdit())
    }
  },
)
