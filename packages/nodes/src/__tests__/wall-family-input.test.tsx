import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { initializeWallLayout } from '@pascal-app/core'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  createSceneApi,
  DoorNode,
  type FloorplanPalette,
  LevelNode,
  nodeRegistry,
  registerNode,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { planCornerWindow } from '@pascal-app/core/building'
import {
  getMovingNode,
  InspectedNodesContext,
  Inspector,
  SelectionManager,
  sceneLayout,
  useEditor,
  useInspectorExpanded,
  useInteractionScope,
} from '@pascal-app/editor'
import { useNodeEvents, useViewer } from '@pascal-app/viewer'
import { create } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Object3D, Vector3 } from 'three'
import { FloorplanHandleLayer } from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { FloorplanRenderProvider } from '../../../editor/src/components/editor-2d/floorplan-render-context'
import { builtinPlugin } from '../index'
import { wallHandles } from '../wall/handles'

let dom: Window
let root: Root
let container: HTMLElement
let restore: () => Promise<void>

const building = BuildingNode.parse({ id: 'building_wf', children: ['level_wf'] })
const level = LevelNode.parse({ id: 'level_wf', parentId: building.id, level: 0, height: 3 })

beforeEach(() => {
  jest.useFakeTimers()
  dom = new Window({ url: 'http://localhost/' })
  Object.assign(dom.HTMLElement.prototype, {
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
  })
  const replaced: Record<string, unknown> = {
    window: dom,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  }
  for (const name of [
    'document',
    'Element',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLCanvasElement',
    'SVGElement',
    'Node',
    'NodeFilter',
    'Event',
    'CustomEvent',
    'MouseEvent',
    'PointerEvent',
    'KeyboardEvent',
    'FocusEvent',
  ])
    replaced[name] = Reflect.get(dom, name)
  const globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  const stores = [useScene, useViewer, useEditor, useInspectorExpanded, useInteractionScope]
  const saved = stores.map((store) => store.getState())
  const restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes!) registerNode(definition as never)

  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  useEditor.setState({
    mode: 'select',
    phase: 'building',
    tool: null,
    workspaceMode: 'edit',
    viewLayouts: { edit: sceneLayout('split') },
  })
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
    stores.forEach((store, index) => {
      ;(store.setState as (state: unknown) => void)(saved[index])
    })
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})
afterEach(() => restore())

const node = <T extends AnyNode>(id: string) => useScene.getState().nodes[id as AnyNodeId] as T
const undo = () => act(async () => useScene.temporal.getState().undo())
const undoSteps = () => useScene.temporal.getState().pastStates.length

function seed(nodes: AnyNode[]) {
  useScene
    .getState()
    .setScene({ [building.id]: { ...building }, [level.id]: { ...level, children: [] } } as never, [
      building.id,
    ])
  useScene.getState().applyNodeChanges({
    create: nodes.map((node) => ({ node, parentId: (node.parentId ?? level.id) as AnyNodeId })),
  })
  useScene.getState().invalidateHydration()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  clearSceneHistory()
}

async function inspect(id: string) {
  useViewer.getState().setSelection({ selectedIds: [id as AnyNodeId] })
  await act(async () =>
    root.render(
      <InspectedNodesContext.Provider value={[id as AnyNodeId]}>
        <Inspector nodeId={id as AnyNodeId} />
      </InspectedNodesContext.Provider>,
    ),
  )
}

const section = (title: string) =>
  container.querySelector(`[data-panel-section="${title}"]`) as HTMLElement
const labels = (scope: ParentNode = container) =>
  [...scope.querySelectorAll('button')].map((button) => button.textContent?.trim() ?? '')
async function press(text: string, scope: ParentNode = container) {
  const button = [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
  if (!button) throw new Error(`no "${text}" among ${labels(scope).join(' | ')}`)
  await act(async () => button.click())
}
/** Drags a slider by `pixels`, or stops before letting go. */
async function slide(label: string, pixels: number, release: 'up' | 'escape' | 'blur' | 'hold') {
  const row = container.querySelector(`button[aria-label="Edit ${label}"]`)?.closest('.group')
  const handle = row?.querySelector('.cursor-ew-resize')
  if (!handle) throw new Error(`no slider "${label}"`)
  const send = (type: string, x: number) =>
    act(async () => {
      handle.dispatchEvent(
        new dom.PointerEvent(type, { clientX: x, pointerId: 7, bubbles: true }) as never,
      )
    })
  await send('pointerdown', 100)
  await send('pointermove', 100 + pixels / 2)
  await send('pointermove', 100 + pixels)
  if (release === 'up') await send('pointerup', 100 + pixels)
  if (release === 'escape')
    await act(async () => {
      dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
  if (release === 'blur')
    await act(async () => {
      dom.dispatchEvent(new dom.Event('blur'))
    })
}

/** Types into a slider, as a person does. */
async function type(label: string, value: string) {
  const edit = container.querySelector(`button[aria-label="Edit ${label}"]`) as HTMLButtonElement
  await act(async () => edit.click())
  const input = container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement
  await act(async () => {
    input.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      value,
    )
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
    input.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '0', bubbles: true }) as never)
  })
  await act(async () => {
    input.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
}

const wall = (id: string, start: [number, number], end: [number, number], data = {}) =>
  WallNode.parse({ id, parentId: level.id, start, end, ...data })
const door = (data = {}) =>
  DoorNode.parse({
    id: 'door_wf',
    parentId: 'wall_a',
    wallId: 'wall_a',
    doorType: 'hinged',
    position: [2, 1.05, 0],
    ...data,
  })

describe('door inspector', () => {
  test('a slider previews without writing, and commits one undo step on release', async () => {
    seed([wall('wall_a', [0, 0], [6, 0]), door({ width: 0.9 })])
    await inspect('door_wf')
    let writes = 0
    const stop = useScene.subscribe((state, before) => {
      if (state.nodes !== before.nodes) writes++
    })
    await slide('Width', 40, 'hold')
    expect(writes).toBe(0)
    expect(useLiveNodeOverrides.getState().get('door_wf' as AnyNodeId)?.width).toBeGreaterThan(0.9)
    stop()
    await inspect('wall_a')
    expect(useLiveNodeOverrides.getState().get('door_wf' as AnyNodeId)).toBeUndefined()
    expect(node<DoorNode>('door_wf').width).toBe(0.9)

    await inspect('door_wf')
    await slide('Width', 40, 'up')
    expect(node<DoorNode>('door_wf').width).toBeGreaterThan(0.9)
    expect(undoSteps()).toBe(1)
    await undo()
    expect(node<DoorNode>('door_wf').width).toBe(0.9)
  })

  for (const way of ['escape', 'blur'] as const)
    test(`${way} takes a slider back`, async () => {
      seed([wall('wall_a', [0, 0], [6, 0]), door({ width: 0.9 })])
      await inspect('door_wf')
      await slide('Width', 40, way)
      expect(useLiveNodeOverrides.getState().get('door_wf' as AnyNodeId)).toBeUndefined()
      expect(node<DoorNode>('door_wf').width).toBe(0.9)
      expect(undoSteps()).toBe(0)
    })

  test('a type, a style and Add segment each take one click and one undo', async () => {
    seed([wall('wall_a', [0, 0], [6, 0]), door()])
    await inspect('door_wf')
    await press('Double', section('Type'))
    expect(node<DoorNode>('door_wf').doorType).toBe('double')
    await press('Shaker', section('Style'))
    const styled = node<DoorNode>('door_wf').segments
    await press('+ Add segment')
    expect(node<DoorNode>('door_wf').segments).toHaveLength(styled.length + 1)
    expect(undoSteps()).toBe(3)
    await undo()
    expect(node<DoorNode>('door_wf').segments).toEqual(styled)
  })

  test('a door left open shows its new swing instead of the live pose', async () => {
    seed([wall('wall_a', [0, 0], [6, 0]), door()])
    useInteractive.getState().setDoorOpenState('door_wf' as AnyNodeId, { swingAngle: 1 } as never)
    await inspect('door_wf')
    await slide('Open', 40, 'up')
    expect(node<DoorNode>('door_wf').swingAngle).toBeGreaterThan(0)
    expect(useInteractive.getState().doors?.['door_wf' as AnyNodeId]).toBeUndefined()
  })

  for (const way of ['escape', 'blur'] as const)
    test(`${way} on Open leaves a door that stood open as it stood`, async () => {
      seed([wall('wall_a', [0, 0], [6, 0]), door()])
      const id = 'door_wf' as AnyNodeId
      useInteractive.getState().setDoorOpenState(id, { swingAngle: 1 } as never)
      await inspect(id)
      await slide('Open', 40, 'hold')
      // The live pose gives way to what is dragged.
      expect(useInteractive.getState().doors[id]).toBeUndefined()
      await slide('Open', 60, way)
      expect(useInteractive.getState().doors[id]).toEqual({ swingAngle: 1 })
      expect(undoSteps()).toBe(0)
    })

  test('Escape on a window row gives back its sash, its shutters and the motion under way', async () => {
    const id = 'window_wf' as AnyNodeId
    seed([
      wall('wall_a', [0, 0], [6, 0]),
      WindowNode.parse({
        id,
        parentId: 'wall_a',
        wallId: 'wall_a',
        windowType: 'casement',
        position: [2, 1.5, 0],
      }),
    ])
    const interactive = useInteractive.getState()
    interactive.setWindowOpenState(id, { operationState: 0.7, shutterOpen: 0.2 })
    interactive.setMechanismPart(id, 'shutters', true)
    interactive.startWindowAnimation(id, {
      field: 'operationState',
      from: 0.7,
      to: 1,
      startedAt: null,
      durationMs: 500,
      persist: false,
    })
    const { windows, windowAnimations, mechanismParts } = useInteractive.getState()
    await inspect(id)
    await slide('Open', 40, 'hold')
    expect(useInteractive.getState().windowAnimations[id]).toBeUndefined()
    await slide('Open', 40, 'escape')
    expect(useInteractive.getState()).toMatchObject({ windows, windowAnimations, mechanismParts })
  })

  test('a segment row held while someone takes a segment away lets go of it', async () => {
    const segment = (inset: number) => ({
      type: 'panel' as const,
      heightRatio: 1 / 3,
      columnRatios: [1],
      dividerThickness: 0.03,
      panelDepth: 0.01,
      panelInset: inset,
    })
    seed([
      wall('wall_a', [0, 0], [6, 0]),
      door({ segments: [segment(0.02), segment(0.03), segment(0.04)] }),
    ])
    await inspect('door_wf')
    const rows = [...container.querySelectorAll('button[aria-label="Edit Inset"]')]
    const handle = rows[1]!.closest('.group')!.querySelector('.cursor-ew-resize')!
    const send = (type: string, x: number) =>
      act(async () => {
        handle.dispatchEvent(
          new dom.PointerEvent(type, { clientX: x, pointerId: 7, bubbles: true }) as never,
        )
      })
    await send('pointerdown', 100)
    await send('pointermove', 140)
    const left = node<DoorNode>('door_wf').segments.slice(1)
    await act(async () =>
      useScene.getState().updateNode('door_wf' as AnyNodeId, { segments: left }),
    )
    await send('pointerup', 140)
    expect(node<DoorNode>('door_wf').segments).toEqual(left)
    expect(useLiveNodeOverrides.getState().get('door_wf')).toBeUndefined()
  })

  test('a share typed for one column is the share it gets; the others make room', async () => {
    const id = 'window_wf' as AnyNodeId
    seed([
      wall('wall_a', [0, 0], [6, 0]),
      WindowNode.parse({
        id,
        parentId: 'wall_a',
        wallId: 'wall_a',
        position: [2, 1.5, 0],
        columnRatios: [1 / 3, 1 / 3, 1 / 3],
      }),
    ])
    await inspect(id)
    const shares = () => {
      const { columnRatios } = node<WindowNode>(id)
      const sum = columnRatios.reduce((total, share) => total + share, 0)
      return columnRatios.map((share) => Math.round((share / sum) * 1000) / 10)
    }
    await type('C1', '80')
    expect(shares()).toEqual([80, 5, 15])
    await type('C1', '40')
    expect(shares()).toEqual([40, 45, 15])
    // As much as there is once the others keep the least they may have.
    await type('C3', '99')
    expect(shares()).toEqual([5, 5, 90])
  })

  test('the hardware finish row paints the slot', async () => {
    seed([wall('wall_a', [0, 0], [6, 0]), door({ slots: { hardware: 'library:metal-black' } })])
    await inspect('door_wf')
    expect(container.querySelector('[data-finish-swatch="Finish"]')).not.toBeNull()
  })

  test('a frame depth set by hand goes back to following the wall', async () => {
    seed([wall('wall_a', [0, 0], [6, 0]), door({ frameDepth: 0.3 })])
    await inspect('door_wf')
    await press('Follows the wall', section('Frame'))
    expect(node<DoorNode>('door_wf').frameDepth).toBeUndefined()
    await press('Custom', section('Frame'))
    expect(node<DoorNode>('door_wf').frameDepth).toBeGreaterThan(0)
  })
})

/** Two walls meeting at (6, 0) with a window wrapped round their corner. */
function seedCorner() {
  const walls = [wall('wall_a', [0, 0], [6, 0]), wall('wall_b', [6, 0], [6, 5])]
  initializeWallLayout(walls)
  seed(walls)
  const { windows } = planCornerWindow(useScene.getState().nodes, {
    corner: [6, 0],
    levelId: level.id,
    width: 1.2,
  })
  // Both sides name each other: they come in one step.
  useScene.getState().applyNodeChanges({
    create: windows.map((entry) => ({ node: entry, parentId: entry.parentId as AnyNodeId })),
  })
  clearSceneHistory()
  return windows.map((entry) => entry.id) as [string, string]
}

describe('corner window', () => {
  test('height, this side and the other side are one undo each, and keep the pair', async () => {
    const [a, b] = seedCorner()
    await inspect(a)
    await slide('Height', 40, 'up')
    expect(node<WindowNode>(b).height).toBe(node<WindowNode>(a).height)
    expect(node<WindowNode>(b).height).not.toBe(1.5)
    expect(undoSteps()).toBe(1)

    await slide('Other side', 40, 'hold')
    expect(useLiveNodeOverrides.getState().get(b as AnyNodeId)?.width).toBeGreaterThan(1.2)
    await slide('Other side', 40, 'up')
    expect(node<WindowNode>(a).width).toBe(1.2)
    const { width, position } = node<WindowNode>(b)
    expect(width).toBeGreaterThan(1.2)
    // It grows away from the corner, which is the start of its wall.
    expect(position[0] - width / 2).toBeCloseTo(0)
    expect(undoSteps()).toBe(2)
  })

  test('Unwrap frees both in one step, and Wrap the corner joins them again', async () => {
    const [a, b] = seedCorner()
    await inspect(a)
    await press('Unwrap')
    expect([node<WindowNode>(a).corner, node<WindowNode>(b).corner]).toEqual([undefined, undefined])
    expect(undoSteps()).toBe(1)
    expect(labels()).toContain('Wrap the corner')
    await press('Wrap the corner')
    expect(node<WindowNode>(a).corner?.partnerId).toBe(b)
    expect(node<WindowNode>(b).corner?.partnerId).toBe(a)
    expect(undoSteps()).toBe(2)
  })

  test('Wrap the corner goes when someone straightens the corner, and comes back with it', async () => {
    const [a] = seedCorner()
    await inspect(a)
    await press('Unwrap')
    expect(labels()).toContain('Wrap the corner')
    const turn = (end: [number, number]) =>
      act(async () => useScene.getState().updateNode('wall_b' as AnyNodeId, { end }))
    await turn([12, 0])
    expect(labels()).not.toContain('Wrap the corner')
    await turn([6, 5])
    expect(labels()).toContain('Wrap the corner')
  })

  test('a window away from any corner is not offered Wrap', async () => {
    seed([
      wall('wall_a', [0, 0], [6, 0]),
      wall('wall_b', [6, 0], [6, 5]),
      WindowNode.parse({
        id: 'window_wf',
        parentId: 'wall_a',
        wallId: 'wall_a',
        position: [3, 1.5, 0],
      }),
    ])
    await inspect('window_wf')
    expect(labels()).not.toContain('Wrap the corner')
  })
})

/** The plan's handles over the selection; the plan's metres are the pointer's pixels. */
async function mountPlan(extra?: ReactNode) {
  await act(async () =>
    root.render(
      <>
        <svg>
          <g data-floorplan-scene="">
            <FloorplanRenderProvider
              getSceneRotationDeg={() => 0}
              hatchPatternId="hatch"
              palette={{} as FloorplanPalette}
              sceneRotationDeg={0}
              unitsPerPixel={0.01}
            >
              <FloorplanHandleLayer />
            </FloorplanRenderProvider>
          </g>
        </svg>
        {extra}
      </>,
    ),
  )
  const scene = container.querySelector('[data-floorplan-scene]')!
  Object.assign(scene, { getScreenCTM: () => ({ inverse: () => ({}) }) })
  Object.assign(scene.parentElement!, {
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: this.x, y: this.y }
      },
    }),
  })
}
type Point = [number, number]
async function planPointer(type: string, target: EventTarget, at: Point, init = {}) {
  await act(async () => {
    target.dispatchEvent(
      new dom.PointerEvent(type, {
        bubbles: true,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: at[0],
        clientY: at[1],
        ...init,
      }) as never,
    )
  })
}
/** The drawn handles of a node with where each stands. */
const planHandles = (id: string) =>
  [...container.querySelectorAll(`[data-node-id="${id}"] > *`)].map((element) => ({
    element: (element.lastElementChild ?? element) as unknown as EventTarget,
    transform: element.getAttribute('transform'),
  }))

describe('corner window handles in plan', () => {
  test('the arrow at the corner sizes both sides and keeps them wrapped, in one undo', async () => {
    const [a, b] = seedCorner()
    useViewer.getState().setSelection({ selectedIds: [a as AnyNodeId] })
    await mountPlan()
    const handles = planHandles(a)
    expect(handles.length).toBeGreaterThan(0)
    const corner = handles.find(({ transform }) => {
      const [x] = (transform?.match(/-?[\d.]+/g) ?? []).map(Number)
      return x !== undefined && x > 6
    })
    expect(corner, handles.map((h) => h.transform).join(' ')).toBeDefined()
    await planPointer('pointerdown', corner!.element, [6.24, 0])
    await planPointer('pointermove', dom as never, [6.74, 0])
    expect(useLiveNodeOverrides.getState().get(b as AnyNodeId)?.width).toBeCloseTo(1.7)
    await planPointer('pointerup', dom as never, [6.74, 0])
    expect([node<WindowNode>(a).width, node<WindowNode>(b).width]).toEqual([
      expect.closeTo(1.7),
      expect.closeTo(1.7),
    ])
    expect(node<WindowNode>(a).corner?.partnerId).toBe(b)
    expect(node<WindowNode>(b).corner?.partnerId).toBe(a)
    expect(undoSteps()).toBe(1)
    await undo()
    expect([node<WindowNode>(a).width, node<WindowNode>(b).width]).toEqual([1.2, 1.2])
  })
})

describe('wall inspector', () => {
  const live = () => node<WallNode>('wall_a')
  async function choose(label: string, value: string) {
    const select = container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement
    if (!select) throw new Error(`no select "${label}"`)
    await act(async () => {
      select.value = value
      select.dispatchEvent(new dom.Event('change', { bubbles: true }) as never)
    })
  }

  test('every wall has a height; one that follows its level says so, and can go back to it', async () => {
    for (const data of [{}, { wallType: 'curtain', curtainWall: {} }]) {
      seed([wall('wall_a', [0, 0], [6, 0], data)])
      await inspect('wall_a')
      expect(section('Dimensions').textContent).toContain('Follows the level')
      await type('Height', '2.2')
      expect(live().height).toBeCloseTo(2.2)
      expect(undoSteps()).toBe(1)
      await act(async () =>
        (container.querySelector('[data-intent-reset="top"]') as HTMLButtonElement).click(),
      )
      expect(live().height).toBeUndefined()
      await act(async () => root.render(<></>))
    }
  })

  test('a wall whose top slopes still bends, and says how far it went', async () => {
    for (const end of [
      [6, 0],
      [0, 1.5],
    ] as [number, number][]) {
      seed([wall('wall_a', [0, 0], end)])
      await inspect('wall_a')
      await type('End height offset', '0.6')
      await type('Curve', '0.5')
      expect(live()).toMatchObject({ endHeightOffset: 0.6, curveOffset: 0.5 })
      await slide('Curve', 40, 'up')
      expect(live().curveOffset).not.toBe(0.5)
      await act(async () => root.render(<></>))
    }
  })

  test('length moves the end, and a thickness below the least stops at it', async () => {
    seed([wall('wall_a', [1, 2], [4, 2])])
    await inspect('wall_a')
    await type('Length', '5')
    expect([live().start, live().end]).toEqual([
      [1, 2],
      [6, 2],
    ])
    await type('Thickness', '0.01')
    expect(live().thickness).toBe(0.05)
    expect(undoSteps()).toBe(2)
  })

  test('the walls joined to a wall come along while its length is dragged, as they will on release', async () => {
    const walls = [
      wall('wall_a', [0, 0], [6, 0]),
      wall('wall_b', [6, 0], [6, 5]),
      wall('wall_t', [3, 0], [3, 4]),
    ]
    initializeWallLayout(walls)
    seed(walls)
    await inspect('wall_a')
    await slide('Length', 60, 'hold')
    const shown = (id: string) => useLiveNodeOverrides.getState().get(id) as Partial<WallNode>
    const { end } = shown('wall_a')
    expect(end![0]).toBeGreaterThan(6)
    expect(shown('wall_b')).toEqual({ start: end! })
    // It still ends along the longer wall, so it stays where it is.
    expect(shown('wall_t')).toBeUndefined()
    expect(node<WallNode>('wall_b').start).toEqual([6, 0])
    await act(async () => {
      dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(['wall_a', 'wall_b', 'wall_t'].map(shown)).toEqual([undefined, undefined, undefined])
    await slide('Length', 60, 'up')
    expect(node<WallNode>('wall_a').end).toEqual(end!)
    expect(node<WallNode>('wall_b').start).toEqual(end!)
    expect(node<WallNode>('wall_t')).toMatchObject({ start: [3, 0], end: [3, 4] })
    expect(undoSteps()).toBe(1)
  })

  test('a preset gives the wall its layers and thickness; a changed layer is no preset any more', async () => {
    seed([wall('wall_a', [0, 0], [6, 0])])
    await inspect('wall_a')
    const preset = container.querySelector('select[aria-label="Preset"]') as HTMLSelectElement
    const first = [...preset.options].find((option) => option.value !== 'none')!.value
    await choose('Preset', first)
    expect(live().assembly?.presetId).toBe(first)
    const thickness = live().thickness!
    expect(container.querySelector('button[aria-label="Edit Thickness"]')).toBeNull()
    // Its layers own the thickness, so no arrow offers to drag it either.
    const arrows = () =>
      wallHandles(live(), createSceneApi(useScene)).filter(
        (handle) => 'field' in handle && handle.field === 'thickness',
      )
    expect(arrows()).toEqual([])
    await choose('Framing', 'cmu')
    expect(live().assembly?.presetId).toBeUndefined()
    await choose('Interior', 'none')
    expect(live().thickness).toBeLessThan(thickness)
    expect(undoSteps()).toBe(3)
    await choose('Preset', 'none')
    expect(live().assembly).toBeUndefined()
    expect(arrows()).toHaveLength(2)
  })

  test('a railing keeps its own height, posts and infill, and takes 42 in at a click', async () => {
    seed([wall('wall_a', [0, 0], [6, 0], { height: 2.4 })])
    await inspect('wall_a')
    await press('Railing', section('Wall type'))
    expect(live()).toMatchObject({ wallType: 'railing', height: 0.9144 })
    expect(section('Assembly')).toBeNull()
    await press('42 in', section('Railing'))
    expect(live().height).toBeCloseTo(1.0668)
    await type('Post size', '0.12')
    expect(live()).toMatchObject({ thickness: 0.12, railing: { postSize: 0.12 } })
  })

  test('a curtain slider previews without a write and commits once; Escape and blur take it back', async () => {
    seed([wall('wall_a', [0, 0], [6, 0], { wallType: 'curtain', curtainWall: {} })])
    await inspect('wall_a')
    const before = live()
    await slide('Vertical frame width', 60, 'hold')
    expect(live()).toBe(before)
    expect(
      (useLiveNodeOverrides.getState().get('wall_a' as AnyNodeId) as WallNode).curtainWall!
        .mullionWidth,
    ).toBeGreaterThan(before.curtainWall!.mullionWidth)
    await act(async () => {
      dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(useLiveNodeOverrides.getState().get('wall_a' as AnyNodeId)).toBeUndefined()
    await slide('Vertical frame width', 60, 'blur')
    expect(live()).toBe(before)
    await slide('Vertical frame width', 60, 'up')
    expect(undoSteps()).toBe(1)
    expect(live().curtainWall!.mullionWidth).toBeGreaterThan(before.curtainWall!.mullionWidth)
  })

  test('the arrow keys go from the picked curtain panel to the next one', async () => {
    seed([
      wall('wall_a', [0, 0], [6, 0], {
        wallType: 'curtain',
        curtainWall: {
          columns: { layout: 'count', count: 3 },
          rows: { layout: 'count', count: 2 },
        },
      }),
    ])
    await inspect('wall_a')
    const { useKeyboard } = await import('../../../editor/src/hooks/use-keyboard')
    const keys = await create(
      React.createElement(() => {
        useKeyboard()
        return null
      }),
    )
    const press = (key: string) =>
      act(async () => {
        dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key, bubbles: true }))
      })
    await act(async () =>
      useViewer
        .getState()
        .setSelection({ selectedIds: ['wall_a'], selectedSubId: 'wall_a#cell-1-0' }),
    )
    const at = () => useViewer.getState().selectedSubId
    await press('ArrowRight')
    expect(at()).toBe('wall_a#cell-2-0')
    await press('ArrowRight')
    expect(at()).toBe('wall_a#cell-2-0')
    await press('ArrowUp')
    expect(at()).toBe('wall_a#cell-2-1')
    await press('ArrowLeft')
    await press('ArrowDown')
    expect(at()).toBe('wall_a#cell-1-0')
    expect(undoSteps()).toBe(0)
    await act(async () => keys.unmount())
  })

  test('a curtain panel picked on the wall takes its own infill, and goes back to the wall', async () => {
    seed([
      wall('wall_a', [0, 0], [6, 0], {
        wallType: 'curtain',
        curtainWall: {
          columns: { layout: 'count', count: 3 },
          rows: { layout: 'count', count: 2 },
        },
      }),
    ])
    await inspect('wall_a')
    let pointer!: ReturnType<typeof useNodeEvents>
    function Wall() {
      pointer = useNodeEvents(live(), 'wall')
      return null
    }
    const canvas = await create(
      <>
        <SelectionManager />
        <Wall />
      </>,
    )
    const target = new Object3D()
    const click = () =>
      act(async () =>
        pointer.onPointerUp({
          button: 0,
          point: new Vector3(5, 0.5, 0),
          object: target,
          stopPropagation() {},
          nativeEvent: {},
        } as never),
      )
    // The first click selects the wall, the second the panel under the pointer.
    await act(async () => useViewer.getState().setSelection({ selectedIds: [] }))
    await click()
    expect(useViewer.getState().selection.selectedIds as string[]).toEqual(['wall_a'])
    expect(useViewer.getState().selectedSubId).toBeNull()
    await act(async () => jest.advanceTimersByTime(100))
    await click()
    expect(getMovingNode()).toBeNull()
    expect(useViewer.getState().selection.selectedIds as string[]).toEqual(['wall_a'])
    await act(async () => canvas.unmount())
    expect(useViewer.getState().selectedSubId).toBe('wall_a#cell-2-0')
    expect(section('Panel').textContent).toContain('Column')
    await choose('Panel infill', 'solid')
    expect(live().curtainWall!.panels).toEqual([{ column: 2, row: 0, type: 'solid' }])
    expect(undoSteps()).toBe(1)
    await choose('Panel infill', 'default')
    expect(live().curtainWall!.panels).toEqual([])
    // A grid with fewer columns has no such panel: the wall's own rows come back.
    await act(async () =>
      useScene.getState().updateNode('wall_a' as AnyNodeId, {
        curtainWall: {
          ...live().curtainWall!,
          columns: { ...live().curtainWall!.columns, count: 2 },
        },
      }),
    )
    expect(useViewer.getState().selectedSubId).toBeNull()
    expect(section('Wall system')).not.toBeNull()

    await type('Row', '2')
    expect(useViewer.getState().selectedSubId).toBe('wall_a#cell-0-1')
    expect(undoSteps()).toBe(3)
  })
})
