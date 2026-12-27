import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNodeId,
  BoxVentNode,
  BuildingNode,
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
import { boxVentDefinition } from './definition'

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
    boxVentDefinition,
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

function seedBoxVent(
  overrides: Partial<BoxVentNode> = {},
  segmentOverrides: Partial<RoofSegmentNode> = {},
) {
  const building = BuildingNode.parse({ id: 'building_bvent', children: [] })
  const level = LevelNode.parse({
    id: 'level_bvent',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const roof = RoofNode.parse({ id: 'roof_bvent', parentId: level.id, children: [] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_bvent',
    parentId: roof.id,
    width: 6,
    depth: 4,
    wallHeight: 3,
    roofHeight: 2,
    children: [],
    ...segmentOverrides,
  })
  const vent = BoxVentNode.parse({
    id: 'bvent_test',
    parentId: segment.id,
    roofSegmentId: segment.id,
    style: 'cap',
    width: 0.4,
    depth: 0.4,
    height: 0.2,
    hoodOverhang: 0.04,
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
        clientX: 100 + deltaX / 2,
        pointerId: 1,
        bubbles: true,
      }) as never,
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

describe('box-vent generated inspector', () => {
  test('leaves customInspector with 0 custom rows and valid box/cap/dome style enum', () => {
    expect(boxVentDefinition.parametrics?.customPanel).toBeUndefined()
    const fields = boxVentDefinition.parametrics?.groups.flatMap((g) => g.fields) ?? []
    expect(fields.filter((f) => f.kind === 'custom')).toHaveLength(0)
    const style = fields.find((f) => f.key === 'style')
    expect(style?.kind === 'enum' ? style.options : []).toEqual(['box', 'cap', 'dome'])
  })

  test('dome style shows Hood overhang (not Base flange) and enforces all 6 dynamic bounds', async () => {
    const { vent } = seedBoxVent({ style: 'cap', width: 0.4, depth: 0.3, height: 0.2 })
    await renderInspector(vent.id)

    // Cap style: hoodOverhang max = max(0.02, width=0.4) = 0.4; capHeight max = height - 0.01 = 0.19; capGap max = height - capHeight - 0.005
    await editSlider('Hood overhang', '1.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).hoodOverhang).toBeCloseTo(0.4, 5)

    await editSlider('Cap height', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).capHeight).toBeCloseTo(0.19, 5)

    await editSlider('Cap height', '0.07')
    await editSlider('Cap gap', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).capGap).toBeCloseTo(0.125, 5)

    // Switch to dome style -> Hood overhang (NOT Base flange) capped at 0.2
    const domeBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Dome',
    )
    expect(domeBtn).toBeDefined()
    await act(async () => domeBtn!.click())
    expect(container.querySelector('button[aria-label="Edit Base flange"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Edit Hood overhang"]')).not.toBeNull()
    await editSlider('Hood overhang', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).hoodOverhang).toBeCloseTo(0.2, 5)

    // Switch to box style -> baseInset, baseHeight, cornerBevel dynamic maxima
    const boxBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Box',
    )
    expect(boxBtn).toBeDefined()
    await act(async () => boxBtn!.click())
    expect(container.querySelector('button[aria-label="Edit Hood overhang"]')).toBeNull()

    await editSlider('Base inset', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).baseInset).toBeCloseTo(0.145, 5)

    await editSlider('Base inset', '0.06')
    await editSlider('Base height', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).baseHeight).toBeCloseTo(0.195, 5)

    await editSlider('Corner bevel', '0.5')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).cornerBevel).toBeCloseTo(0.089, 5)
  })

  test('clamps host-bounded position and converts rotation degrees/radians', async () => {
    const { vent } = seedBoxVent()
    await renderInspector(vent.id)

    await editSlider('X', '9')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).position[0]).toBeCloseTo(3, 5)

    await editSlider('Z', '-9')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).position[2]).toBeCloseTo(-2, 5)

    await editSlider('Rotation', '90')
    expect((useScene.getState().nodes[vent.id] as BoxVentNode).rotation).toBeCloseTo(Math.PI / 2, 5)
  })

  test('editing position and rotation on a surface-bound box-vent updates the binding instead of reverting', async () => {
    const { segment, vent } = seedBoxVent({
      surfaceBinding: {
        target: 'rseg_bvent',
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
    expect(segment.id).toBe('rseg_bvent')
    await renderInspector(vent.id)

    await editSlider('X', '1.25')
    const afterX = useScene.getState().nodes[vent.id] as BoxVentNode
    expect(afterX.position[0]).toBeCloseTo(1.25, 3)
    expect(afterX.surfaceBinding?.u).toBeCloseTo(1.25, 3)

    await editSlider('Rotation', '45')
    const afterRot = useScene.getState().nodes[vent.id] as BoxVentNode
    expect(afterRot.rotation).toBeCloseTo(Math.PI / 4, 3)
    expect(afterRot.surfaceRotation).toBeCloseTo(Math.PI / 4, 3)
  })

  test('bound Y edit inverts full offset surface pose and subsequent edits at nonzero offset do not drift', async () => {
    const { vent } = seedBoxVent(
      {
        surfaceBinding: {
          target: 'rseg_bvent',
          feature: 'slope:front',
          u: 0,
          v: 1,
          offset: 0,
          pose: 'normal',
        },
        surfaceRotation: 0,
        position: [0, 4, 1],
        rotation: 0,
      },
      { roofType: 'gable', width: 6, depth: 4, wallHeight: 3, pitch: 45 },
    )
    await renderInspector(vent.id)

    clearSceneHistory()
    await editSlider('Y', '5')
    const afterY = useScene.getState().nodes[vent.id] as BoxVentNode
    expect(afterY.position[0]).toBeCloseTo(0, 4)
    expect(afterY.position[1]).toBeCloseTo(5, 4)
    expect(afterY.position[2]).toBeCloseTo(1, 4)
    expect(afterY.surfaceBinding?.feature).toBe('slope:front')
    expect(afterY.surfaceBinding?.offset).toBeCloseTo(Math.SQRT1_2, 4)
    expect(afterY.surfaceBinding?.v).toBeCloseTo(0.5, 4)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // Subsequent X edit at nonzero offset keeps Y and Z exact (no drift)
    await editSlider('X', '1.25')
    const afterX = useScene.getState().nodes[vent.id] as BoxVentNode
    expect(afterX.position[0]).toBeCloseTo(1.25, 4)
    expect(afterX.position[1]).toBeCloseTo(5, 4)
    expect(afterX.position[2]).toBeCloseTo(1, 4)
    expect(afterX.surfaceBinding?.offset).toBeCloseTo(Math.SQRT1_2, 4)

    // Subsequent Z edit at nonzero offset lands at exact Z while keeping the normal offset
    await editSlider('Z', '1.5')
    const afterZ = useScene.getState().nodes[vent.id] as BoxVentNode
    expect(afterZ.position[0]).toBeCloseTo(1.25, 4)
    expect(afterZ.position[1]).toBeCloseTo(4.5, 4)
    expect(afterZ.position[2]).toBeCloseTo(1.5, 4)
    expect(afterZ.surfaceBinding?.offset).toBeCloseTo(Math.SQRT1_2, 4)

    // Drag preview on Y uses the same resolved offset pose with zero store writes
    clearSceneHistory()
    const yBtn = container.querySelector('button[aria-label="Edit Y"]') as HTMLButtonElement
    const yHandle = yBtn.closest('.group')!.querySelector('.cursor-ew-resize') as HTMLElement
    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    await act(async () => {
      yHandle.dispatchEvent(
        new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }) as never,
      )
      yHandle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 140, pointerId: 1, bubbles: true }) as never,
      )
    })
    expect(storeWrites).toBe(0)
    const livePreview = useLiveNodeOverrides.getState().get(vent.id) as
      | Partial<BoxVentNode>
      | undefined
    expect(livePreview?.position?.[0]).toBeCloseTo(1.25, 4)
    expect(livePreview?.position?.[1]).toBeCloseTo(5, 4)
    expect(livePreview?.position?.[2]).toBeCloseTo(1.5, 4)
    await act(async () => {
      yHandle.dispatchEvent(
        new dom.PointerEvent('pointerup', { clientX: 140, pointerId: 1, bubbles: true }) as never,
      )
    })
    stop()
    const afterDrag = useScene.getState().nodes[vent.id] as BoxVentNode
    expect(afterDrag.position[0]).toBeCloseTo(livePreview!.position![0], 4)
    expect(afterDrag.position[1]).toBeCloseTo(livePreview!.position![1], 4)
    expect(afterDrag.position[2]).toBeCloseTo(livePreview!.position![2], 4)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('crossing a gable ridge or hip boundary rebinds to the new face with its rotation', async () => {
    const { vent } = seedBoxVent(
      {
        surfaceBinding: {
          target: 'rseg_bvent',
          feature: 'slope:front',
          u: 0,
          v: 1,
          offset: 0,
          pose: 'normal',
        },
        surfaceRotation: 0,
        position: [0, 4, 1],
        rotation: 0,
      },
      { roofType: 'gable', width: 6, depth: 4, wallHeight: 3, pitch: 45 },
    )
    await renderInspector(vent.id)

    // Preview while dragging Z across the ridge matches the committed back-slope pose
    clearSceneHistory()
    const zButton = container.querySelector('button[aria-label="Edit Z"]') as HTMLButtonElement
    const zHandle = zButton.closest('.group')?.querySelector('.cursor-ew-resize') as HTMLElement
    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    await act(async () => {
      zHandle.dispatchEvent(
        new dom.PointerEvent('pointerdown', { clientX: 200, pointerId: 1, bubbles: true }) as never,
      )
      // deltaX = -160 => -40 steps * 0.05m = -2.0m => Z = 1 - 2 = -1
      zHandle.dispatchEvent(
        new dom.PointerEvent('pointermove', { clientX: 40, pointerId: 1, bubbles: true }) as never,
      )
    })
    expect(storeWrites).toBe(0)
    const preview = useLiveNodeOverrides.getState().get(vent.id) as Partial<BoxVentNode> | undefined
    expect(preview?.surfaceBinding?.feature).toBe('slope:back')
    expect(preview?.position?.[1]).toBeCloseTo(4, 4)
    expect(preview?.position?.[2]).toBeCloseTo(-1, 4)
    expect(Math.abs(preview?.rotation ?? 0)).toBeCloseTo(Math.PI, 4)
    await act(async () => {
      zHandle.dispatchEvent(
        new dom.PointerEvent('pointerup', { clientX: 40, pointerId: 1, bubbles: true }) as never,
      )
    })
    stop()

    const afterBack = useScene.getState().nodes[vent.id] as BoxVentNode
    expect(afterBack.surfaceBinding?.feature).toBe('slope:back')
    expect(afterBack.position[0]).toBeCloseTo(0, 4)
    expect(afterBack.position[1]).toBeCloseTo(4, 4)
    expect(afterBack.position[2]).toBeCloseTo(-1, 4)
    expect(Math.abs(afterBack.rotation)).toBeCloseTo(Math.PI, 4)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    await act(async () => {
      useScene.temporal.getState().undo()
    })
    const undone = useScene.getState().nodes[vent.id] as BoxVentNode
    expect(undone.surfaceBinding?.feature).toBe('slope:front')
    expect(undone.position[2]).toBeCloseTo(1, 4)
    expect(undone.rotation).toBeCloseTo(0, 4)
  })

  test('crossing a hip boundary rebinds to slope:right and slope:left with their rotations', async () => {
    const { vent: hipVent } = seedBoxVent(
      {
        surfaceBinding: {
          target: 'rseg_bvent',
          feature: 'slope:front',
          u: 0,
          v: 1,
          offset: 0,
          pose: 'normal',
        },
        surfaceRotation: 0,
        position: [0, 4, 1],
        rotation: 0,
      },
      { roofType: 'hip', width: 6, depth: 4, wallHeight: 3, pitch: 45 },
    )
    await renderInspector(hipVent.id)

    await editSlider('X', '2.5')
    const afterRight = useScene.getState().nodes[hipVent.id] as BoxVentNode
    expect(afterRight.surfaceBinding?.feature).toBe('slope:right')
    expect(afterRight.position[0]).toBeCloseTo(2.5, 4)
    expect(afterRight.position[1]).toBeCloseTo(3.5, 4)
    expect(afterRight.position[2]).toBeCloseTo(1, 4)
    expect(afterRight.rotation).toBeCloseTo(Math.PI / 2, 4)

    await editSlider('X', '-2.5')
    const afterLeft = useScene.getState().nodes[hipVent.id] as BoxVentNode
    expect(afterLeft.surfaceBinding?.feature).toBe('slope:left')
    expect(afterLeft.position[0]).toBeCloseTo(-2.5, 4)
    expect(afterLeft.position[1]).toBeCloseTo(3.5, 4)
    expect(afterLeft.position[2]).toBeCloseTo(1, 4)
    expect(afterLeft.rotation).toBeCloseTo(-Math.PI / 2, 4)
  })

  test('every slider drag previews without store writes and commits in one undo step', async () => {
    const { vent } = seedBoxVent({ style: 'cap' })
    await renderInspector(vent.id)
    const read = (key: keyof BoxVentNode) => () =>
      (useScene.getState().nodes[vent.id] as BoxVentNode)[key]

    for (const [label, key] of [
      ['Width', 'width'],
      ['Depth', 'depth'],
      ['Height', 'height'],
      ['Hood overhang', 'hoodOverhang'],
      ['Cap height', 'capHeight'],
      ['Cap gap', 'capGap'],
      ['Top taper', 'topTaper'],
      ['X', 'position'],
      ['Y', 'position'],
      ['Z', 'position'],
      ['Rotation', 'rotation'],
    ] as const) {
      await assertDragCommitsInOneUndoStep(vent.id, label, read(key))
    }
  })
})
