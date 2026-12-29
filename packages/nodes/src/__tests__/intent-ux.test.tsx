import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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
  createSceneApi,
  type ElementLike,
  ElementNode,
  emitter,
  type GridEvent,
  getNodeIntentHeightRange,
  getWallEffectiveHeightForNodes,
  LevelNode,
  nodeRegistry,
  nodeType,
  objectId,
  PlanBinding,
  registerNode,
  StructuralGridNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  buildIntentPlanCommitPatch,
  buildIntentTopHandleDescriptor,
  commitIntentTopDrag,
  createPlacementFamilyGesture,
  DrawingFamilyTool,
  FloatingLevelSelector,
  FloorplanAlignmentGuideLayer,
  FloorplanRenderProvider,
  getActiveSnapContext,
  getWallDrawVariant,
  InspectedNodesContext,
  isGridSnapActive,
  MoveRegistryNodeTool,
  PanelSection,
  PanelWrapper,
  Inspector as ParametricInspector,
  publishIntentPlanSnap,
  RegistryToolProvider,
  resolveIntentPlanMoveSnap,
  resolveIntentTopDragStep,
  sceneLayout,
  selectWallDrawVariant,
  useAlignmentGuides,
  useEditor,
  useElevationGuides,
  useFloorplanDraftPreview,
  useInspectorExpanded,
  withIntentTopPreviewPatch,
} from '@pascal-app/editor'
import {
  attachLegacyIntentFollowerPreview,
  isLegacyIntentFollowerPreviewActive,
  SCENE_LAYER,
  useViewer,
} from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { useThree } from '@react-three/fiber'
import { act as r3fAct, create as r3fCreate } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Vector3 } from 'three'
import { z } from 'zod'
import { createDragSession } from '../../../editor/src/lib/drag-session'
import { elementHandles } from '../element/target'
import { builtinPlugin } from '../index'
import { drawnBox, drawnNodeIds } from '../shared/node-batch/__fixtures__/drawn-rows'
import {
  resetNodeBatchState,
  runBatchFrame,
  subscribeBatchInteractions,
} from '../shared/node-batch/system'
import { click as clickOn } from './press-click'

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
  const savedVariant = getWallDrawVariant()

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
    HTMLCanvasElement: dom.HTMLCanvasElement,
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
  for (const def of builtinPlugin.nodes!) {
    if (
      def.kind === 'building' ||
      def.kind === 'level' ||
      def.kind === 'wall' ||
      def.kind === 'column' ||
      def.kind === 'element' ||
      def.kind === 'element-type' ||
      def.kind === 'structural-grid'
    ) {
      registerNode(def)
    }
  }
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  useAlignmentGuides.getState().clear()
  useElevationGuides.setState({ guide: null })
  useFloorplanDraftPreview.getState().setCursorPoint(null)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)

  restore = async () => {
    await act(async () => root.unmount())
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
    selectWallDrawVariant(savedVariant)
    useLiveNodeOverrides.getState().clearAll()
    useLiveTransforms.getState().clearAll()
    useAlignmentGuides.getState().clear()
    useElevationGuides.setState({ guide: null })
    useFloorplanDraftPreview.getState().setCursorPoint(null)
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

function seedBuildingScene() {
  const building = BuildingNode.parse({ id: 'building_ux', children: [] })
  const level1 = LevelNode.parse({
    id: 'level_1',
    parentId: building.id,
    level: 0,
    height: 3,
    name: 'Level 1',
    children: [],
  })
  const level2 = LevelNode.parse({
    id: 'level_2',
    parentId: building.id,
    level: 1,
    height: 3,
    name: 'Level 2',
    children: [],
  })
  const level3 = LevelNode.parse({
    id: 'level_3',
    parentId: building.id,
    level: 2,
    height: 2.8,
    name: 'Level 3',
    children: [],
  })
  const axisA = StructuralGridNode.parse({
    id: 'structural-grid_a',
    parentId: building.id,
    label: 'A',
    start: [2, 0],
    end: [2, 10],
  })
  const axis1 = StructuralGridNode.parse({
    id: 'structural-grid_1',
    parentId: building.id,
    label: '1',
    start: [0, 4],
    end: [10, 4],
  })
  const col = ColumnNode.parse({
    id: 'column_ux',
    parentId: level1.id,
    position: [0, 0, 0],
  })
  const wall = WallNode.parse({
    id: 'wall_ux',
    parentId: level1.id,
    start: [0, 0],
    end: [4, 0],
  })
  const element = ElementNode.parse({
    id: 'element_ux',
    parentId: level1.id,
    containedIn: level1.id,
    bimClass: 'building-element-proxy',
    position: [0, 0, 0],
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    params: { width: 1, depth: 1, height: 2 },
  })

  useScene.setState({
    nodes: {},
    rootNodeIds: [],
    dirtyNodes: new Set(),
    readOnly: false,
    installedPlugins: [],
  })
  useScene.transaction(() => {
    const doc = useScene.document
    doc.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNodes([
        { node: building },
        { node: level1, parentId: building.id },
        { node: level2, parentId: building.id },
        { node: level3, parentId: building.id },
        { node: axisA, parentId: building.id },
        { node: axis1, parentId: building.id },
        { node: col, parentId: level1.id },
        { node: wall, parentId: level1.id },
        { node: element, parentId: level1.id },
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
  clearSceneHistory()
  return { building, level1, level2, level3, axisA, axis1, col, wall, element }
}

async function typeAndSubmitInput(input: HTMLInputElement, typedValue: string) {
  await act(async () => {
    input.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, typedValue)
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
    input.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '0', bubbles: true }) as never)
  })
  await act(async () => {
    input.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
}

async function editSliderByLabel(labelText: string, typedValue: string) {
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
  await typeAndSubmitInput(input!, typedValue)
}

/**
 * Counts mounted inspector sections and total rendered control rows inside `[data-panel-scroll]`.
 * Each expanded `PanelSection` renders its direct children inside `div.flex.flex-col.gap-1.5`
 * (sliders, segmented controls, toggles, readouts, sub-labels, and action groups).
 */
function measureInspectorStructure(rootEl: HTMLElement): {
  sections: number
  dimensionsRows: number
  totalRows: number
} {
  const scroll = rootEl.querySelector('[data-panel-scroll]')
  expect(scroll).not.toBeNull()
  const sectionEls = [...scroll!.querySelectorAll('[data-panel-section]')]
  let dimensionsRows = 0
  let totalRows = 0
  for (const sectionEl of sectionEls) {
    const body = sectionEl.querySelector('[data-panel-section-body]')
    const count = body ? body.children.length : 0
    totalRows += count
    if (sectionEl.getAttribute('data-panel-section')?.toLowerCase() === 'dimensions') {
      dimensionsRows = count
    }
  }
  return {
    sections: sectionEls.length,
    dimensionsRows,
    totalRows,
  }
}

describe('S6A-10 UX on intent primitives', () => {
  test('definition declaration drives intent across wall, column, element, and free classes', () => {
    expect(nodeRegistry.get('wall')?.intent?.top).toBeTruthy()
    expect(nodeRegistry.get('column')?.intent).toEqual({ plan: true })
    expect(nodeRegistry.get('element')?.intent).toEqual({ top: true, base: true, plan: true })
    // Class views inherit intent automatically from the base element definition.
    expect(nodeRegistry.get('communications-appliance')?.intent).toEqual({
      top: true,
      base: true,
      plan: true,
    })
  })

  test('Check 1a: scripted move drag snapping to two axes writes planBinding with zero dialogs (column & element)', async () => {
    const f = seedBuildingScene()

    // 1. Column 2D move drag snapping onto crossing of Axis A (x=2) and Axis 1 (z=4).
    const startCol = useScene.getState().nodes[f.col.id] as ColumnNode
    useEditor.getState().setMovingNode(startCol)
    const controller = createPlacementFamilyGesture({
      node: startCol,
      definition: nodeRegistry.get('column')!.placement!,
      moving: true,
    })
    const session = controller.start()
    // Relative drag: first pointer event anchors the grab at the column origin, second drags to the crossing.
    session.preview({ point: [0, 0, 0], parentId: f.level1.id, view: '2d', gridStep: 0.5 })
    session.preview({ point: [2.05, 0, 3.96], parentId: f.level1.id, view: '2d', gridStep: 0.5 })

    // Verify filled binding snap marker vs outline alignment snap marker in 2D SVG.
    expect(useAlignmentGuides.getState().bindingSnap?.kind).toBe('crossing')
    expect(useAlignmentGuides.getState().bindingSnap?.datums).toHaveLength(2)
    await act(async () => {
      root.render(
        <svg>
          <FloorplanRenderProvider sceneRotationDeg={0} unitsPerPixel={0.01}>
            <FloorplanAlignmentGuideLayer unitsPerPixel={0.01} />
          </FloorplanRenderProvider>
        </svg>,
      )
    })
    const filledMarker = container.querySelector('[data-snap-marker="filled"]')
    expect(filledMarker).not.toBeNull()
    expect(filledMarker?.getAttribute('fill')).not.toBe('none')

    expect(controller.proposal()?.valid).toBe(true)
    await act(async () => {
      session.commit()
    })
    // Put down, what it is held to is no longer drawn.
    expect(useAlignmentGuides.getState().bindingSnap).toBeNull()
    useEditor.getState().setMovingNode(null)

    // Zero dialogs opened; planBinding written with both axes.
    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length).toBe(0)
    const committedCol = useScene.getState().nodes[f.col.id] as ColumnNode
    expect(committedCol.planBinding?.primary.target).toBe(f.axisA.id)
    expect(committedCol.planBinding?.secondary?.target).toBe(f.axis1.id)
    expect(committedCol.planBinding?.along).toBeUndefined()
    expect(committedCol.position[0]).toBeCloseTo(2, 5)
    expect(committedCol.position[2]).toBeCloseTo(4, 5)
    expect((committedCol as { top?: unknown }).top).toBeUndefined()

    // Alignment-only snap renders an outline marker (`fill="none"`).
    await act(async () => {
      useAlignmentGuides.getState().set([
        {
          axis: 'x',
          coord: 1,
          from: { x: 1, z: 0 },
          to: { x: 1, z: 3 },
          anchor: { x: 1, z: 0 },
          movingAnchorKind: 'corner',
          candidateAnchorKind: 'corner',
          candidateNodeId: f.wall.id,
          distance: 3,
        },
      ])
    })
    await act(async () => {
      root.render(
        <svg>
          <FloorplanRenderProvider sceneRotationDeg={0} unitsPerPixel={0.01}>
            <FloorplanAlignmentGuideLayer unitsPerPixel={0.01} />
          </FloorplanRenderProvider>
        </svg>,
      )
    })
    const outlineMarker = container.querySelector('[data-snap-marker="outline"]')
    expect(outlineMarker).not.toBeNull()
    expect(outlineMarker?.getAttribute('fill')).toBe('none')

    // 2. Element-base node move drag snapping onto two crossing axes writes planBinding only.
    const elNode = useScene.getState().nodes[f.element.id] as ElementLike
    const elSnap = resolveIntentPlanMoveSnap({
      node: elNode,
      nodes: useScene.getState().nodes,
      point: [1.95, 4.05],
      levelId: f.level1.id,
      enabled: true,
    })
    expect(elSnap?.kind).toBe('crossing')
    await act(async () => {
      publishIntentPlanSnap(elSnap)
    })
    const elPatch = {
      position: [elSnap!.point[0], elNode.position[1], elSnap!.point[1]],
      ...buildIntentPlanCommitPatch(elNode, elSnap),
    } as Partial<AnyNode>
    useScene.getState().updateNode(f.element.id, elPatch)

    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length).toBe(0)
    const committedEl = useScene.getState().nodes[f.element.id] as ElementLike
    expect(committedEl.planBinding?.primary.target).toBe(f.axisA.id)
    expect(committedEl.planBinding?.secondary?.target).toBe(f.axis1.id)
    expect(committedEl.top).toBeUndefined()
  })

  test('Check 1b: scripted top-handle drag snapping to a level top writes top with zero dialogs (wall & element)', () => {
    const f = seedBuildingScene()
    const sceneApi = createSceneApi(useScene)

    // 1. Wall top handle synthesized from `def.intent.top` snaps to Level 2 top (6.0 m).
    const wallNode = useScene.getState().nodes[f.wall.id] as WallNode
    const wallHandle = buildIntentTopHandleDescriptor(wallNode, sceneApi)
    expect(wallHandle).not.toBeNull()
    expect(wallHandle?.kind).toBe('extent')
    expect(wallHandle?.axis).toBe('y')

    const wallStep = resolveIntentTopDragStep({
      initialNode: wallNode,
      nodes: sceneApi.nodes(),
      rawHeight: 5.95,
      snapActive: true,
    })
    expect(wallStep.snap?.datum).toEqual({ target: f.level2.id, feature: 'top' })
    expect(wallStep.guide?.binding).toBe(true)
    expect(wallStep.guide?.datum).toEqual({ target: f.level2.id, feature: 'top' })

    const wallPatch = wallHandle!.apply(wallNode, wallStep.height, sceneApi, {
      altKey: false,
      shiftKey: false,
    }) as Partial<AnyNode>
    commitIntentTopDrag({
      initialNode: wallNode,
      overrideId: f.wall.id,
      patch: wallPatch,
      snap: wallStep.snap,
      sceneApi,
    })
    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length).toBe(0)
    const committedWall = useScene.getState().nodes[f.wall.id] as WallNode
    expect(committedWall.top?.target).toBe(f.level2.id)
    expect(committedWall.top?.feature).toBe('top')
    expect(committedWall.top?.offset).toBe(0)
    expect(committedWall.height).toBeCloseTo(6, 5)

    // 2. Element top handle snaps to Level 1 top (3.0 m) and writes top (not planBinding).
    const elNode = useScene.getState().nodes[f.element.id] as ElementLike
    const elHandles = elementHandles(elNode, sceneApi, { subId: null })
    const elTopHandle = elHandles.find((h) => h.kind === 'extent' && h.axis === 'y')
    expect(elTopHandle).toBeDefined()
    const elStep = resolveIntentTopDragStep({
      initialNode: elNode,
      nodes: sceneApi.nodes(),
      rawHeight: 2.94,
      snapActive: true,
    })
    expect(elStep.snap?.datum).toEqual({ target: f.level1.id, feature: 'top' })
    const elPatch = (elTopHandle as { apply: Function }).apply(elNode, elStep.height, sceneApi, {
      altKey: false,
      shiftKey: false,
    }) as Partial<AnyNode>
    commitIntentTopDrag({
      initialNode: elNode,
      overrideId: f.element.id,
      patch: elPatch,
      snap: elStep.snap,
      sceneApi,
    })
    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length).toBe(0)
    const committedEl = useScene.getState().nodes[f.element.id] as ElementLike
    expect(committedEl.top?.target).toBe(f.level1.id)
    expect(committedEl.top?.feature).toBe('top')
    expect(committedEl.params.height).toBeCloseTo(3, 5)
    expect(committedEl.planBinding).toBeUndefined()
  })

  test.each([0, 1, 2])(
    'Follows level resets a bound wall to its own storey on level %i',
    async (levelIndex) => {
      const f = seedBuildingScene()
      const level = [f.level1, f.level2, f.level3][levelIndex]!
      const wall = WallNode.parse({
        id: 'wall_reset',
        parentId: level.id,
        start: [0, 2],
        end: [4, 2],
        top: { target: f.level3.id, feature: 'top', offset: 0.5 },
      })
      useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) =>
        tx.createNode(wall, level.id),
      )
      useViewer
        .getState()
        .setSelection({ buildingId: f.building.id, levelId: level.id, selectedIds: [wall.id] })
      await act(async () =>
        root.render(
          <InspectedNodesContext.Provider value={[wall.id]}>
            <ParametricInspector />
          </InspectedNodesContext.Provider>,
        ),
      )
      await act(async () =>
        (container.querySelector('[data-intent-chip="top"]') as HTMLButtonElement).click(),
      )
      const resetButton = document.querySelector(
        '[data-intent-reset="top"]',
      ) as HTMLButtonElement | null
      expect(resetButton).not.toBeNull()
      expect(resetButton?.textContent).toContain('Follows level')
      await act(async () => resetButton!.click())
      const reset = useScene.getState().nodes[wall.id] as WallNode
      expect(reset.top).toBeUndefined()
      expect(reset.height).toBeUndefined()
      expect(getWallEffectiveHeightForNodes(reset, useScene.getState().nodes, 0)).toBeCloseTo(
        level.height!,
        6,
      )
      expect(container.querySelectorAll('button[aria-label="Edit Height"]').length).toBe(1)
      expect(container.querySelector('[data-intent-chip="top"]')).toBeNull()
      await act(async () =>
        useScene.getState().updateNode(level.id, { height: level.height! + 0.4 }),
      )
      expect(
        getWallEffectiveHeightForNodes(
          useScene.getState().nodes[wall.id] as WallNode,
          useScene.getState().nodes,
          0,
        ),
      ).toBeCloseTo(level.height! + 0.4, 6)
    },
  )

  test('Check 1c: bound inspector chip ("Level 3 top + 0.20 m"), offset editing, 0.1 m inspector limit, exact Unbind, and Follows level reset', async () => {
    const f = seedBuildingScene()
    useScene.getState().updateNode(f.wall.id, {
      top: { target: f.level3.id, feature: 'top', offset: 0.2 },
    } as Partial<AnyNode>)
    useViewer.getState().setSelection({
      buildingId: f.building.id,
      levelId: f.level1.id,
      selectedIds: [f.wall.id],
    })

    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[f.wall.id]}>
          <ParametricInspector />
        </InspectedNodesContext.Provider>,
      )
    })

    // Bound wall shows ONE Height row (auto-generated from def.intent.top, not written in the wall's own rows)
    // with chip "Level 3 top + 0.20 m" (rounded-full button).
    const chip = container.querySelector('[data-intent-chip="top"]') as HTMLButtonElement | null
    expect(chip).not.toBeNull()
    expect(chip?.className).toContain('rounded-full')
    expect(chip?.textContent).toContain('Level 3 top + 0.20 m')
    expect(container.querySelectorAll('button[aria-label="Edit Height"]').length).toBe(1)

    // Typing into bound Height edits top.offset (Level 3 top is at 8.8 m -> 9.3 m => offset +0.50 m).
    await editSliderByLabel('Height', '9.3')
    const afterOffsetEdit = useScene.getState().nodes[f.wall.id] as WallNode
    expect(afterOffsetEdit.top?.target).toBe(f.level3.id)
    expect(afterOffsetEdit.top?.offset).toBeCloseTo(0.5, 4)
    expect(afterOffsetEdit.height).toBeCloseTo(9.3, 4)

    // Inspector minimum height stays 0.10 m (Finding 5): 0.20 m is valid and unclamped.
    await editSliderByLabel('Height', '0.20')
    const afterShortEdit = useScene.getState().nodes[f.wall.id] as WallNode
    expect(afterShortEdit.height).toBeCloseTo(0.2, 4)
    expect(afterShortEdit.top?.offset).toBeCloseTo(-8.6, 4)
    expect(container.querySelector('[role="status"]')).toBeNull()

    // Unbinding a 0.20 m bound wall freezes 0.20 m EXACTLY (never silently enlarges to 0.50 m).
    const chipAtShort = container.querySelector('[data-intent-chip="top"]') as HTMLButtonElement
    await act(async () => {
      chipAtShort.click()
    })
    expect(document.querySelector(`[data-intent-datum="${f.level1.id}#top"]`)).not.toBeNull()
    expect(document.querySelector(`[data-intent-datum="${f.level2.id}#top"]`)).not.toBeNull()
    const unbindShortBtn = document.querySelector(
      '[data-intent-unbind="top"]',
    ) as HTMLButtonElement | null
    expect(unbindShortBtn).not.toBeNull()
    expect(unbindShortBtn?.textContent).toContain('Unbind')
    await act(async () => {
      unbindShortBtn!.click()
    })
    const unboundShortWall = useScene.getState().nodes[f.wall.id] as WallNode
    expect(unboundShortWall.top).toBeUndefined()
    expect(unboundShortWall.height).toBeCloseTo(0.2, 4)
    expect(container.querySelectorAll('[data-intent-chip="top"]').length).toBe(0)

    // Finding 6: unbound wall with custom height exposes "Follows level" reset in the shared row.
    await act(async () => {
      useScene.getState().updateNode(f.wall.id, { supportOffset: 0.15 } as Partial<AnyNode>)
    })
    const resetBtn = container.querySelector(
      '[data-intent-reset="top"]',
    ) as HTMLButtonElement | null
    expect(resetBtn).not.toBeNull()
    expect(resetBtn?.className).toContain('rounded-full')
    expect(resetBtn?.textContent).toContain('Follows level')
    await act(async () => {
      resetBtn!.click()
    })
    const resetWall = useScene.getState().nodes[f.wall.id] as WallNode
    expect(resetWall.height).toBeUndefined()
    expect(resetWall.top).toBeUndefined()
    expect(resetWall.supportOffset).toBeUndefined()
    expect(container.querySelector('[data-intent-reset="top"]')).toBeNull()

    // Re-bind to verify sub-0.10 m clamping feedback shows 0.10 m (not 0.50 m).
    await act(async () => {
      useScene.getState().updateNode(f.wall.id, {
        top: { target: f.level1.id, feature: 'top', offset: 0 },
      } as Partial<AnyNode>)
    })
    await editSliderByLabel('Height', '0.01')
    const afterClamp = useScene.getState().nodes[f.wall.id] as WallNode
    expect(afterClamp.height).toBeCloseTo(0.1, 4)
    const status = container.querySelector('[role="status"]')
    expect(status?.textContent).toContain('0.10 m')
    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length).toBe(0)

    // Bound element shows chip on Height row AND Grid binding section in PanelWrapper.
    await act(async () => {
      useScene.getState().updateNode(f.element.id, {
        top: { target: f.level1.id, feature: 'top', offset: 0 },
        planBinding: {
          primary: { target: f.axisA.id, feature: 'axis', offset: 0 },
          secondary: { target: f.axis1.id, feature: 'axis', offset: 0 },
        },
      } as Partial<AnyNode>)
      useViewer.getState().setSelection({
        buildingId: f.building.id,
        levelId: f.level1.id,
        selectedIds: [f.element.id],
        selectedSubId: null,
      })
      root.render(
        <InspectedNodesContext.Provider value={[f.element.id]}>
          <ParametricInspector nodeId={f.element.id} />
        </InspectedNodesContext.Provider>,
      )
    })
    expect(container.querySelector('[data-intent-chip="top"]')?.textContent).toContain(
      'Level 1 top',
    )
    expect(container.querySelector('[data-intent-chip="plan-primary"]')?.textContent).toContain(
      'Axis A',
    )
    expect(container.querySelector('[data-intent-chip="plan-secondary"]')?.textContent).toContain(
      'Axis 1',
    )
  })

  test('Finding 1: legacy followers in preview release from batching during transient drag and rejoin after', () => {
    const f = seedBuildingScene()
    const cols = [0, 1, 2, 3].map((i) =>
      ColumnNode.parse({
        id: `column_batch_${i}`,
        parentId: f.level1.id,
        position: [2, 0, i * 2],
        planBinding: {
          primary: { target: f.axisA.id, feature: 'axis', offset: 0 },
          along: i * 2,
        },
      }),
    )
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNodes(cols.map((node) => ({ node, parentId: f.level1.id })))
    })
    useScene.setState({ dirtyNodes: new Set() })

    resetNodeBatchState()
    const levelRoot = new Group()
    const savedLevelObj = sceneRegistry.nodes.get(f.level1.id)
    sceneRegistry.nodes.set(f.level1.id, levelRoot)

    const sharedMat = new MeshStandardMaterial({ color: 0xcccccc })
    const sharedGeo = new BoxGeometry(0.4, 3, 0.4)
    const sources = cols.map((col) => {
      const group = new Group()
      group.position.set(col.position[0], col.position[1], col.position[2])
      const mesh = new Mesh(sharedGeo, sharedMat)
      mesh.layers.enable(SCENE_LAYER)
      group.add(mesh)
      levelRoot.add(group)
      sceneRegistry.nodes.set(col.id, group)
      sceneRegistry.byType.column.add(col.id)
      return { id: col.id, group, mesh }
    })

    const stopBatch = subscribeBatchInteractions(() => {})
    const stopPreview = attachLegacyIntentFollowerPreview(useScene.document, sceneRegistry)
    const wakeRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
    const nowSpy = jest.spyOn(performance, 'now')
    let fakeNow = 1000
    nowSpy.mockImplementation(() => fakeNow)

    try {
      const getBatch = () =>
        levelRoot.children.find((child) => child.name === 'item-batch') as Mesh | undefined

      // Initial batch join after settle window.
      runBatchFrame(() => {}, wakeRef)
      fakeNow += 300
      runBatchFrame(() => {}, wakeRef)
      expect(getBatch()).toBeDefined()
      for (const s of sources) {
        expect(s.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
      }

      // Transient axis drag (+1.25 m along X): synchronously releases followers from batching.
      useScene.document.transient.publish('axis-drag', {
        overrides: { [f.axisA.id]: { start: [3.25, 0], end: [3.25, 10] } },
      })
      for (let i = 0; i < sources.length; i++) {
        expect(sources[i]!.group.position.x).toBeCloseTo(3.25, 5)
        expect(sources[i]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(sources[i]!.mesh.material).not.toBe(sharedMat)
        expect(drawnNodeIds(getBatch()!)).not.toContain(sources[i]!.id)
      }
      // The legacy follower path tints the registered mesh until the preview ends.
      const boundWall = WallNode.parse({
        id: 'wall_batch_follower',
        parentId: f.level1.id,
        start: [0, 2],
        end: [4, 2],
        top: { target: f.level1.id, feature: 'top', offset: 0 },
      })
      useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
        tx.createNode(boundWall, f.level1.id)
      })
      const wallMesh = new Mesh(sharedGeo, [sharedMat])
      sceneRegistry.nodes.set(boundWall.id, wallMesh)
      useScene.document.transient.publish('level-drag', {
        overrides: { [f.level1.id]: { height: 3.5 } },
      })
      expect(isLegacyIntentFollowerPreviewActive(boundWall.id)).toBe(true)
      expect(wallMesh.material[0]).not.toBe(sharedMat)
      useScene.document.transient.clear('level-drag')
      expect(isLegacyIntentFollowerPreviewActive(boundWall.id)).toBe(false)
      expect(wallMesh.material[0]).toBe(sharedMat)
      sceneRegistry.nodes.delete(boundWall.id)

      // Mid-drag settle frames must NOT re-batch while transient drag is active.
      runBatchFrame(() => {}, wakeRef)
      fakeNow += 300
      runBatchFrame(() => {}, wakeRef)
      for (const s of sources) {
        expect(s.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(s.mesh.material).not.toBe(sharedMat)
      }

      // Cancel drag -> restores original materials & positions and rejoins batch after settle.
      useScene.document.transient.clear('axis-drag')
      for (const s of sources) {
        expect(s.group.position.x).toBeCloseTo(2, 5)
        expect(s.mesh.material).toBe(sharedMat)
      }
      runBatchFrame(() => {}, wakeRef)
      fakeNow += 300
      runBatchFrame(() => {}, wakeRef)
      const batchAfterCancel = getBatch()
      expect(batchAfterCancel).toBeDefined()
      expect(batchAfterCancel?.material).toBe(sharedMat)
      for (const s of sources) {
        expect(s.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
      }

      // Commit drag -> batch moves to x=3.25 with original material unchanged.
      useScene.document.transient.publish('axis-drag', {
        overrides: { [f.axisA.id]: { start: [3.25, 0], end: [3.25, 10] } },
      })
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) => {
        tx.updateNode(f.axisA.id, { start: [3.25, 0], end: [3.25, 10] })
      })
      useScene.document.transient.clear('axis-drag')
      useScene.setState({ dirtyNodes: new Set() })
      runBatchFrame(() => {}, wakeRef)
      fakeNow += 300
      runBatchFrame(() => {}, wakeRef)
      const batchAfterCommit = getBatch()
      expect(batchAfterCommit).toBeDefined()
      expect(batchAfterCommit?.material).toBe(sharedMat)
      for (const s of sources) {
        const drawn = drawnBox(batchAfterCommit!, s.id)
        expect(drawn.getCenter(new Vector3()).x).toBeCloseTo(3.25, 5)
        expect(s.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
      }
    } finally {
      nowSpy.mockRestore()
      stopPreview()
      stopBatch()
      resetNodeBatchState()
      for (const s of sources) {
        sceneRegistry.nodes.delete(s.id)
        sceneRegistry.byType.column.delete(s.id)
      }
      if (savedLevelObj) sceneRegistry.nodes.set(f.level1.id, savedLevelObj)
      else sceneRegistry.nodes.delete(f.level1.id)
    }
  })

  test('Finding 2: datum snaps resolve before 0.5 m grid quantization in 2D and 3D (crossing at 0.25/0.25 binds both axes)', async () => {
    const f = seedBuildingScene()
    // Move crossing of Axis A and Axis 1 to (0.25, 0.25) — half a 0.5 m grid cell off-grid.
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.updateNode(f.axisA.id, { start: [0.25, -5], end: [0.25, 5] })
      tx.updateNode(f.axis1.id, { start: [-5, 0.25], end: [5, 0.25] })
    })

    // 1. 2D column move with active 0.5 m grid snap.
    const col2d = useScene.getState().nodes[f.col.id] as ColumnNode
    useEditor.getState().setMovingNode(col2d)
    const snapCtx = getActiveSnapContext()!
    useEditor.setState((s) => ({
      snappingModeByContext: { ...s.snappingModeByContext, [snapCtx]: 'grid' },
      gridSnapStep: 0.5,
    }))
    expect(isGridSnapActive()).toBe(true)

    const controller = createPlacementFamilyGesture({
      node: col2d,
      definition: nodeRegistry.get('column')!.placement!,
      moving: true,
    })
    const session = controller.start()
    session.preview({ point: [0, 0, 0], parentId: f.level1.id, view: '2d', gridStep: 0.5 })
    session.preview({ point: [0.25, 0, 0.25], parentId: f.level1.id, view: '2d', gridStep: 0.5 })
    session.commit()
    useEditor.getState().setMovingNode(null)

    const committed2d = useScene.getState().nodes[f.col.id] as ColumnNode
    expect(committed2d.position[0]).toBeCloseTo(0.25, 5)
    expect(committed2d.position[2]).toBeCloseTo(0.25, 5)
    expect(committed2d.planBinding?.primary.target).toBe(f.axisA.id)
    expect(committed2d.planBinding?.secondary?.target).toBe(f.axis1.id)

    // 2. 3D MoveRegistryNodeTool with active 0.5 m grid snap at crossing (0.25, 0.25).
    // Clear the 2D column off the crossing first so column footprint collision does not block the drop.
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.updateNode(f.col.id, { planBinding: undefined, position: [6, 0, 6] } as Partial<AnyNode>)
    })
    const col3d = ColumnNode.parse({
      id: 'column_3d_crossing',
      parentId: f.level1.id,
      position: [0, 0, 0],
    })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNode(col3d, f.level1.id)
    })
    const colMesh = new Group()
    colMesh.position.set(0, 0, 0)
    sceneRegistry.nodes.set(col3d.id, colMesh)
    useEditor.getState().setMovingNode(col3d)
    const ctx3d = getActiveSnapContext()!
    useEditor.setState((s) => ({
      snappingModeByContext: { ...s.snappingModeByContext, [ctx3d]: 'grid' },
      gridSnapStep: 0.5,
    }))
    expect(isGridSnapActive()).toBe(true)

    const htmlSpy = jest
      .spyOn(Html as unknown as { render: () => React.ReactNode }, 'render')
      .mockImplementation(() => null)
    const renderer = await r3fCreate(<MoveRegistryNodeTool node={col3d} />)
    try {
      const gridEvent = (x: number, z: number): GridEvent => ({
        position: [x, 0, z],
        localPosition: [x, 0, z],
        nativeEvent: {
          button: 0,
          altKey: false,
          shiftKey: false,
        } as unknown as GridEvent['nativeEvent'],
      })
      // Relative move: anchor at (0, 0), move to crossing (0.25, 0.25), click to commit.
      await r3fAct(async () => emitter.emit('grid:move', gridEvent(0, 0)))
      await r3fAct(async () => emitter.emit('grid:move', gridEvent(0.25, 0.25)))
      await r3fAct(async () => clickOn('grid:click', gridEvent(0.25, 0.25)))

      const committed3d = useScene.getState().nodes[col3d.id] as ColumnNode
      expect(committed3d.position[0]).toBeCloseTo(0.25, 5)
      expect(committed3d.position[2]).toBeCloseTo(0.25, 5)
      expect(committed3d.planBinding?.primary.target).toBe(f.axisA.id)
      expect(committed3d.planBinding?.secondary?.target).toBe(f.axis1.id)
    } finally {
      await renderer.unmount()
      htmlSpy.mockRestore()
      sceneRegistry.nodes.delete(col3d.id)
      useEditor.getState().setMovingNode(null)
    }
  })

  test('Findings 3, 4 & 5: railing keeps shared 3D height arrow (0.5 m min), bound wall drag previews effective top with zero jump', async () => {
    const f = seedBuildingScene()
    const sceneApi = createSceneApi(useScene)

    // Finding 3: railing keeps its 3D height arrow through the shared handle.
    const railing = WallNode.parse({
      id: 'wall_railing_ux',
      parentId: f.level1.id,
      start: [0, 3],
      end: [4, 3],
      wallType: 'railing',
      height: 1.0,
    })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNode(railing, f.level1.id)
    })
    const railHandle = buildIntentTopHandleDescriptor(railing, sceneApi)
    expect(railHandle).not.toBeNull()
    expect(railHandle?.kind).toBe('extent')
    expect(railHandle?.axis).toBe('y')
    expect(railHandle?.currentValue(railing)).toBeCloseTo(1.0, 5)
    const railMin =
      typeof railHandle?.min === 'function' ? railHandle.min(railing, sceneApi) : railHandle?.min
    expect(railMin).toBeCloseTo(0.5, 5)
    expect(railHandle!.placement.position(railing, sceneApi)[1]).toBeCloseTo(1.26, 5)
    expect((railHandle!.apply(railing, 1.15, sceneApi) as { height?: number }).height).toBeCloseTo(
      1.15,
      5,
    )

    // Unbound railing keeps its Railing rows with no extra Dimensions Height row.
    useViewer.getState().setSelection({
      buildingId: f.building.id,
      levelId: f.level1.id,
      selectedIds: [railing.id],
    })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[railing.id]}>
          <ParametricInspector />
        </InspectedNodesContext.Provider>,
      )
    })
    expect(container.querySelectorAll('button[aria-label="Edit Height"]').length).toBe(1)
    expect(container.querySelectorAll('[data-intent-chip]').length).toBe(0)
    expect(container.textContent).toContain('36 in')

    await act(async () => {
      root.render(<></>)
    })

    // Finding 5: wall inspector min is 0.1 m while 3D arrow handle min stays 0.5 m.
    const wallNode = useScene.getState().nodes[f.wall.id] as WallNode
    expect(getNodeIntentHeightRange(wallNode, sceneApi.nodes(), { surface: 'inspector' }).min).toBe(
      0.1,
    )
    expect(getNodeIntentHeightRange(wallNode, sceneApi.nodes(), { surface: 'handle' }).min).toBe(
      0.5,
    )

    // Finding 4: bound wall drag previews effective top as well as height (no jump on release).
    useScene.getState().updateNode(f.wall.id, {
      top: { target: f.level1.id, feature: 'top', offset: 0 },
    } as Partial<AnyNode>)
    const boundWall = useScene.getState().nodes[f.wall.id] as WallNode
    expect(boundWall.top?.value).toBeCloseTo(3, 5)
    const wallHandle = buildIntentTopHandleDescriptor(boundWall, sceneApi)!
    const directPreviewPatch = wallHandle.apply(boundWall, 2, sceneApi) as Partial<WallNode>
    const effectiveDirect = { ...boundWall, ...directPreviewPatch }
    expect(
      getWallEffectiveHeightForNodes(
        effectiveDirect,
        sceneApi.nodes() as Record<string, AnyNode>,
        0,
      ),
    ).toBeCloseTo(2, 5)
    expect(wallHandle.placement.position(effectiveDirect, sceneApi)[1]).toBeCloseTo(2.26, 5)

    // Off-datum handle drag preview (`withIntentTopPreviewPatch`) matches post-commit height exactly.
    const offDatumPreview = withIntentTopPreviewPatch({
      patch: directPreviewPatch,
      snap: null,
      initialNode: boundWall,
      nodes: sceneApi.nodes(),
    })
    const previewHeight = getWallEffectiveHeightForNodes(
      { ...boundWall, ...offDatumPreview } as WallNode,
      sceneApi.nodes() as Record<string, AnyNode>,
      0,
    )
    expect(previewHeight).toBeCloseTo(2, 5)
    commitIntentTopDrag({
      initialNode: boundWall,
      overrideId: boundWall.id,
      patch: offDatumPreview,
      snap: null,
      sceneApi,
    })
    const committedWall = useScene.getState().nodes[boundWall.id] as WallNode
    expect(committedWall.top).toBeUndefined()
    expect(
      getWallEffectiveHeightForNodes(committedWall, sceneApi.nodes() as Record<string, AnyNode>, 0),
    ).toBeCloseTo(previewHeight, 5)
  })

  test('Finding 7: top handle and binding rows generate from definition intent metadata for any kind without a manual mount', async () => {
    const f = seedBuildingScene()

    // 1. Register a generic non-wall kind declaring ONLY `intent: { top: true, base: true, plan: true }`
    // with no `handles` and no `customPanel`.
    const PillarSchema = BaseNode.extend({
      id: objectId('test-pillar'),
      type: nodeType('test-pillar'),
      position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
      height: z.number().default(2),
      top: Binding.optional(),
      base: Binding.optional(),
      planBinding: PlanBinding.optional(),
    })
    registerNode({
      kind: 'test-pillar',
      intent: { top: true, base: true, plan: true },
      schemaVersion: 1,
      schema: PillarSchema,
      category: 'structure',
      defaults: () => ({
        object: 'node',
        parentId: null,
        visible: true,
        metadata: {},
        position: [0, 0, 0],
        height: 2,
      }),
      capabilities: { selectable: true, deletable: true },
      parametrics: {
        groups: [
          {
            label: 'Dimensions',
            fields: [
              { key: 'height', label: 'Height', kind: 'number', unit: 'm', min: 0.2, max: 20 },
            ],
          },
        ],
      },
      presentation: { label: 'Test pillar' },
    })

    const pillar = PillarSchema.parse({
      id: 'test-pillar_1',
      parentId: f.level1.id,
      position: [2, 0, 4],
      height: 2,
    })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNode(pillar as AnyNode, f.level1.id)
    })

    const sceneApi = createSceneApi(useScene)
    const pillarHandle = buildIntentTopHandleDescriptor(pillar as AnyNode, sceneApi)
    expect(pillarHandle).not.toBeNull()
    expect(pillarHandle?.kind).toBe('extent')
    expect(pillarHandle?.axis).toBe('y')
    expect(pillarHandle?.currentValue(pillar as AnyNode)).toBeCloseTo(2, 5)
    expect(
      typeof pillarHandle?.min === 'function'
        ? pillarHandle.min(pillar as AnyNode, sceneApi)
        : pillarHandle?.min,
    ).toBeCloseTo(0.2, 5)
    expect(pillarHandle!.placement.position(pillar as AnyNode, sceneApi)).toEqual([0, 2.15, 0])

    // Drag pillar top handle to Level 1 top -> binds `top` with zero dialogs.
    const pillarStep = resolveIntentTopDragStep({
      initialNode: pillar as AnyNode,
      nodes: sceneApi.nodes(),
      rawHeight: 2.95,
      snapActive: true,
    })
    expect(pillarStep.snap?.datum).toEqual({ target: f.level1.id, feature: 'top' })
    commitIntentTopDrag({
      initialNode: pillar as AnyNode,
      overrideId: pillar.id as AnyNodeId,
      patch: pillarHandle!.apply(
        pillar as AnyNode,
        pillarStep.height,
        sceneApi,
      ) as Partial<AnyNode>,
      snap: pillarStep.snap,
      sceneApi,
    })
    expect(
      (useScene.getState().nodes[pillar.id as AnyNodeId] as { top?: Binding }).top?.target,
    ).toBe(f.level1.id)

    // Bind base + planBinding on the generic non-wall kind and verify generated inspector rows.
    useScene.getState().updateNode(
      pillar.id as AnyNodeId,
      {
        base: { target: f.level1.id, feature: 'elevation', offset: 0.1 },
        planBinding: {
          primary: { target: f.axisA.id, feature: 'axis', offset: 0 },
          secondary: { target: f.axis1.id, feature: 'axis', offset: 0 },
        },
      } as Partial<AnyNode>,
    )
    useViewer.getState().setSelection({
      buildingId: f.building.id,
      levelId: f.level1.id,
      selectedIds: [pillar.id as AnyNodeId],
    })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[pillar.id as AnyNodeId]}>
          <ParametricInspector nodeId={pillar.id as AnyNodeId} />
        </InspectedNodesContext.Provider>,
      )
    })
    expect(container.querySelector('[data-intent-chip="top"]')?.textContent).toContain(
      'Level 1 top',
    )
    expect(container.querySelector('[data-intent-chip="base"]')?.textContent).toContain(
      'Level 1 floor + 0.10 m',
    )
    expect(container.querySelector('[data-intent-chip="plan-primary"]')?.textContent).toContain(
      'Axis A',
    )
    expect(container.querySelectorAll('button[aria-label="Edit Height"]').length).toBe(1)
    await act(async () => {
      root.render(<></>)
    })

    // 2. Generic custom-panel kind declaring ONLY `intent: { top: true }` (no manual IntentHeightRow)
    // automatically gets a generated Top binding row in PanelWrapper when bound.
    const CustomKindSchema = BaseNode.extend({
      id: objectId('test-panel-kind'),
      type: nodeType('test-panel-kind'),
      position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
      height: z.number().default(2.4),
      top: Binding.optional(),
    })
    registerNode({
      kind: 'test-panel-kind',
      intent: { top: true },
      schemaVersion: 1,
      schema: CustomKindSchema,
      category: 'structure',
      defaults: () => ({
        object: 'node',
        parentId: null,
        visible: true,
        metadata: {},
        position: [0, 0, 0],
        height: 2.4,
      }),
      capabilities: { selectable: true, deletable: true },
      presentation: { label: 'Custom kind' },
    })
    const customNode = CustomKindSchema.parse({
      id: 'test-panel-kind_1',
      parentId: f.level1.id,
      height: 3,
      top: { target: f.level1.id, feature: 'top', offset: 0, value: 3 },
    })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNode(customNode as AnyNode, f.level1.id)
    })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[customNode.id as AnyNodeId]}>
          <PanelWrapper title="Custom kind">
            <PanelSection title="Info">
              <div>Plain panel</div>
            </PanelSection>
          </PanelWrapper>
        </InspectedNodesContext.Provider>,
      )
    })
    expect(container.querySelector('[data-intent-chip="top"]')?.textContent).toContain(
      'Level 1 top',
    )
    await act(async () => {
      root.render(<></>)
    })

    // 3. Structural E-002 invariants: no manual IntentHeightRow in the wall's rows; no wall branches in intent-top-handle.ts.
    const wallInspectorSrc = readFileSync(resolve(import.meta.dir, '../wall/inspector.ts'), 'utf8')
    expect(wallInspectorSrc).not.toContain('IntentHeightRow')
    const topHandleSrc = readFileSync(
      resolve(import.meta.dir, '../../../editor/src/lib/intent-top-handle.ts'),
      'utf8',
    )
    expect(topHandleSrc).not.toMatch(/node\.type\s*[!=]==\s*['"]wall['"]/)
    expect(topHandleSrc).not.toContain('wallType')
  })

  test('Check 2 (Finding 8): real gesture step counts and total inspector rows for "place wall, change height" and "move level" vs HEAD c994ed938 in 2D and 3D', async () => {
    // Verified against HEAD c994ed938:
    // - Place wall gesture: 2 clicks (start + end, or two opposite corners, in either view).
    // - Change wall height on HEAD: 2 inspector actions (click "Custom height" segment + edit Height slider) => 4 total steps.
    // - HEAD WallPanel structure for a default standard wall (8 sections: Wall type, Assembly, Dimensions,
    //   Skirting, Crown molding, Chair rail, Actions, Collections):
    //   * Dimensions body direct children on HEAD: 11 (Length, "Top" label, Top segmented, "Currently ..." readout,
    //     End height offset, "Bottom" label, Bottom segmented, Thickness, "Reference" label, Reference segmented, Curve).
    //   * Total body direct children across all 8 sections on HEAD, measured by replaying these fixtures
    //     with the HEAD panel components: 18 (11 Dimensions + 1 Assembly + the other sections).
    // - Move level via FloatingLevelSelector on HEAD: 2 steps (open Level height popover + edit Level height),
    //   4 controls inside popover (1 SliderControl + 3 preset buttons).
    const HEAD_BASELINE = {
      placeWallClicks: 2,
      changeWallHeightSteps: 2,
      placeWallAndChangeHeightTotalSteps: 4,
      wallPanelSections: 8,
      wallPanelDimensionsRows: 11,
      wallPanelTotalRows: 18,
      moveLevelSteps: 2,
      moveLevelPopoverControls: 4,
    } as const

    // ─── 3D: real wall drawing -> select wall -> measure WallPanel -> change height ───
    {
      const f = seedBuildingScene()
      useEditor.getState().setViewLayout(sceneLayout('3d'))
      useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
      selectWallDrawVariant('walls')

      let canvas: EventTarget | null = null
      function CanvasProbe() {
        canvas = useThree((state) => state.gl.domElement)
        return null
      }
      const grid = (x: number, z: number): GridEvent => ({
        position: [x, 0, z],
        localPosition: [x, 0, z],
        nativeEvent: {
          target: canvas,
          button: 0,
          detail: 1,
        } as unknown as GridEvent['nativeEvent'],
      })

      const htmlSpy = jest
        .spyOn(Html as unknown as { render: () => React.ReactNode }, 'render')
        .mockImplementation(() => null)
      const renderer = await r3fCreate(
        <RegistryToolProvider
          value={{
            activeLevelId: f.level1.id,
            isCameraDragging: () => false,
            sceneApi: createSceneApi(),
            selectNode: () => {},
            unit: 'metric',
          }}
        >
          <CanvasProbe />
          <DrawingFamilyTool />
        </RegistryToolProvider>,
      )

      const wallsBefore = new Set(
        Object.values(useScene.getState().nodes)
          .filter((n) => n.type === 'wall')
          .map((n) => n.id),
      )
      let steps3d = 0
      try {
        // Gesture step 1: click wall start.
        await r3fAct(async () => clickOn('grid:click', grid(1, 2)))
        steps3d++
        await r3fAct(async () => emitter.emit('grid:move', grid(5, 2)))
        // Gesture step 2: click wall end -> creates wall.
        await r3fAct(async () => clickOn('grid:click', grid(5, 2)))
        steps3d++
      } finally {
        await renderer.unmount()
        htmlSpy.mockRestore()
      }

      const placedWall3d = Object.values(useScene.getState().nodes).find(
        (n): n is WallNode => n.type === 'wall' && !wallsBefore.has(n.id),
      )
      expect(placedWall3d).toBeDefined()
      expect(steps3d).toBeLessThanOrEqual(HEAD_BASELINE.placeWallClicks)

      useEditor.setState({ mode: 'select', tool: null } as never)
      useViewer.getState().setSelection({
        buildingId: f.building.id,
        levelId: f.level1.id,
        selectedIds: [placedWall3d!.id],
      })
      await act(async () => {
        root.render(
          <InspectedNodesContext.Provider value={[placedWall3d!.id]}>
            <ParametricInspector />
          </InspectedNodesContext.Provider>,
        )
      })

      const beforeEdit3d = measureInspectorStructure(container)
      expect(beforeEdit3d.sections).toBe(HEAD_BASELINE.wallPanelSections)
      // Length, Height, End height offset, Bottom, Thickness, Reference and Curve, each one row
      // (Bottom and Reference used to be a caption and a control).
      expect(beforeEdit3d.dimensionsRows).toBeGreaterThanOrEqual(7)
      expect(beforeEdit3d.dimensionsRows).toBeLessThanOrEqual(HEAD_BASELINE.wallPanelDimensionsRows)
      expect(beforeEdit3d.totalRows).toBeGreaterThanOrEqual(15)
      expect(beforeEdit3d.totalRows).toBeLessThanOrEqual(HEAD_BASELINE.wallPanelTotalRows)
      expect(container.querySelectorAll('[data-intent-chip]').length).toBe(0)
      expect(container.querySelectorAll('[data-intent-reset]').length).toBe(0)

      // Gesture step 3: change height directly in 1 step (HEAD took 2 steps).
      await editSliderByLabel('Height', '3.4')
      steps3d++
      expect(steps3d).toBeLessThanOrEqual(HEAD_BASELINE.placeWallAndChangeHeightTotalSteps)
      expect((useScene.getState().nodes[placedWall3d!.id] as WallNode).height).toBeCloseTo(3.4, 4)

      // Even after entering custom height (with inline "Follows level" reset), total rows stay <= HEAD.
      const afterEdit3d = measureInspectorStructure(container)
      expect(afterEdit3d.dimensionsRows).toBeLessThanOrEqual(HEAD_BASELINE.wallPanelDimensionsRows)
      expect(afterEdit3d.totalRows).toBeLessThanOrEqual(HEAD_BASELINE.wallPanelTotalRows)
      await act(async () => {
        root.render(<></>)
      })
    }

    // ─── 2D: real plan gesture -> select wall -> measure WallPanel -> change height ───
    {
      const f = seedBuildingScene()
      useEditor.getState().setViewLayout(sceneLayout('2d'))
      useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
      selectWallDrawVariant('rectangle')

      await act(async () => {
        root.render(
          <svg>
            <FloorplanRenderProvider sceneRotationDeg={0} unitsPerPixel={0.01}>
              <DrawingFamilyTool headless />
            </FloorplanRenderProvider>
          </svg>,
        )
      })
      const wallsBefore = new Set(
        Object.values(useScene.getState().nodes)
          .filter((n) => n.type === 'wall')
          .map((n) => n.id),
      )
      let steps2d = 0
      const planCorner = async (x: number, z: number) => {
        const at = {
          position: [x, 0, z],
          localPosition: [x, 0, z],
          nativeEvent: { button: 0, detail: 1 },
        } as never
        await act(async () => {
          emitter.emit('grid:move', at)
          clickOn('grid:click', at)
        })
        steps2d++
      }
      await planCorner(1, 2)
      await planCorner(5, 6)

      const placedWall2d = Object.values(useScene.getState().nodes).find(
        (n): n is WallNode => n.type === 'wall' && !wallsBefore.has(n.id),
      )
      expect(placedWall2d).toBeDefined()
      expect(steps2d).toBeLessThanOrEqual(HEAD_BASELINE.placeWallClicks)

      useEditor.setState({ mode: 'select', tool: null } as never)
      useViewer.getState().setSelection({
        buildingId: f.building.id,
        levelId: f.level1.id,
        selectedIds: [placedWall2d!.id],
      })
      await act(async () => {
        root.render(
          <InspectedNodesContext.Provider value={[placedWall2d!.id]}>
            <ParametricInspector />
          </InspectedNodesContext.Provider>,
        )
      })

      const beforeEdit2d = measureInspectorStructure(container)
      expect(beforeEdit2d.sections).toBe(HEAD_BASELINE.wallPanelSections)
      expect(beforeEdit2d.dimensionsRows).toBeGreaterThanOrEqual(7)
      expect(beforeEdit2d.dimensionsRows).toBeLessThanOrEqual(HEAD_BASELINE.wallPanelDimensionsRows)
      expect(beforeEdit2d.totalRows).toBeGreaterThanOrEqual(15)
      expect(beforeEdit2d.totalRows).toBeLessThanOrEqual(HEAD_BASELINE.wallPanelTotalRows)
      expect(container.querySelectorAll('[data-intent-chip]').length).toBe(0)

      // Gesture step 3: change height directly in 1 step.
      await editSliderByLabel('Height', '3.4')
      steps2d++
      expect(steps2d).toBeLessThanOrEqual(HEAD_BASELINE.placeWallAndChangeHeightTotalSteps)
      expect((useScene.getState().nodes[placedWall2d!.id] as WallNode).height).toBeCloseTo(3.4, 4)
      await act(async () => {
        root.render(<></>)
      })
    }

    // ─── 2D and 3D: "move level" (FloatingLevelSelector height popover & edit) ───
    for (const view of ['2d', '3d'] as const) {
      const f = seedBuildingScene()
      useEditor.getState().setViewLayout(sceneLayout(view))
      await act(async () => {
        root.render(<FloatingLevelSelector />)
      })

      let levelSteps = 0
      const levelHeightTrigger = container.querySelector(
        'button[title="Level height"]',
      ) as HTMLButtonElement | null
      expect(levelHeightTrigger).not.toBeNull()
      // Step 1: open Level height popover.
      await act(async () => {
        levelHeightTrigger!.click()
      })
      levelSteps++

      const levelHeightEditBtn = document.querySelector(
        'button[aria-label="Edit Level height"]',
      ) as HTMLButtonElement | null
      expect(levelHeightEditBtn).not.toBeNull()
      const popoverContent = levelHeightEditBtn!.closest(
        '[role="dialog"], [data-radix-popper-content-wrapper]',
      )
      const popoverButtons = popoverContent ? popoverContent.querySelectorAll('button').length : 0
      // 1 slider edit button + 3 preset buttons = 4 controls (exact HEAD baseline).
      expect(popoverButtons).toBe(HEAD_BASELINE.moveLevelPopoverControls)
      expect(document.querySelectorAll('[data-intent-chip]').length).toBe(0)

      // Step 2: submit updated Level height.
      await act(async () => {
        levelHeightEditBtn!.click()
      })
      const levelInput = document.querySelector(
        'input[aria-label="Level height"]',
      ) as HTMLInputElement
      await typeAndSubmitInput(levelInput, '3.5')
      levelSteps++

      expect(levelSteps).toBeLessThanOrEqual(HEAD_BASELINE.moveLevelSteps)
      expect(
        (useScene.getState().nodes[f.level3.id] as { height?: number }).height ??
          (useScene.getState().nodes[f.level1.id] as { height?: number }).height,
      ).toBeCloseTo(3.5, 4)

      await act(async () => {
        root.render(<></>)
      })
    }
  })

  test('the level menu closes when an entry is pressed, so the next undo reaches the scene', async () => {
    seedBuildingScene()
    await act(async () => root.render(<FloatingLevelSelector />))
    const levels = useScene.document.byKind('level').length
    const button = (name: string) =>
      [...document.querySelectorAll('button')].find(
        (b) => b.getAttribute('aria-label')?.endsWith(name) || b.textContent?.trim() === name,
      )
    await act(async () => button('options')!.click())
    await act(async () => button('Duplicate level')!.click())
    expect(useScene.document.byKind('level')).toHaveLength(levels + 1)
    expect(button('Duplicate level')).toBeUndefined()
  })
})

test('a wall whose top follows a storey someone else raises keeps the height in hand', () => {
  const f = seedBuildingScene()
  useScene.getState().updateNode(f.wall.id, {
    top: { target: f.level3.id, feature: 'top', offset: 0.2 },
  } as never)
  const wall = () => useScene.document.get(f.wall.id) as WallNode
  const was = wall().height!
  const session = createDragSession<null, number>(
    {
      begin: () => null,
      preview: (_, point) => point[0],
      apply: (height, _, scene) => {
        const top = { target: f.level3.id, feature: 'top', offset: 2.8 }
        scene.update(f.wall.id, { height, top } as Partial<AnyNode>)
        return [f.wall.id]
      },
      cancel: () => {},
    },
    createSceneApi(useScene),
  )
  session.start({ node: wall(), point: [0, 0] })
  session.move([12, 0], { shift: false, alt: false, ctrl: false, meta: false })
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNode(f.level3.id, { height: 3.2 } as never),
  )
  expect(wall().height).not.toBe(was)
  expect(session.commit()).toBe(true)
  expect(wall().height).toBeCloseTo(12)
})
