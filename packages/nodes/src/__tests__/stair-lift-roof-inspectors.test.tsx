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
  ChimneyNode,
  clearSceneHistory,
  ElevatorNode,
  FloorOpeningNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  useInspectedField,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  InspectedNodesContext,
  Inspector as ParametricInspector,
  useEditor,
  useInspectorExpanded,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { runRotationKey } from '../../../editor/src/hooks/use-keyboard'
import { useElevatorCutaway } from '../elevator/inspection'
import { builtinPlugin } from '../index'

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
  for (const def of builtinPlugin.nodes) {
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
})

afterEach(async () => restore())

const GROUND = 'level_ground' as AnyNodeId
const FIRST = 'level_first' as AnyNodeId
const SECOND = 'level_second' as AnyNodeId
const nodeOf = <N,>(id: string) => useScene.getState().nodes[id as AnyNodeId] as unknown as N
const steps = () => useScene.temporal.getState().pastStates.length
const undo = () => act(async () => useScene.temporal.getState().undo())
const redo = () => act(async () => useScene.temporal.getState().redo())

/** Three storeys, with the nodes under test put in as a file would hold them. */
function seed(entries: { node: AnyNode; parentId: string }[]) {
  const building = BuildingNode.parse({ id: 'building_t' })
  const levels = [GROUND, FIRST, SECOND].map((id, level) =>
    LevelNode.parse({ id, parentId: building.id, level, height: 3 }),
  )
  const nodes = [
    building,
    ...levels,
    ...entries.map(({ node, parentId }) => ({ ...node, parentId }) as AnyNode),
  ]
  const childrenOf = (id: string) =>
    nodes.filter((node) => node.parentId === id).map((node) => node.id)
  useScene
    .getState()
    .setScene(
      Object.fromEntries(
        nodes.map((node) => [
          node.id,
          'children' in node ? { ...node, children: childrenOf(node.id) } : node,
        ]),
      ) as never,
      [building.id],
    )
  useScene.getState().invalidateHydration()
  useScene.setState({ readOnly: false })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: GROUND as never,
    selectedIds: [],
    selectedSubId: null,
  })
  useEditor.setState({ mode: 'select', tool: null } as never)
  clearSceneHistory()
}

/** The inspector of whatever is selected, as the editor mounts it. */
function Selected() {
  const id = useViewer((state) => state.selection.selectedIds[0]) as AnyNodeId | undefined
  return id ? (
    <InspectedNodesContext.Provider value={[id]}>
      <ParametricInspector />
    </InspectedNodesContext.Provider>
  ) : null
}
async function select(id: string) {
  await act(async () => useViewer.getState().setSelection({ selectedIds: [id] }))
  await act(async () => root.render(<Selected />))
}
const selected = () => useViewer.getState().selection.selectedIds

const button = (text: string) =>
  [...container.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)
async function press(text: string) {
  const found = button(text)
  expect(found, `Expected button "${text}"`).toBeDefined()
  await act(async () => found!.click())
}
const row = (group: string, option: string) =>
  [...container.querySelectorAll(`[role="group"][aria-label="${group}"] button`)].find(
    (entry) => entry.textContent?.trim() === option,
  ) as HTMLButtonElement | undefined
async function pick(group: string, option: string) {
  const found = row(group, option)
  expect(found, `Expected "${option}" in "${group}"`).toBeDefined()
  await act(async () => found!.click())
}
const selectBox = (label: string) =>
  container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null
async function choose(label: string, value: string) {
  const box = selectBox(label)
  expect(box, `Expected select "${label}"`).not.toBeNull()
  await act(async () => {
    box!.value = value
    box!.dispatchEvent(new dom.Event('change', { bubbles: true }) as never)
  })
}
async function toggle(label: string) {
  const found = [...container.querySelectorAll('.group.cursor-pointer')].find(
    (entry) => entry.textContent?.trim() === label,
  ) as HTMLElement | undefined
  expect(found, `Expected toggle "${label}"`).toBeDefined()
  await act(async () => found!.click())
}
async function listButton(item: string, action: 'select' | 'remove' | 'up' | 'down') {
  const found = container.querySelector(
    `[data-list-item="${item}"] [data-list-${action}]`,
  ) as HTMLButtonElement | null
  expect(found, `Expected ${action} on "${item}"`).not.toBeNull()
  await act(async () => found!.click())
}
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
const overridesOf = (id: string) => useLiveNodeOverrides.getState().get(id as AnyNodeId)

/** Drags a row; `check` runs with the pointer down, before the release writes. */
async function drag(label: string, check?: () => void, distance = 40) {
  const element = handle(label)
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  await point(element, 'pointerdown', 100)
  await point(element, 'pointermove', 100 + distance)
  check?.()
  expect(writes).toBe(0)
  stop()
  await point(element, 'pointerup', 100 + distance)
}

describe('stair inspector', () => {
  const FLIGHT = 'sseg_a'
  const stair = () => nodeOf<StairNode>('stair_t')
  const flight = (id = FLIGHT) => nodeOf<StairSegmentNode>(id)
  const parts = () => stair().children.map((id) => flight(id))
  const climbed = () => parts().reduce((sum, part) => sum + part.height, 0)
  const setup = async (
    patch: Partial<StairNode> = {},
    segments: Partial<StairSegmentNode>[] = [{}],
  ) => {
    const node = StairNode.parse({
      id: 'stair_t',
      parentId: GROUND,
      fromLevelId: GROUND,
      toLevelId: FIRST,
      ...patch,
    })
    seed([
      { node, parentId: GROUND },
      ...segments.map((segment, index) => ({
        node: StairSegmentNode.parse({
          id: `sseg_${'abc'[index]}`,
          segmentType: 'stair',
          width: 1.2,
          length: 4.76,
          height: 3 / segments.length,
          stepCount: 17,
          ...segment,
        }),
        parentId: node.id,
      })),
    ])
    await select(node.id)
  }

  test('Add flight shares the climb out: same width, riser and going, arriving where it did', async () => {
    await setup()
    const before = flight()
    await press('Add flight')
    expect(steps()).toBe(1)
    const [first, second] = parts() as [StairSegmentNode, StairSegmentNode]
    expect(parts()).toHaveLength(2)
    expect(second.width).toBe(1.2)
    expect(first.stepCount + second.stepCount).toBe(17)
    for (const part of [first, second]) {
      expect(part.height / part.stepCount).toBeCloseTo(before.height / 17, 6)
      expect(part.length / part.stepCount).toBeCloseTo(before.length / 17, 6)
    }
    expect(climbed()).toBeCloseTo(3, 6)
    await undo()
    expect(parts()).toEqual([before])
  })

  test('parts are listed in order: select, add a landing, move it, take it out, one undo each', async () => {
    await setup({}, [{}, {}])
    await press('Add landing')
    const landing = parts()[2]!
    expect(landing).toMatchObject({ segmentType: 'landing', width: 1.2, length: 1.2, height: 0 })
    await listButton(landing.id, 'up')
    expect(stair().children as string[]).toEqual(['sseg_a', landing.id, 'sseg_b'])
    expect(steps()).toBe(2)
    await listButton('sseg_a', 'down')
    expect(stair().children as string[]).toEqual([landing.id, 'sseg_a', 'sseg_b'])
    await undo()
    expect(stair().children as string[]).toEqual(['sseg_a', landing.id, 'sseg_b'])
    await redo()
    await listButton(landing.id, 'remove')
    expect(stair().children as string[]).toEqual(['sseg_a', 'sseg_b'])
    expect(selected()).toEqual(['stair_t'] as never)
    await undo()
    expect(stair().children as string[]).toEqual([landing.id, 'sseg_a', 'sseg_b'])
    await listButton('sseg_b', 'select')
    expect(selected()).toEqual(['sseg_b'] as never)
  })

  test('the first part cannot go up nor the last one down', async () => {
    await setup({}, [{}, {}])
    const at = (item: string, way: string) =>
      container.querySelector(`[data-list-item="${item}"] [data-list-${way}]`) as HTMLButtonElement
    expect(at('sseg_a', 'up').disabled).toBe(true)
    expect(at('sseg_b', 'down').disabled).toBe(true)
    expect(at('sseg_a', 'down').disabled).toBe(false)
  })

  test('a layout tile rebuilds the chain in one step, and is marked once it stands', async () => {
    await setup()
    const tile = (id: string) =>
      container.querySelector(`[data-preset-id="${id}"]`) as HTMLButtonElement
    await act(async () => tile('l').click())
    expect(parts().map((part) => part.segmentType)).toEqual(['stair', 'landing', 'stair'])
    expect(parts().at(-1)!.attachmentSide).toBe('left')
    expect(climbed()).toBeCloseTo(3, 6)
    expect(steps()).toBe(1)
    expect(tile('l').getAttribute('aria-checked')).toBe('true')
    // Turned the other way the same tile is another layout.
    await press('Right turn')
    expect(steps()).toBe(1)
    expect(tile('l').getAttribute('aria-checked')).toBe('false')
    await act(async () => tile('l').click())
    expect(parts().at(-1)!.attachmentSide).toBe('right')
    await undo()
    await undo()
    expect(parts().map(({ id }) => id as string)).toEqual([FLIGHT])
  })

  test('layout tiles are for straight stairs; the type keeps the flights for the way back', async () => {
    await setup()
    const [before] = parts()
    await press('Spiral')
    expect(stair().stairType).toBe('spiral')
    expect(container.querySelector('[data-preset-id="l"]')).toBeNull()
    expect(container.querySelector('[data-list-field="children"]')).toBeNull()
    expect(steps()).toBe(1)
    await press('Straight')
    expect(parts()).toEqual([before!])
  })

  test('a spiral made curved takes a curved stair’s sweep; one it can keep, it keeps', async () => {
    await setup()
    await press('Spiral')
    expect(stair().sweepAngle).toBeGreaterThan(Math.PI * 2)
    await press('Curved')
    expect(stair()).toMatchObject({ stairType: 'curved', sweepAngle: Math.PI / 2 })
    expect(steps()).toBe(2)
    await undo()
    expect(stair().stairType).toBe('spiral')
    expect(stair().sweepAngle).toBeGreaterThan(Math.PI * 2)
    await act(async () => root.render(<></>))
    await setup({ stairType: 'spiral', sweepAngle: -Math.PI })
    await press('Curved')
    expect(stair().sweepAngle).toBe(-Math.PI)
  })

  test('a curved stair made straight gets a flight to draw, in one step', async () => {
    await setup({ stairType: 'curved' }, [])
    await press('Straight')
    expect(parts()).toHaveLength(1)
    expect(steps()).toBe(1)
    await undo()
    expect(stair()).toMatchObject({ stairType: 'curved', children: [] })
  })

  test('the opening is one control', async () => {
    await setup({ slabOpeningMode: 'none' })
    expect(container.textContent).not.toContain('Auto Cutout')
    await pick('Opening in the floor above', 'Automatic')
    expect(stair().slabOpeningMode).toBe('destination')
    expect(steps()).toBe(1)
    await drag('Opening Offset')
    expect(stair().openingOffset).toBeGreaterThan(0)
    await pick('Opening in the floor above', 'None')
    expect(stair().slabOpeningMode).toBe('none')
  })

  test('an opening that is there is on, whatever an old file says, and can be turned off', async () => {
    await setup({ slabOpeningMode: 'none' })
    const opening = FloorOpeningNode.parse({
      id: 'floor-opening_old',
      parentId: SECOND,
      source: 'stair',
      ownerId: stair().id,
      metadata: { ownerPose: {} },
      polygon: [
        [1, 1],
        [2, 1],
        [2, 2],
      ],
    })
    const group = 'Opening in the floor above'
    const on = () => row(group, 'Automatic')?.getAttribute('aria-pressed')
    expect(on()).toBe('false')
    await act(async () => useScene.getState().createNode(opening, SECOND))
    expect(on()).toBe('true')
    await pick(group, 'None')
    expect(useScene.getState().nodes[opening.id]).toBeUndefined()
    expect(on()).toBe('false')
    await undo()
    expect(on()).toBe('true')
  })

  test('Rise: custom starts from the climb it has, its flights follow the drag, and one undo', async () => {
    await setup()
    await pick('Rise', 'Custom rise')
    expect(stair().totalRise).toBeCloseTo(3, 6)
    expect(steps()).toBe(1)
    await drag('Rise', () => {
      const rise = overridesOf('stair_t')!.totalRise as number
      expect(rise).toBeGreaterThan(3)
      expect(overridesOf(FLIGHT)!.height).toBeCloseTo(rise, 6)
    })
    expect(flight().height).toBeCloseTo(stair().totalRise!, 6)
    expect(overridesOf('stair_t')).toBeUndefined()
    expect(overridesOf(FLIGHT)).toBeUndefined()
    expect(steps()).toBe(2)
    await undo()
    expect(flight().height).toBeCloseTo(3, 6)
    await pick('Rise', 'Follows level')
    expect(stair().totalRise).toBeUndefined()
  })

  test('To a deck: the rise follows it and the opening goes; back to a level it returns', async () => {
    const deck = SlabNode.parse({
      id: 'slab_deck',
      name: 'Loft {1}',
      elevation: 1.4,
      polygon: [
        [4, -2],
        [8, -2],
        [8, 2],
        [4, 2],
      ],
    })
    await setup({ slabOpeningMode: 'destination' })
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) =>
      tx.createNode(deck, GROUND),
    )
    await select('stair_t')
    expect([...selectBox('To')!.options].map((option) => option.textContent)).toContain('Loft {1}')
    await choose('To', deck.id)
    expect(stair()).toMatchObject({ deckSlabId: deck.id, slabOpeningMode: 'none' })
    expect(row('Opening in the floor above', 'None')).toBeUndefined()
    await choose('To', SECOND)
    expect(stair()).toMatchObject({ toLevelId: SECOND, slabOpeningMode: 'destination' })
    expect(stair().deckSlabId).toBeUndefined()
  })

  test('Fit is refused with its reason when there is no flight to fit', async () => {
    await setup({}, [{ segmentType: 'landing', height: 0, stepCount: 0, length: 1 }])
    expect(button('Fit uniform risers')!.disabled).toBe(true)
    expect(container.textContent).toContain('Add a flight before sizing')
    await press('Add flight')
    expect(button('Fit uniform risers')!.disabled).toBe(false)
    expect(climbed()).toBeCloseTo(3, 6)
  })

  test('Fit risers and going sizes the flights in one step', async () => {
    await setup({}, [{ stepCount: 10, length: 2 }])
    expect(container.textContent).toContain('Riser height exceeds the design target.')
    await press('Fit risers and going')
    expect(flight().stepCount).toBeGreaterThan(10)
    expect(container.textContent).not.toContain('Riser height exceeds the design target.')
    expect(steps()).toBe(1)
  })

  test('structure: a poured flight wears concrete until it is painted, and gives it back', async () => {
    await setup()
    await choose('Structure', 'concrete')
    expect(stair()).toMatchObject({ materialPreset: 'library:concrete-raw' })
    expect(stair().structure?.type).toBe('concrete')
    await choose('Structure', 'wood-stringers')
    expect(stair().materialPreset).toBeUndefined()
    expect(container.textContent).toContain('stringers at')
    await choose('Stringer count', '4')
    await choose('Max spacing', '12')
    await choose('Risers', 'yes')
    expect(stair().structure).toMatchObject({
      stringerCount: 4,
      stringerSpacing: 12 * 0.0254,
      closedRisers: true,
    })
    await choose('Risers', 'auto')
    expect(stair().structure!.closedRisers).toBeUndefined()
    await choose('Structure', 'none')
    expect(stair().structure).toBeUndefined()
  })

  test('body, guards and handrail: each row writes its own field', async () => {
    await setup()
    await choose('Body', 'side-stringers')
    await drag('Stringer depth', () =>
      expect(overridesOf('stair_t')!.construction).toMatchObject({ mode: 'side-stringers' }),
    )
    expect(stair().construction!.stringerDepth).toBeGreaterThan(0.25)
    await pick('Railing sides', 'Both')
    await choose('Style', 'glass')
    expect(stair()).toMatchObject({ railingStyle: 'glass', railingPath: 'continuous' })
    await pick('Railing layout', 'Original layout')
    expect(stair()).toMatchObject({ railingStyle: 'balusters', railingPath: 'original' })
    await toggle('Separate handrail')
    await choose('Top return', 'wall')
    await drag('Return length')
    expect(stair().handrail).toMatchObject({ height: 0.9, top: { return: 'wall' } })
    expect(stair().handrail!.top!.returnLength).toBeGreaterThan(0.1)
    await toggle('Separate handrail')
    expect(stair().handrail).toBeUndefined()
  })

  test('a dragged row goes back on Escape, and writes nothing', async () => {
    await setup({ stairType: 'curved' }, [])
    const before = stair()
    const element = handle('Inner Radius')
    await point(element, 'pointerdown', 100)
    await point(element, 'pointermove', 140)
    expect(overridesOf('stair_t')!.innerRadius).toBeDefined()
    await act(async () => {
      window.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never,
      )
    })
    expect(overridesOf('stair_t')).toBeUndefined()
    expect(stair()).toBe(before)
    expect(steps()).toBe(0)
  })

  test('the sweep reads forwards whichever way it turns', async () => {
    await setup({ stairType: 'curved', sweepAngle: -Math.PI / 2 }, [])
    await drag('Sweep')
    expect(stair().sweepAngle).toBeLessThan(-Math.PI / 2)
    await press('Clockwise')
    expect(stair().sweepAngle).toBeGreaterThan(Math.PI / 2)
  })

  test('a flight: its height is the stair’s rise, and its type and shape one step each', async () => {
    await setup({}, [{}, {}])
    await listButton('sseg_b', 'select')
    expect(container.textContent).toContain('Editing switches the stair to Custom rise')
    await drag('Height', () =>
      expect(overridesOf('stair_t')!.totalRise).toBeCloseTo(
        1.5 + (overridesOf('sseg_b')!.height as number),
        6,
      ),
    )
    expect(stair().totalRise).toBeCloseTo(1.5 + flight('sseg_b').height, 6)
    expect(steps()).toBe(1)
    await undo()
    expect(stair().totalRise).toBeUndefined()
    await press('Winder')
    expect(flight('sseg_b').winder).toMatchObject({ turn: 'left', walkingLineOffset: 0.5 })
    expect(handleOrNull('Length')).toBeNull()
    await press('Straight')
    expect(flight('sseg_b').winder).toBeUndefined()
    await press('Landing')
    expect(flight('sseg_b')).toMatchObject({ segmentType: 'landing', height: 0, stepCount: 0 })
    expect(handleOrNull('Height')).toBeNull()
  })

  test('only a part that follows another has a side to leave it by', async () => {
    await setup({}, [{}, {}])
    await listButton('sseg_a', 'select')
    expect(button('Front')).toBeUndefined()
    await select('sseg_b')
    await press('Left')
    expect(flight('sseg_b').attachmentSide).toBe('left')
  })

  test('a flight’s body starts from its stair’s, and Inherit gives it back', async () => {
    await setup({ construction: { mode: 'waist', treadThickness: 0.07 } as never })
    await select(FLIGHT)
    await choose('Body', 'open')
    expect(flight().construction).toMatchObject({ mode: 'open', treadThickness: 0.07 })
    expect([...selectBox('Body')!.options][0]!.textContent).toBe('Inherit')
    await choose('Body', 'original')
    expect(flight().construction).toBeUndefined()
  })

  test('landings of two stairs made flights together climb to their floor, as one does', async () => {
    const { MultiParametricInspector } = await import(
      '../../../editor/src/components/ui/panels/multi-parametric-inspector'
    )
    const landing = (id: string) =>
      StairSegmentNode.parse({ id, segmentType: 'landing', height: 0, stepCount: 0, length: 1 })
    const between = { fromLevelId: GROUND, toLevelId: FIRST } as const
    seed([
      { node: StairNode.parse({ id: 'stair_t', ...between }), parentId: GROUND },
      { node: landing('sseg_a'), parentId: 'stair_t' },
      { node: StairNode.parse({ id: 'stair_u', ...between }), parentId: GROUND },
      { node: landing('sseg_b'), parentId: 'stair_u' },
    ])
    useViewer.getState().setSelection({ selectedIds: ['sseg_a', 'sseg_b'] })
    await act(async () => root.render(<MultiParametricInspector />))
    await press('Stair')
    for (const id of ['sseg_a', 'sseg_b'])
      expect(flight(id)).toMatchObject({ segmentType: 'stair', height: 3, stepCount: 10 })
    // They still follow the floor: nobody fixed their rise.
    for (const id of ['stair_t', 'stair_u']) expect(nodeOf<StairNode>(id).totalRise).toBeUndefined()
    expect(steps()).toBe(1)
  })

  test('R, and +45°, on a selected flight turn the whole stair', async () => {
    await setup()
    await select(FLIGHT)
    await act(async () => void runRotationKey('r'))
    expect(stair().rotation).toBeCloseTo(Math.PI / 4, 6)
    expect(flight().rotation).toBe(0)
    await press('+45°')
    expect(stair().rotation).toBeCloseTo(Math.PI / 2, 6)
    await act(async () => void runRotationKey('t'))
    expect(stair().rotation).toBeCloseTo(Math.PI / 4, 6)
    expect(steps()).toBe(3)
  })

  test('deleting a flight goes back to its stair', async () => {
    await setup({}, [{}, {}])
    await select('sseg_b')
    const remove = [...container.querySelectorAll('button')].find((entry) =>
      entry.textContent?.startsWith('Delete'),
    )
    await act(async () => remove!.click())
    expect(stair().children as string[]).toEqual(['sseg_a'])
    expect(selected()).toEqual(['stair_t'] as never)
  })
})

const handleOrNull = (label: string) =>
  container.querySelector(`button[aria-label="Edit ${label}"]`)

describe('lift inspector', () => {
  const LIFT = 'elevator_t' as AnyNodeId
  const lift = () => nodeOf<ElevatorNode>(LIFT)
  const setup = async (patch: Partial<ElevatorNode> = {}) => {
    seed([
      {
        node: ElevatorNode.parse({
          id: LIFT,
          fromLevelId: GROUND,
          toLevelId: SECOND,
          defaultLevelId: GROUND,
          ...patch,
        }),
        parentId: 'building_t',
      },
    ])
    await select(LIFT)
  }
  const access = (level: string) =>
    [...container.querySelectorAll('[role="group"]')].filter((entry) =>
      entry.textContent?.includes('Service only'),
    )[[GROUND, FIRST, SECOND].indexOf(level as AnyNodeId)]!
  const allow = async (level: string, option: string) => {
    const found = [...access(level).querySelectorAll('button')].find(
      (entry) => entry.textContent?.trim() === option,
    )
    await act(async () => found!.click())
  }
  const calls = () =>
    [...container.querySelectorAll('button')]
      .map((entry) => entry.textContent?.trim() ?? '')
      .filter((label) => /^Call to|· (here|stop|disabled)/.test(label))

  test('+45° turns a lift where R turns it: to the next 45°', async () => {
    const twelve = (12 * Math.PI) / 180
    await setup({ rotation: twelve })
    await press('+45°')
    const byButton = lift().rotation
    expect(byButton).toBeCloseTo(Math.PI / 4, 6)
    await act(async () => useScene.getState().updateNode(LIFT, { rotation: twelve }))
    await act(async () => void runRotationKey('r'))
    expect(lift().rotation).toBe(byButton)
  })

  test('the cab and door sizes are told in the units the project shows', async () => {
    await setup()
    expect(container.textContent).toMatch(/Clear cab interior: [\d.]+m × [\d.]+m × [\d.]+m\./)
    await act(async () => useViewer.setState({ unit: 'imperial' }))
    expect(container.textContent).toMatch(/Clear cab interior: \d+'[^.]* × /)
    expect(container.textContent).not.toMatch(/Clear cab interior: [^.]*\dm/)
  })

  test('one choice per stop writes both lists and the default together, in one undo', async () => {
    await setup()
    await allow(GROUND, 'Disabled')
    expect(lift()).toMatchObject({
      disabledLevelIds: [GROUND],
      serviceOnlyLevelIds: [],
      defaultLevelId: FIRST,
    })
    expect(steps()).toBe(1)
    await allow(GROUND, 'Service only')
    expect(lift()).toMatchObject({ disabledLevelIds: [], serviceOnlyLevelIds: [GROUND] })
    await undo()
    expect(lift().disabledLevelIds).toEqual([GROUND])
    await undo()
    expect(lift().defaultLevelId).toBe(GROUND)
  })

  test('the default is never a disabled stop: not from Access, From or To, nor when all are shut', async () => {
    await setup({ disabledLevelIds: [FIRST] })
    await choose('From level', FIRST)
    expect(lift()).toMatchObject({ fromLevelId: FIRST, defaultLevelId: SECOND })
    expect([...selectBox('Default floor')!.options].map(({ value }) => value)).toEqual([SECOND])
    // Its stops are the first and second floors now.
    await act(async () => {
      const shut = [...container.querySelectorAll('[role="group"] button')].filter(
        (entry) => entry.textContent?.trim() === 'Disabled',
      )
      ;(shut.at(-1) as HTMLButtonElement).click()
    })
    expect(lift().defaultLevelId).toBeNull()
    expect(selectBox('Default floor')).toBeNull()
    expect(container.textContent).toContain('Every stop is disabled')
  })

  test('To keeps a default that is still served and open', async () => {
    await setup({ defaultLevelId: FIRST })
    await choose('To level', FIRST)
    expect(lift()).toMatchObject({ toLevelId: FIRST, defaultLevelId: FIRST })
    await choose('Default floor', GROUND)
    expect(lift().defaultLevelId).toBe(GROUND)
    expect(steps()).toBe(2)
  })

  test('the opening is the switch a stair has, and is on until it is turned off', async () => {
    await setup()
    const group = 'Openings in the floors and ceilings'
    const on = () => row(group, 'Automatic')?.getAttribute('aria-pressed')
    expect(on()).toBe('true')
    await pick(group, 'None')
    expect(lift().slabOpeningMode).toBe('none')
    expect(on()).toBe('false')
    await pick(group, 'Automatic')
    expect(lift().slabOpeningMode).toBe('destination')
    expect(steps()).toBe(2)
  })

  test('an opening that is there is on, whatever an old file says, and can be turned off', async () => {
    await setup({ slabOpeningMode: 'none' })
    const opening = FloorOpeningNode.parse({
      id: 'floor-opening_old',
      parentId: SECOND,
      source: 'elevator',
      ownerId: lift().id,
      metadata: { ownerPose: {} },
      polygon: [
        [1, 1],
        [2, 1],
        [2, 2],
      ],
    })
    const group = 'Openings in the floors and ceilings'
    const on = () => row(group, 'Automatic')?.getAttribute('aria-pressed')
    expect(on()).toBe('false')
    await act(async () => useScene.getState().createNode(opening, SECOND))
    expect(on()).toBe('true')
    await pick(group, 'None')
    expect(useScene.getState().nodes[opening.id]).toBeUndefined()
    expect(on()).toBe('false')
    await undo()
    expect(on()).toBe('true')
  })

  test('calls say where the cab is and which stops it makes, without a scene edit', async () => {
    await setup()
    expect(calls()).toEqual(['Ground floor · here', 'Call to Floor 1', 'Call to Floor 2'])
    await press('Call to Floor 2')
    expect(useInteractive.getState().elevators[LIFT]?.requestedStops).toEqual([SECOND])
    expect(calls()[2]).toBe('Floor 2 · stop 1')
    await act(async () =>
      useInteractive.getState().setElevatorState(LIFT, {
        currentLevelId: SECOND,
        requestedStops: [],
      }),
    )
    expect(calls()).toEqual(['Call to Ground floor', 'Call to Floor 1', 'Floor 2 · here'])
    expect(steps()).toBe(0)
    useInteractive.getState().removeElevator(LIFT)
  })

  test('a disabled stop cannot be called', async () => {
    await setup({ disabledLevelIds: [FIRST], serviceOnlyLevelIds: [SECOND] })
    expect(button('Floor 1 · disabled')!.disabled).toBe(true)
    expect(button('Call to Floor 2 · service')!.disabled).toBe(false)
  })

  test('sizes hold each other while one is dragged, and a preset is one step', async () => {
    await setup({ shaftWidth: 1.9 } as never)
    await drag('Width', () =>
      expect(overridesOf(LIFT)!.shaftWidth as number).toBeGreaterThanOrEqual(
        overridesOf(LIFT)!.width as number,
      ),
    )
    expect(lift().shaftWidth!).toBeGreaterThanOrEqual(lift().width)
    expect(steps()).toBe(1)
    const service = container.querySelector('[data-preset-id="service"]') as HTMLButtonElement
    await act(async () => service.click())
    expect(lift()).toMatchObject({ width: 2.4, depth: 3, doorStyle: 'single-left' })
    expect(service.getAttribute('aria-checked')).toBe('true')
    expect(steps()).toBe(2)
    await press('Reset cab')
    expect(lift().width).not.toBe(2.4)
    expect(steps()).toBe(3)
  })

  test('the cutaway is not saved', async () => {
    await setup()
    const before = lift()
    await toggle('Cutaway shaft')
    expect(useElevatorCutaway.getState().nodeId).toBe(LIFT)
    await toggle('Cutaway shaft')
    expect(useElevatorCutaway.getState().nodeId).toBeNull()
    expect(lift()).toBe(before)
    expect(steps()).toBe(0)
  })

  test('the row pointed at or focused is known, and forgotten when left or unmounted', async () => {
    await setup()
    const over = (type: string, element: Element, related: Element | null) =>
      act(async () => {
        element.dispatchEvent(
          new dom.PointerEvent(type, { bubbles: true, relatedTarget: related as never }) as never,
        )
      })
    const width = handle('Width')
    await over('pointerover', width, document.body)
    expect(useInspectedField.getState().field).toEqual({ nodeId: LIFT, key: 'width' })
    await over('pointerout', width, document.body)
    expect(useInspectedField.getState().field).toBeNull()
    await act(async () =>
      handleOrNull('Door Width')!.dispatchEvent(
        new dom.FocusEvent('focusin', { bubbles: true }) as never,
      ),
    )
    expect(useInspectedField.getState().field?.key).toBe('doorWidth')
    await act(async () => useViewer.getState().setSelection({ selectedIds: [] }))
    expect(useInspectedField.getState().field).toBeNull()
  })
})

describe('roof inspector', () => {
  const ROOF = 'roof_t'
  const roof = () => nodeOf<RoofNode>(ROOF)
  const plane = (id: string) => nodeOf<RoofSegmentNode>(id)
  const setup = async (
    planes: Partial<RoofSegmentNode>[] = [{}, {}],
    patch: Partial<RoofNode> = {},
  ) => {
    seed([
      { node: RoofNode.parse({ id: ROOF, ...patch }), parentId: SECOND },
      ...planes.map((entry, index) => ({
        node: RoofSegmentNode.parse({
          id: `rseg_${'abc'[index]}`,
          roofType: 'gable',
          width: 6,
          depth: 4,
          position: [index * 8, 0, 0],
          ...entry,
        }),
        parentId: ROOF,
      })),
    ])
    await select(ROOF)
  }

  test('planes: select, move, remove and undo, and Draw Segment keeps the roof to join', async () => {
    await setup()
    await listButton('rseg_b', 'up')
    expect(roof().children as string[]).toEqual(['rseg_b', 'rseg_a'])
    await listButton('rseg_a', 'remove')
    expect(roof().children as string[]).toEqual(['rseg_b'])
    expect(steps()).toBe(2)
    await undo()
    await undo()
    expect(roof().children as string[]).toEqual(['rseg_a', 'rseg_b'])
    await press('Draw Segment')
    expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'roof' })
    expect(selected()).toEqual([ROOF] as never)
    await act(async () => useEditor.setState({ mode: 'select', tool: null } as never))
    await listButton('rseg_b', 'select')
    expect(selected()).toEqual(['rseg_b'] as never)
  })

  test('an eave row moves every plane it fits, previewed and in one undo', async () => {
    await setup([{ overhang: 0.3 }, { overhang: 0.5 }, { roofType: 'barrel', overhang: 0.2 }])
    const before = ['rseg_a', 'rseg_b'].map((id) => plane(id).overhang)
    await drag('Eave overhang', () => {
      expect(overridesOf('rseg_a')?.overhang).toBeDefined()
      expect(overridesOf('rseg_b')?.overhang).toBeDefined()
      expect(overridesOf('rseg_c')).toBeUndefined()
    })
    expect(plane('rseg_a').overhang).toBeCloseTo(plane('rseg_b').overhang, 6)
    expect(plane('rseg_c').overhang).toBe(0.2)
    expect(overridesOf('rseg_a')).toBeUndefined()
    expect(steps()).toBe(1)
    await undo()
    expect(['rseg_a', 'rseg_b'].map((id) => plane(id).overhang)).toEqual(before)
  })

  test('planes with different eaves say Mixed, and a click on the row leaves them so', async () => {
    await setup([{ overhang: 0.3 }, { overhang: 0.5 }])
    const label = handle('Eave overhang').closest('.group')!
    expect(label.textContent).toContain('Mixed')
    const before = useScene.getState().nodes
    await point(handle('Eave overhang'), 'pointerdown', 100)
    await point(handle('Eave overhang'), 'pointerup', 100)
    expect(useScene.getState().nodes).toBe(before)
    expect(steps()).toBe(0)
    await drag('Eave overhang')
    expect(steps()).toBe(1)
    expect(handle('Eave overhang').closest('.group')!.textContent).not.toContain('Mixed')
  })

  test('its height dragged and taken back leaves nothing behind it', async () => {
    await setup([{}], { support: { kind: 'walls' } } as never)
    const element = handle('Y')
    await point(element, 'pointerdown', 100)
    await point(element, 'pointermove', 140)
    expect(overridesOf(ROOF)).toHaveProperty('support')
    // Back where it started it follows the walls again, still held.
    await point(element, 'pointermove', 100)
    expect(overridesOf(ROOF)).not.toHaveProperty('support')
    await point(element, 'pointermove', 140)
    await point(element, 'pointermove', 100)
    await act(async () => {
      window.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape' }) as never)
    })
    expect(overridesOf(ROOF)).toBeUndefined()
    expect(roof().support?.kind).toBe('walls')
    expect(steps()).toBe(0)
  })

  test('glazing acts on all planes, keeps what each has besides, and says when they differ', async () => {
    await setup([{}, { roofSystem: 'glazed' }])
    expect(container.textContent).toContain('Choose one roof system')
    expect(container.textContent).toContain('Changes apply to all 2 roof segments.')
    expect(handleOrNull('Frame width')).toBeNull()
    await press('Glazed')
    expect(['rseg_a', 'rseg_b'].map((id) => plane(id).roofSystem)).toEqual(['glazed', 'glazed'])
    expect(steps()).toBe(1)
    const solid = { ...plane('rseg_b').glazing, panelType: 'solid' } as never
    await act(async () => useScene.getState().updateNode('rseg_b' as AnyNodeId, { glazing: solid }))
    clearSceneHistory()
    await drag('Frame width')
    expect(plane('rseg_a').glazing!.frameWidth).toBeCloseTo(plane('rseg_b').glazing!.frameWidth, 6)
    expect(plane('rseg_a').glazing!.panelType).not.toBe('solid')
    expect(plane('rseg_b').glazing!.panelType).toBe('solid')
    expect(steps()).toBe(1)
    // One panel is one plane's own.
    expect(container.textContent).not.toContain('Panel infill\n')
    expect(selectBox('Roof face')).toBeNull()
  })

  test('a roof one plane of which takes no glass stays standard', async () => {
    await setup([{}, { roofType: 'hip' }])
    expect(button('Glazed')).toBeUndefined()
    expect(container.textContent).toContain('Glazing is available for gable')
  })

  test('its height row takes it off the walls; the plan rows leave it on them', async () => {
    await setup([{}], { support: { kind: 'walls' } } as never)
    await drag('X')
    expect(roof().support?.kind).toBe('walls')
    await drag('Y')
    expect(roof().support?.kind).toBe('level')
    await pick('Height', 'Follows walls')
    expect(roof().support?.kind).toBe('walls')
  })

  test('features are listed, selected, and added with their tool', async () => {
    await setup([{}])
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) =>
      tx.createNode(
        ChimneyNode.parse({ id: 'chimney_t', roofSegmentId: 'rseg_a' }),
        'rseg_a' as AnyNodeId,
      ),
    )
    await select(ROOF)
    await press('Add Skylight')
    expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'skylight' })
    await act(async () => useEditor.setState({ mode: 'select', tool: null } as never))
    await select(ROOF)
    expect(container.textContent).toContain('Chimney 1')
    await listButton('chimney_t', 'select')
    expect(selected()).toEqual(['chimney_t'] as never)
  })
})
