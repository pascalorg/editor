import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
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
  ItemNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  SiteNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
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
import { builtinPlugin } from '../../index'
import { cabinetPresetById } from '../presets'
import { addWallChildAbove } from '../run-ops'
import { CabinetModuleNode, CabinetNode } from '../schema'

let dom: Window
let root: Root
let container: HTMLElement
let restore: () => Promise<void>

beforeEach(() => {
  const restoreRegistry = nodeRegistry._snapshot()
  const states = [useScene, useViewer, useEditor, useInspectorExpanded].map((store) => ({
    store: store as unknown as { setState: (state: unknown) => void },
    state: store.getState(),
  }))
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
    'SVGElement',
    'Node',
    'NodeFilter',
    'Event',
    'CustomEvent',
    'InputEvent',
    'MouseEvent',
    'PointerEvent',
    'KeyboardEvent',
    'FocusEvent',
  ])
    replaced[name] = (dom as unknown as Record<string, unknown>)[name]
  const g = globalThis as Record<string, unknown>
  const globals = Object.fromEntries(Object.keys(replaced).map((key) => [key, g[key]]))
  Object.assign(globalThis, replaced)
  nodeRegistry._reset()
  for (const def of builtinPlugin.nodes) registerNode(def as never)
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  restore = async () => {
    await act(async () => root.unmount())
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
    useScene.document.transient.clearAll()
    useLiveNodeOverrides.getState().clearAll()
    restoreRegistry()
    for (const { store, state } of states) store.setState(state)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})
afterEach(async () => restore())

const LEVEL = 'level_k' as AnyNodeId
const RUN = 'cabinet_k' as AnyNodeId
const [A, B, C] = ['a', 'b', 'c'].map((id) => `cabinet-module_${id}` as AnyNodeId)
const nodeOf = <N,>(id: string) => useScene.getState().nodes[id as AnyNodeId] as unknown as N
const moduleOf = (id: string) => nodeOf<CabinetModuleNode>(id)
const steps = () => useScene.temporal.getState().pastStates.length
const undo = () => act(async () => useScene.temporal.getState().undo())
const selected = () => useViewer.getState().selection.selectedIds
const scene = () => JSON.stringify(useScene.getState().nodes)

/** A run of cabinets, half a metre each unless said, optionally shut in between two walls. */
function kitchen(
  modules: Partial<CabinetModuleNode>[] = [{}, {}, {}],
  { shut = false, run = {} }: { shut?: boolean; run?: Partial<CabinetNode> } = {},
) {
  const total = modules.reduce((sum, { width = 0.5 }) => sum + width, 0)
  let x = -total / 2
  const parts = modules.map((patch, index) => {
    const width = patch.width ?? 0.5
    const module = CabinetModuleNode.parse({
      ...cabinetPresetById('base-door').createPatch(),
      id: [A, B, C][index],
      name: `Cabinet ${index + 1}`,
      parentId: RUN,
      position: [x + width / 2, 0.1, 0],
      ...patch,
      width,
    })
    x += width
    return module
  })
  const node = CabinetNode.parse({
    id: RUN,
    name: 'Kitchen run',
    parentId: LEVEL,
    position: [2, 0, 0.4],
    width: total,
    depth: 0.6,
    plinthHeight: 0.1,
    children: parts.map(({ id }) => id),
    ...run,
  })
  const wall = (id: string, start: [number, number], end: [number, number]) =>
    WallNode.parse({ id: `wall_${id}`, parentId: LEVEL, start, end, thickness: 0.2, height: 2.8 })
  const walls = [
    wall('back', [-2, 0], [6, 0]),
    ...(shut
      ? [
          wall('left', [2 - total / 2 - 0.1, 0], [2 - total / 2 - 0.1, 2]),
          wall('right', [2 + total / 2 + 0.1, 0], [2 + total / 2 + 0.1, 2]),
        ]
      : []),
  ]
  const level = LevelNode.parse({
    id: LEVEL,
    parentId: 'building_k',
    children: [...walls.map(({ id }) => id), RUN],
  })
  const building = BuildingNode.parse({ id: 'building_k', parentId: 'site_k', children: [LEVEL] })
  const site = SiteNode.parse({ id: 'site_k', children: [building.id] })
  useScene.setState({
    nodes: Object.fromEntries(
      [site, building, level, ...walls, node, ...parts].map((entry) => [entry.id, entry]),
    ) as never,
    rootNodeIds: [site.id],
    dirtyNodes: new Set(),
    readOnly: false,
  })
  useViewer
    .getState()
    .setSelection({ buildingId: building.id, levelId: LEVEL as never, selectedIds: [] })
  useEditor.setState({ mode: 'select', tool: null } as never)
  clearSceneHistory()
}

function Selected() {
  const id = useViewer((state) => state.selection.selectedIds[0]) as AnyNodeId | undefined
  return id ? (
    <InspectedNodesContext.Provider value={[id]}>
      <Inspector />
    </InspectedNodesContext.Provider>
  ) : null
}
async function select(id: string) {
  await act(async () => useViewer.getState().setSelection({ selectedIds: [id] } as never))
  await act(async () => root.render(<Selected />))
}

const buttons = () => [...container.querySelectorAll('button')]
const button = (text: string) => buttons().find((entry) => entry.textContent?.trim() === text)
async function press(text: string) {
  const found = button(text)
  expect(found, `Expected button "${text}"`).toBeDefined()
  await act(async () => found!.click())
}
async function pick(group: string, option: string) {
  const found = [
    ...container.querySelectorAll(`[role="group"][aria-label="${group}"] button`),
  ].find((entry) => entry.textContent?.trim() === option) as HTMLButtonElement | undefined
  expect(found, `Expected "${option}" in "${group}"`).toBeDefined()
  await act(async () => found!.click())
}
const card = (field: string, id: string) =>
  container.querySelector(
    `[data-preset-field$="${field}"] [data-preset-id="${id}"]`,
  ) as HTMLButtonElement | null
async function choose(field: string, id: string) {
  const found = card(field, id)
  expect(found, `Expected ${id} in ${field}`).not.toBeNull()
  await act(async () => found!.click())
}
async function listButton(item: string, action: 'select' | 'remove' | 'up' | 'down') {
  const found = container.querySelector(
    `[data-list-item="${item}"] [data-list-${action}]`,
  ) as HTMLButtonElement | null
  expect(found, `Expected ${action} on "${item}"`).not.toBeNull()
  await act(async () => found!.click())
}
const listed = (field: string) =>
  [...container.querySelectorAll(`[data-list-field="${field}"] [data-list-item]`)].map((entry) =>
    entry.getAttribute('data-list-item'),
  )
function handle(label: string) {
  const found = container
    .querySelector(`button[aria-label="Edit ${label}"]`)
    ?.closest('.group')
    ?.querySelector('.cursor-ew-resize') as HTMLElement | null
  expect(found, `Expected slider "${label}"`).toBeTruthy()
  return found!
}
const point = (element: HTMLElement, type: string, clientX: number) =>
  act(async () => {
    element.dispatchEvent(
      new dom.PointerEvent(type, { clientX, pointerId: 7, bubbles: true }) as never,
    )
  })

const stack = () => [
  { id: 'low', type: 'drawer', height: 0.24, drawerCount: 1 },
  { id: 'mid', type: 'shelf', height: 0.24, shelfCount: 1 },
  { id: 'high', type: 'door', height: 0.24, doorType: 'single-left', shelfCount: 1 },
]

describe('cabinet compartments on the generated inspector', () => {
  test('the stack is an ordered list: move, take out and add, each one step', async () => {
    kitchen([{ stack: stack() as never, carcassHeight: 0.72 }])
    await select(A)
    expect(listed('compartments')).toEqual(['high', 'mid', 'low'])
    const before = scene()

    await listButton('high', 'down')
    expect(moduleOf(A).stack!.map(({ id }) => id)).toEqual(['low', 'high', 'mid'])
    expect(listed('compartments')).toEqual(['mid', 'high', 'low'])
    expect(steps()).toBe(1)
    await undo()
    expect(scene()).toBe(before)

    await listButton('mid', 'up')
    expect(moduleOf(A).stack!.map(({ id }) => id)).toEqual(['low', 'high', 'mid'])
    await undo()

    await listButton('mid', 'remove')
    expect(moduleOf(A).stack!.map(({ id }) => id)).toEqual(['low', 'high'])
    await undo()
    expect(scene()).toBe(before)

    await press('Add compartment')
    expect(moduleOf(A).stack!.map(({ type }) => type)).toEqual(['drawer', 'shelf', 'door', 'shelf'])
    await undo()
    expect(scene()).toBe(before)
  })

  test('dragging a height shows the others giving way, and lands in one step', async () => {
    kitchen([{ stack: stack() as never, carcassHeight: 0.72 }])
    await select(A)
    const before = scene()
    const heights = (parts: CabinetModuleNode['stack']) => parts!.map(({ height }) => height!)
    // The first "Height" is the cabinet's own; the second is the top compartment's.
    const slider = [...container.querySelectorAll('button[aria-label="Edit Height"]')][1]!
      .closest('.group')!
      .querySelector('.cursor-ew-resize') as HTMLElement
    await point(slider, 'pointerdown', 0)
    await point(slider, 'pointermove', 40)
    expect(scene()).toBe(before)
    const shown = useLiveNodeOverrides.getState().get(A) as { stack: CabinetModuleNode['stack'] }
    expect(heights(shown.stack)[2]!).toBeGreaterThan(0.24)
    expect(heights(shown.stack).reduce((sum, height) => sum + height, 0)).toBeCloseTo(0.72, 5)
    await point(slider, 'pointerup', 40)
    expect(heights(moduleOf(A).stack)[2]!).toBeCloseTo(heights(shown.stack)[2]!, 5)
    expect(steps()).toBe(1)
    expect(useLiveNodeOverrides.getState().get(A)).toBeUndefined()
  })

  test('a hinge turns in one press, and each kind of compartment brings its own rows', async () => {
    kitchen([{ stack: stack() as never, carcassHeight: 0.72 }])
    await select(A)
    await pick('Style', 'Right hinge')
    expect((moduleOf(A).stack![2] as { doorType: string }).doorType).toBe('single-right')
    expect(steps()).toBe(1)

    kitchen([{ stack: [stack()[2]] as never, carcassHeight: 0.72 }, {}])
    await select(A)
    await choose('/family', 'fridge')
    expect(moduleOf(A).cabinetType).toBe('tall')
    expect(moduleOf(A).width).toBeCloseTo(0.76, 5)
    // The neighbour made room.
    expect(moduleOf(B).position[0]).toBeCloseTo(moduleOf(A).position[0] + (0.76 + 0.5) / 2, 5)
    expect(steps()).toBe(1)
    await pick('Style', 'Bottom Freezer')
    expect(moduleOf(A).stack!.at(-1)!.type).toBe('fridge-bottom-freezer')
  })
})

describe('a cabinet in its run', () => {
  test('a width drag moves its neighbours with it and never writes before release', async () => {
    kitchen()
    await select(B)
    const before = scene()
    const slider = handle('Width')
    await point(slider, 'pointerdown', 0)
    await point(slider, 'pointermove', 30)
    expect(scene()).toBe(before)
    const width = (useLiveNodeOverrides.getState().get(B) as { width: number }).width
    expect(width).toBeGreaterThan(0.5)
    expect(
      useLiveNodeOverrides.getState().get(C) ?? useLiveNodeOverrides.getState().get(A),
    ).toBeDefined()
    await point(slider, 'pointerup', 30)
    expect(moduleOf(B).width).toBeCloseTo(width, 5)
    expect(steps()).toBe(1)
    for (const id of [A, B, C]) expect(useLiveNodeOverrides.getState().get(id)).toBeUndefined()
    await undo()
    expect(scene()).toBe(before)
  })

  test('dragged past the room there is, a width goes back to what is stored while held', async () => {
    kitchen(undefined, { shut: true })
    await select(B)
    const shown = (id: AnyNodeId) => useLiveNodeOverrides.getState().get(id)
    const element = handle('Width')
    await point(element, 'pointerdown', 100)
    await point(element, 'pointermove', 80)
    expect(shown(B)?.width).toBeLessThan(0.5)
    const neighbours = [A, C].filter((id) => shown(id))
    expect(neighbours.length).toBeGreaterThan(0)
    await point(element, 'pointermove', 500)
    expect([A, B, C].map(shown)).toEqual([undefined, undefined, undefined])
    await point(element, 'pointerup', 500)
    expect(steps()).toBe(0)
  })

  test('the Open row takes the doors from the animation that was opening them', async () => {
    kitchen()
    await select(B)
    const frames = new Map<number, FrameRequestCallback>()
    let last = 0
    const tick = (time: number) => {
      const due = [...frames.values()]
      frames.clear()
      for (const callback of due) callback(time)
    }
    Object.assign(dom, {
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        frames.set(++last, callback)
        return last
      },
      cancelAnimationFrame: (id: number) => frames.delete(id),
    })
    const start = dom.performance.now()
    await press('Open cabinet')
    await act(async () => tick(start + 100))
    const moving = useLiveNodeOverrides.getState().get(B)?.operationState as number
    expect(moving).toBeGreaterThan(0)
    await press('Opening preview')
    const element = handle('Open')
    await point(element, 'pointerdown', 100)
    await point(element, 'pointermove', 180)
    const asked = useLiveNodeOverrides.getState().get(B)?.operationState as number
    // The animation no longer moves what is held.
    await act(async () => tick(start + 200))
    expect(useLiveNodeOverrides.getState().get(B)?.operationState).toBe(asked)
    await point(element, 'pointerup', 180)
    await act(async () => tick(start + 2000))
    expect(moduleOf(B).operationState).toBe(asked)
    expect(steps()).toBe(1)
  })

  test('no room between walls: the row says why and nothing changes, until an edit fits', async () => {
    kitchen(
      ['dishwasher', 'dishwasher', 'dishwasher'].map((id) => ({
        ...cabinetPresetById(id as 'dishwasher').createPatch(),
        width: 0.6,
      })),
      { shut: true },
    )
    await select(B)
    const before = scene()
    await choose('/family', 'cooktop')
    expect(scene()).toBe(before)
    expect(steps()).toBe(0)
    expect(container.textContent).toContain('No space in this run.')
    await pick('Handles', 'Knob')
    expect(moduleOf(B).handleStyle).toBe('knob')
    expect(container.textContent).not.toContain('No space in this run.')
  })

  test('replace and add beside: open the section and press the item', async () => {
    kitchen()
    await select(A)
    await press('Replace with')
    await choose('item', 'dishwasher')
    expect(moduleOf(A).stack!.map(({ type }) => type)).toEqual(['dishwasher'])
    // One compartment less above it, and the section stays open.
    expect(card('item', 'dishwasher')).not.toBeNull()
    expect(steps()).toBe(1)
    await undo()
    expect(moduleOf(A).stack!.length).toBe(2)

    await press('Add on the right')
    await press('Sink cabinet')
    expect(steps()).toBe(1)
    const run = nodeOf<CabinetNode>(RUN)
    const added = selected()[0]!
    expect(run.children).toEqual([A, added, B, C] as never)
    expect(moduleOf(added).stack!.some(({ type }) => type === 'sink')).toBe(true)
    expect(run.width).toBeCloseTo(1.5 + 0.8, 5)
    await undo()
    expect(nodeOf<CabinetNode>(RUN).children).toEqual([A, B, C] as never)
  })

  test('an item the run has no room for is greyed and says why', async () => {
    kitchen(
      [0, 1].map(() => ({ ...cabinetPresetById('dishwasher').createPatch(), width: 0.6 })),
      { shut: true },
    )
    await select(A)
    await press('Replace with')
    const cooktop = card('item', 'cooktop-gas')!
    expect(cooktop.getAttribute('aria-disabled')).toBe('true')
    expect(cooktop.title).toContain('cannot fit')
    await act(async () => cooktop.click())
    expect(steps()).toBe(0)
    await press('Add on the right')
    expect(container.textContent).toContain('No kitchen item fits here.')
  })

  test('turning tall takes the place of the cabinet above, in one step', async () => {
    kitchen([{}])
    addWallChildAbove({
      kind: 'cabinet',
      module: moduleOf(A),
      run: nodeOf<CabinetNode>(RUN),
      sceneApi: createSceneApi(useScene),
    })
    clearSceneHistory()
    const [above] = moduleOf(A).children
    expect(above).toBeDefined()
    await select(above!)
    expect(container.textContent).toContain('Wall cabinet')
    await press('Edit kitchen run')
    expect(selected()).toEqual([RUN])
    await select(A)
    await press('Replace with')
    await choose('item', 'fridge-single')
    expect(moduleOf(A).cabinetType).toBe('tall')
    expect(moduleOf(A).children).toEqual([])
    expect(nodeOf(above!)).toBeUndefined()
    expect(steps()).toBe(1)
    await undo()
    expect(moduleOf(A).children).toEqual([above!])
    expect(nodeOf(above!)).toBeDefined()
  })

  test('the title names the item, and Select parent goes back to the run', async () => {
    kitchen([{ ...cabinetPresetById('sink-base').createPatch() }])
    await select(A)
    expect(container.textContent).toContain('Sink cabinet')
    await press('Select parent')
    expect(selected()).toEqual([RUN])
  })
})

describe('a kitchen run', () => {
  test('modules: select, take out, add at either end', async () => {
    kitchen()
    await select(RUN)
    expect(listed('modules')).toEqual([A, B, C])
    await listButton(B, 'select')
    expect(selected()).toEqual([B])
    await select(RUN)
    await listButton(C, 'remove')
    expect(nodeOf(C)).toBeUndefined()
    expect(selected()).toEqual([RUN])
    expect(steps()).toBe(1)
    await press('Add left')
    const added = selected()[0]!
    expect(moduleOf(added).position[0]).toBeLessThan(moduleOf(A).position[0])
    expect(steps()).toBe(2)
  })

  test('shared sizes reach every module in one step and preview without a write', async () => {
    kitchen()
    await select(RUN)
    const before = scene()
    const slider = handle('Depth')
    await point(slider, 'pointerdown', 0)
    await point(slider, 'pointermove', 60)
    expect(scene()).toBe(before)
    expect((useLiveNodeOverrides.getState().get(B) as { depth: number }).depth).toBeGreaterThan(0.6)
    await point(slider, 'pointerup', 60)
    const { depth } = nodeOf<CabinetNode>(RUN)
    for (const id of [A, B, C]) expect(moduleOf(id).depth).toBe(depth)
    expect(steps()).toBe(1)
    await pick('Standard dimensions', 'US · 24 in')
    expect(moduleOf(C).depth).toBeCloseTo(0.6096, 5)
    await pick('Style', 'Shaker')
    expect([A, B, C].map((id) => moduleOf(id).frontStyle)).toEqual(['shaker', 'shaker', 'shaker'])
    expect(steps()).toBe(3)
  })

  test('one press chooses the module to copy without changing the run', async () => {
    kitchen([{ width: 0.4 }, { width: 0.6 }])
    await select(RUN)
    await pick('Source module', 'Cabinet 2')
    expect(steps()).toBe(0)
    await press('Create array')
    const run = nodeOf<CabinetNode>(RUN)
    expect(
      run.children.filter((id) => id !== A && id !== B).map((id) => moduleOf(id).width),
    ).toEqual([0.6, 0.6])
    expect(steps()).toBe(1)
    await undo()
    expect(nodeOf<CabinetNode>(RUN).children).toEqual([A, B])
  })

  test('array: copies and spacing are the rows, one press makes them', async () => {
    kitchen([{}])
    await select(RUN)
    await pick('Direction', 'Left')
    expect(steps()).toBe(0)
    await press('Create array')
    const xs = nodeOf<CabinetNode>(RUN).children.map((id) => moduleOf(id).position[0])
    expect(xs.sort((a, b) => a - b).map((x) => Number(x.toFixed(4)))).toEqual([-1, -0.5, 0])
    expect(steps()).toBe(1)

    kitchen([{}], { shut: true })
    await select(RUN)
    expect(button('Create array')!.disabled).toBe(true)
  })

  test('equalize and fillers are off while they have nothing to do', async () => {
    kitchen([{ width: 0.4 }, { width: 0.6 }])
    await select(RUN)
    expect(button('Fit wall fillers')!.disabled).toBe(true)
    await press('Equalize widths')
    expect([A, B].map((id) => moduleOf(id).width)).toEqual([0.5, 0.5])
    expect(steps()).toBe(1)
    expect(button('Equalize widths')!.disabled).toBe(true)
  })

  test('an edit that would drop what stands on the worktop is refused with a reason', async () => {
    kitchen([{}])
    const item = ItemNode.parse({
      id: 'item_bowl',
      parentId: RUN,
      position: [0, 0.92, 0.24],
      asset: {
        id: 'bowl',
        name: 'Bowl',
        category: 'decor',
        thumbnail: '',
        src: '/bowl.glb',
        dimensions: [0.1, 0.1, 0.1],
      },
    })
    useScene.getState().createNode(item as AnyNode, RUN)
    clearSceneHistory()
    await select(RUN)
    const before = scene()
    const slider = handle('Depth')
    await point(slider, 'pointerdown', 0)
    await point(slider, 'pointermove', -200)
    await point(slider, 'pointerup', -200)
    expect(scene()).toBe(before)
  })
})
