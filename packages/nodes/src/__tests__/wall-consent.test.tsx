import { afterEach, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'

// It looks for a document once, when it is read: a menu would never open here.
mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNode,
  type AnyNodeId,
  applySceneSnapshot,
  emitter,
  getSceneDocument,
  nodeRegistry,
  SeparatorNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WALL_ASSEMBLY_PRESETS,
  WallNode,
} from '@pascal-app/core'
import {
  deleteByHand,
  editByHand,
  Inspector,
  SliderControl,
  useEditor,
  useFloorplanMode,
  useInspectorExpanded,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { createRoot as createThreeRoot, extend } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import * as three from 'three'
import { FloorplanModeCoordinator } from '../../../editor/src/components/editor/floorplan-mode-coordinator'
import { NodeArrowHandles } from '../../../editor/src/components/editor/node-arrow-handles'
import { FloorplanDimensionEditOverlay } from '../../../editor/src/components/editor-2d/renderers/floorplan-dimension-edit-overlay'
import { commitMultiNodeFields } from '../../../editor/src/components/ui/panels/multi-field-value'
import { cancelGestures } from '../../../editor/src/lib/gesture-lifecycle'
import { runRedo, runUndo } from '../../../editor/src/lib/history'
import { commitRoomPush, useRoomHandleDrag } from '../../../editor/src/lib/room-handle-drag'
import { wallFollowsLevelPatch } from '../wall/intent'
import { wallAssemblyMultiControls, wallReferenceModel } from '../wall/panel-model'
import { installEditorScene, level } from './editor-scene'
import { inspectorRows } from './inspector-rows'
import { drawn, yes } from './question'
import { JOINS, MID, rooms, twoStoreyHouse } from './two-storeys'

// Whatever is done to a wall by hand, a person is asked before a room upstairs or down goes. What
// decides it is the rooms before and after, not which field was written.

let stop = () => {}
let close: () => Promise<void> = async () => {}
afterEach(async () => {
  await close()
  close = async () => {}
  stop()
  stop = () => {}
  useFloorplanMode.getState().dismissNotice()
})
installEditorScene()

const EAST = 'wall_e' as AnyNodeId
const nodes = () => useScene.getState().nodes as Record<AnyNodeId, AnyNode>
const wall = (id: AnyNodeId = EAST) => nodes()[id] as WallNode
const asked = () => useFloorplanMode.getState().notice?.message
const steps = () => useScene.temporal.getState().pastStates.length
const house = async (mode: '2d' | '3d' = '2d', through = false) => {
  stop()
  useFloorplanMode.getState().dismissNotice()
  stop = await twoStoreyHouse(mode, through)
}
const select = (...ids: AnyNodeId[]) =>
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: ids })
/** The rooms of the house. One left open beside the wall itself is seen; on another storey it is not. */
const roomsNow = (id: AnyNodeId) =>
  Object.values(nodes())
    .filter(
      (node) =>
        node.type === 'zone' &&
        (node.parentId === wall(id).parentId || node.enclosureStatus !== 'open'),
    )
    .map(({ id }) => id)
    .sort()

const LOWERED: Record<string, () => void> = {
  'its top put at 2.2 m': () =>
    void editByHand([
      { id: MID, data: { top: { target: level.id, feature: 'elevation', offset: 2.2 } } as never },
    ]),
  'its height typed as 2.2 m': () =>
    void editByHand([{ id: MID, data: { top: undefined, height: 2.2 } as never }]),
  'made to follow the level again': () =>
    void editByHand([{ id: MID, data: wallFollowsLevelPatch(wall(MID), nodes()) as never }]),
  'the height of several walls': () =>
    commitMultiNodeFields([MID], () => ({ top: undefined, height: 2.2 }) as never),
}
for (const [name, lower] of Object.entries(LOWERED))
  test(`the wall between them from downstairs, ${name}, asks before two rooms upstairs become one`, async () => {
    stop = await twoStoreyHouse('2d', true)
    const before = nodes()
    await act(async () => lower())
    expect(asked()).toMatch(JOINS)
    expect(nodes()).toBe(before)
    drawn()
    await act(async () => lower())
    expect(nodes()).toBe(before)
    await yes()
    expect(rooms()).toHaveLength(1)
    expect(steps()).toBe(1)
  })

const layers = structuredClone(WALL_ASSEMBLY_PRESETS[0]!.assembly)
/** Two values or more for every field a wall has. A field added to the schema has to be added. */
const FIELDS: Record<string, unknown[]> = {
  object: ['node'],
  type: ['wall'],
  id: [EAST],
  name: ['East wall', ''],
  parentId: [level.id],
  visible: [false],
  camera: [undefined],
  metadata: [{ roomBoundary: false }, { note: 'kept' }],
  children: [[]],
  start: [
    [4, 1],
    [3, 0],
    [4, -1],
    [9, 9],
  ],
  end: [
    [4, 3],
    [3, 4],
    [4, 5],
    [9, 9],
  ],
  thickness: [0.05, 0.4, 1],
  height: [1, 2.2, 2.5, 5.5, 9],
  endHeightOffset: [-3, -1, 1],
  curveOffset: [1, -1, 0.2],
  top: [
    undefined,
    { target: level.id, feature: 'elevation', offset: 2.2 },
    { target: level.id, feature: 'elevation', offset: 9 },
  ],
  frontSide: ['interior', 'exterior'],
  backSide: ['interior', 'exterior'],
  fillToTerrain: [true],
  supportOffset: [1, -1],
  links: [[]],
}

const shape = Object.keys(WallNode.shape)
test('every field of a wall is tried', () => {
  for (const key of Object.keys(FIELDS)) expect(shape).toContain(key)
})

describe('a field asks exactly when a room goes', () => {
  // A field with no values of its own is given what the schema has for it, and is cleared.
  test.each(shape)('%s', async (key) => {
    for (const id of [EAST, MID])
      for (const value of FIELDS[key] ?? [undefined]) {
        if (key === 'id' && id !== EAST) continue
        await house()
        const data = { [key]: key === 'parentId' ? wall(id).parentId : value } as Partial<AnyNode>
        const before = roomsNow(id)
        try {
          await act(async () => useScene.getState().updateNode(id, data))
        } catch {
          // The scene does not take it, asked or not.
          continue
        }
        const goes = before.some((room) => !roomsNow(id).includes(room))
        await house()
        const untouched = nodes()
        await act(async () => void editByHand([{ id, data }]))
        const says = `${id} ${key} ${JSON.stringify(value)}: ${asked()}`
        expect(`${says} ${nodes() !== untouched || !goes}`).toBe(`${says} ${!goes}`)
        if (!goes) expect(says).toEndWith(': undefined')
      }
  })
})

/** Every control of the wall panels, with the values it can be given. */
async function controls(id: AnyNodeId) {
  await house()
  select(id)
  const rows = inspectorRows(nodeRegistry.forNode(wall(id))?.parametrics as never)
  const tries: Array<[string, () => void]> = []
  for (const { key, field, set, value } of rows) {
    if (field.kind === 'number') {
      const { min = 0.01, max = 20 } = field
      for (const next of new Set([min, 0.5, 1, 2.2, 3, max, -1]))
        if (next >= min && next <= max && next !== value)
          tries.push([`${key} ${next}`, () => set(next)])
    } else if (field.kind === 'boolean') tries.push([`${key} ${!value}`, () => set(!value)])
    else if (field.kind === 'enum')
      for (const next of field.options)
        if (next !== value) tries.push([`${key} ${next}`, () => set(next)])
  }
  for (const control of wallAssemblyMultiControls([wall(id)]))
    if ('options' in control && 'onChange' in control)
      for (const { value } of control.options as { value: string }[])
        tries.push([
          `several: ${control.id} ${value}`,
          () => (control.onChange as (v: string) => void)(value),
        ])
  for (const { value } of wallReferenceModel([wall(id)], nodes()).options)
    tries.push([
      `several: reference ${value}`,
      () => wallReferenceModel([wall(id)], nodes()).apply(value),
    ])
  return tries
}

test.each([EAST, MID])('no control of the panels of %s takes a room away unasked', async (id) => {
  const tries = await controls(id)
  expect(tries.length).toBeGreaterThan(20)
  const quiet: string[] = []
  let questions = 0
  for (const [name, set] of tries) {
    await house()
    select(id)
    const before = roomsNow(id)
    await act(async () => set())
    if (before.some((room) => !roomsNow(id).includes(room))) quiet.push(name)
    if (!asked()) continue
    // It cannot be built: that is no question.
    if (!/ will /.test(asked()!)) continue
    questions++
    // Answered once: it is written, in one step.
    await yes()
    if (asked() || steps() !== 1) quiet.push(`${name}, answered`)
  }
  expect(quiet).toEqual([])
  expect(questions).toBeGreaterThan(0)
})

/** One part of the editor in a document of its own. */
async function mount(part: React.ReactNode) {
  let frames: (() => void)[] = []
  // The scene's harness holds portals back; what is mounted here draws its own.
  ;(ReactDOM.createPortal as unknown as { mockRestore?: () => void }).mockRestore?.()
  const dom = new Window({ url: 'http://localhost' }) as any
  const globals = {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: dom.ResizeObserver,
    requestAnimationFrame: (run: () => void) => frames.push(run),
    cancelAnimationFrame: () => {},
  } as Record<string, unknown>
  for (const name of [
    'Element',
    'HTMLElement',
    'HTMLInputElement',
    'Node',
    'NodeFilter',
    'CustomEvent',
    'getComputedStyle',
  ])
    globals[name] = dom[name]
  globals.DOMPoint = class {
    matrixTransform() {
      return this
    }
    constructor(
      public x: number,
      public y: number,
    ) {}
  }
  const saved = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  )
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  const box = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(box)
  close = async () => {
    await act(async () => root.unmount())
    for (const [name, value] of saved)
      if (value) Object.defineProperty(globalThis, name, value)
      else Reflect.deleteProperty(globalThis, name)
  }
  dom.requestAnimationFrame = globals.requestAnimationFrame
  dom.cancelAnimationFrame = globals.cancelAnimationFrame
  await act(async () =>
    root.render(
      <>
        <FloorplanModeCoordinator />
        {part}
      </>,
    ),
  )
  /** What the browser does between two events when it has the time. */
  const paint = async () => {
    for (let frame = 0; frame < 2; frame++) {
      const due = frames
      frames = []
      await act(async () => {
        for (const run of due) run()
      })
    }
  }
  const button = (name: string) =>
    [...box.querySelectorAll('[role="status"] button')].find(
      ({ textContent }) => textContent === name,
    ) as HTMLButtonElement | undefined
  return { dom, box, paint, button }
}

async function inspect(id: AnyNodeId, through = false) {
  await house('2d', through)
  select(id)
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  const page = await mount(
    <>
      <Inspector />
      <FloorplanDimensionEditOverlay />
    </>,
  )
  const { dom, box } = page
  /** Types a value in the field, as a person does, and says what happened to it. */
  const type = async (label: string, value: string, end = 'Enter') => {
    const button = box.querySelector(`button[aria-label="Edit ${label}"]`)
    if (!button) throw new Error(`no ${label} field`)
    await act(async () => button.click())
    const input = box.querySelector('input:focus') ?? box.querySelector('input[type="text"]')
    await enter(dom, input, value, end)
  }
  return { ...page, type }
}

async function enter(dom: any, input: any, value: string | null, end?: string) {
  await act(async () => input.focus())
  if (value !== null)
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        value,
      )
      input.dispatchEvent(new dom.Event('input', { bubbles: true }))
      input.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '0', bubbles: true }))
    })
  if (end)
    for (const type of ['keydown', 'keyup'])
      await act(async () => {
        const on = input.isConnected ? input : dom.document.body
        on.dispatchEvent(new dom.KeyboardEvent(type, { key: end, bubbles: true }))
      })
}

describe('one question for one edit', () => {
  test.each([
    ['Curve', EAST, '1.5'],
    ['Length', MID, '3'],
  ] as const)('%s typed in the inspector of one wall is asked once', async (label, id, value) => {
    const { type, paint, button } = await inspect(id)
    await type(label, value)
    expect(asked()).toMatch(JOINS)
    await paint()
    // Opened again, it is asked anew.
    await type(label, value)
    expect(rooms()).toHaveLength(2)
    await paint()
    await act(async () => button('Join rooms')!.click())
    expect(asked()).toBeUndefined()
    expect(rooms()).toHaveLength(1)
    expect(steps()).toBe(1)
  })

  const LEFT: Record<string, (type: Awaited<ReturnType<typeof inspect>>['type']) => Promise<void>> =
    {
      'called off with Escape': (type) => type('Length', '2', 'Escape'),
      'given its own value back': (type) => type('Length', '4'),
      'closed as it was': (type) => type('Length', null as never),
      'left for another wall': async () => {
        await act(async () => select(EAST))
        await act(async () => select(MID))
      },
    }
  for (const [name, leave] of Object.entries(LEFT))
    test(`the question goes when the field is ${name}`, async () => {
      const { type, paint, button } = await inspect(MID)
      await type('Length', '3')
      expect(asked()).toMatch(JOINS)
      await leave(type)
      expect(asked()).toBeUndefined()
      await type('Length', '3')
      expect(rooms()).toHaveLength(2)
      expect(asked()).toMatch(JOINS)
      await paint()
      await act(async () => button('Join rooms')!.click())
      expect(rooms()).toHaveLength(1)
    })

  /** The dimension of the partition, clicked in the plan. */
  async function dimension() {
    await house()
    const { dom, paint, button } = await mount(<FloorplanDimensionEditOverlay />)
    const at = {
      'witness-start-x': 0,
      'witness-start-y': 2,
      'witness-end-x': 4,
      'witness-end-y': 2,
      value: 4,
      text: '4 m',
    }
    const attrs = Object.entries(at).map(([key, v]) => `data-floorplan-dimension-${key}="${v}"`)
    const host = dom.document.body.appendChild(dom.document.createElement('div'))
    host.innerHTML = `<div data-node-id="${MID}"><div data-floorplan-annotation-label="" ${attrs.join(' ')}><i data-floorplan-dimension-hit=""></i></div></div>`
    const open = async () => {
      await act(async () =>
        host
          .querySelector('i')
          .dispatchEvent(new dom.MouseEvent('click', { bubbles: true, button: 0 })),
      )
      return dom.document.querySelector('[data-floorplan-dimension-edit-overlay] input')
    }
    return { dom, open, paint, button }
  }

  test('a dimension: the same value twice in one field is written', async () => {
    const { dom, open, paint } = await dimension()
    const input = await open()
    await enter(dom, input, '3', 'Enter')
    expect(asked()).toMatch(JOINS)
    await enter(dom, input, null, 'Enter')
    expect(rooms()).toHaveLength(2)
    await paint()
    await act(async () =>
      input.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, repeat: true }),
      ),
    )
    expect(rooms()).toHaveLength(2)
    await enter(dom, input, null, 'Enter')
    expect(rooms()).toHaveLength(1)
    expect(steps()).toBe(1)
  })

  test('a dimension: the button writes it and closes the field, which keeps its focus till then', async () => {
    const { dom, open, paint, button } = await dimension()
    await enter(dom, await open(), '3', 'Enter')
    await paint()
    const yes = button('Join rooms')!
    const press = new dom.MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => void yes.dispatchEvent(press))
    expect(press.defaultPrevented).toBe(true)
    await act(async () => yes.click())
    expect(rooms()).toHaveLength(1)
    expect(asked()).toBeUndefined()
    expect(dom.document.querySelector('[data-floorplan-dimension-edit-overlay]')).toBeNull()
  })

  const ABANDONED: Record<string, (dom: any, input: any) => Promise<void>> = {
    Escape: (dom, input) => enter(dom, input, null, 'Escape'),
    'a click elsewhere': (dom, input) =>
      act(async () => {
        dom.document.body.dispatchEvent(new dom.PointerEvent('pointerdown', { bubbles: true }))
        input.dispatchEvent(new dom.FocusEvent('focusout', { bubbles: true }))
      }) as never,
    'the length it had': (dom, input) => enter(dom, input, '4', 'Enter'),
    'another value': (dom, input) => enter(dom, input, '3.5'),
  }
  for (const [name, abandon] of Object.entries(ABANDONED))
    test(`a dimension left by ${name} is asked about again`, async () => {
      const { dom, open, paint } = await dimension()
      const input = await open()
      await enter(dom, input, '3', 'Enter')
      expect(asked()).toMatch(JOINS)
      await abandon(dom, input)
      expect(asked()).toBeUndefined()
      const again = await open()
      await enter(dom, again, '3', 'Enter')
      expect(rooms()).toHaveLength(2)
      expect(asked()).toMatch(JOINS)
      await paint()
      await enter(dom, again, null, 'Enter')
      expect(rooms()).toHaveLength(1)
    })
})

describe('what goes on by itself answers nothing', () => {
  const length = () => {
    const { start, end } = wall(MID)
    return Math.hypot(end[0] - start[0], end[1] - start[1])
  }
  /** The slider of the length of the partition, under the pointer. */
  async function slider() {
    const page = await inspect(MID)
    const { dom, box } = page
    const row = box
      .querySelector('button[aria-label="Edit Length"]')
      .closest('.group') as HTMLElement
    await act(async () =>
      row.dispatchEvent(new dom.MouseEvent('mouseover', { bubbles: true }) as never),
    )
    const key = (type: string, name: string, extra = {}) =>
      act(async () =>
        dom.document.body.dispatchEvent(
          new dom.KeyboardEvent(type, { key: name, code: name, bubbles: true, ...extra }),
        ),
      )
    const label = row.querySelector('.cursor-ew-resize')!
    const wheel = (deltaY = 100) =>
      act(async () => void label.dispatchEvent(new dom.WheelEvent('wheel', { deltaY }) as never))
    const pointer = (type: string, clientX: number, buttons = 1) =>
      act(async () =>
        label.dispatchEvent(
          new dom.PointerEvent(type, { bubbles: true, pointerId: 1, clientX, buttons }) as never,
        ),
      )
    return { ...page, key, wheel, pointer }
  }
  const untouched = (at: number, taken: number) => {
    expect(rooms()).toHaveLength(2)
    expect(length()).toBeCloseTo(at)
    expect(steps()).toBe(taken)
    expect(asked()).toMatch(JOINS)
  }

  test('a key held down, before and after the question is drawn', async () => {
    const { key, paint } = await slider()
    const shift = { shiftKey: true }
    await key('keydown', 'Shift', shift)
    await key('keydown', 'ArrowDown', shift)
    untouched(4, 0)
    for (let i = 0; i < 3; i++) await key('keydown', 'ArrowDown', { ...shift, repeat: true })
    untouched(4, 0)
    await paint()
    for (let i = 0; i < 3; i++) await key('keydown', 'ArrowDown', { ...shift, repeat: true })
    // Whatever the event says of itself, the key has not been up.
    await key('keydown', 'ArrowDown', shift)
    untouched(4, 0)
    await key('keyup', 'ArrowDown', shift)
    await key('keydown', 'ArrowDown', shift)
    expect(rooms()).toHaveLength(1)
    expect(length()).toBeCloseTo(3.9)
    expect(steps()).toBe(1)
    expect(asked()).toBeUndefined()
  })

  test('a key pressed twice before the question is drawn', async () => {
    const { key, paint } = await slider()
    const press = async () => {
      await key('keydown', 'ArrowDown', { shiftKey: true })
      await key('keyup', 'ArrowDown', { shiftKey: true })
    }
    await press()
    await press()
    untouched(4, 0)
    await paint()
    await press()
    expect(rooms()).toHaveLength(1)
  })

  test('the wheel, which stops at the last length that joins nothing', async () => {
    const { wheel, paint, button } = await slider()
    while (!asked()) await wheel()
    const [at, taken] = [length(), steps()]
    expect(at).toBeLessThan(4)
    await wheel()
    untouched(at, taken)
    await paint()
    for (let i = 0; i < 5; i++) await wheel()
    untouched(at, taken)
    // Back the other way there is nothing to ask.
    await wheel(-100)
    expect(asked()).toBeUndefined()
    expect(length()).toBeGreaterThan(at)
    await wheel()
    await wheel()
    await paint()
    await act(async () => button('Join rooms')!.click())
    expect(rooms()).toHaveLength(1)
    expect(length()).toBeCloseTo(at - 0.01)
    expect(asked()).toBeUndefined()
  })

  test('a drag of the slider, which can be answered once it is let go', async () => {
    const { pointer, paint, button } = await slider()
    const shown = () => useLiveNodeOverrides.getState().get(MID)?.end as number[] | undefined
    await pointer('pointerdown', 100)
    for (let x = 96; x >= 40; x -= 4) await pointer('pointermove', x)
    const at = 4 - shown()![0]!
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(0.1)
    untouched(4, 0)
    await paint()
    for (let x = 36; x >= 0; x -= 4) await pointer('pointermove', x)
    untouched(4, 0)
    expect(4 - shown()![0]!).toBeCloseTo(at)
    expect(button('Join rooms')).toBeUndefined()
    await pointer('pointerup', 0, 0)
    // Nothing is written before the answer, and nothing shown short of it is left.
    untouched(4, 0)
    expect(shown()).toBeUndefined()
    await paint()
    await act(async () => button('Join rooms')!.click())
    expect(rooms()).toHaveLength(1)
    expect(length()).toBeCloseTo(3.75)
    expect(steps()).toBe(1)
    await act(async () => useScene.temporal.getState().undo())
    expect(rooms()).toHaveLength(2)
    expect(length()).toBeCloseTo(4)
  })

  test.each([
    ['Height', MID],
    ['Length', EAST],
  ] as const)('%s dragged into a question and not answered is as it was', async (name, id) => {
    const page = await inspect(id, id === MID)
    const before = nodes()
    const at = page.box
      .querySelector(`button[aria-label="Edit ${name}"]`)
      .closest('.group')
      .querySelector('.cursor-ew-resize')
    const pointer = (type: string, clientX: number) =>
      act(async () =>
        at.dispatchEvent(new page.dom.PointerEvent(type, { bubbles: true, pointerId: 1, clientX })),
      )
    await pointer('pointerdown', 4000)
    for (let x = 3996; x > 0 && !asked(); x -= 4) await pointer('pointermove', x)
    expect(asked()).toMatch(JOINS)
    await pointer('pointerup', 0)
    expect(asked()).toMatch(JOINS)
    expect(nodes()).toBe(before)
    expect(steps()).toBe(0)
    await act(async () =>
      page.dom.document.body.dispatchEvent(
        new page.dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    )
    expect(asked()).toBeUndefined()
    expect(nodes()).toBe(before)
    expect(useLiveNodeOverrides.getState().get(id)).toBeUndefined()
  })

  test('a drag that comes back has nothing to ask', async () => {
    const { pointer } = await slider()
    await pointer('pointerdown', 100)
    await pointer('pointermove', 0)
    expect(asked()).toMatch(JOINS)
    await pointer('pointermove', 96)
    expect(asked()).toBeUndefined()
    await pointer('pointerup', 96, 0)
    expect(asked()).toBeUndefined()
    expect(length()).toBeCloseTo(3.99)
  })

  test('nor has one that comes back to the last length that was free', async () => {
    const { pointer, button } = await slider()
    await pointer('pointerdown', 100)
    await pointer('pointermove', 96)
    expect(asked()).toBeUndefined()
    await pointer('pointermove', 0)
    expect(asked()).toMatch(JOINS)
    await pointer('pointermove', 96)
    expect(asked()).toBeUndefined()
    await pointer('pointerup', 96, 0)
    expect(asked()).toBeUndefined()
    expect(button('Join rooms')).toBeUndefined()
    expect(rooms()).toHaveLength(2)
    expect(length()).toBeCloseTo(3.99)
    expect(steps()).toBe(1)
  })

  test('what nobody knows of', async () => {
    const { paint, key } = await slider()
    const set = () => editByHand([{ id: MID, data: { end: [3, 2] } as never }])
    await act(async () => void set())
    await paint()
    await act(async () => void set())
    // After a key, but not in it.
    await key('keydown', 'x')
    await act(async () => void set())
    untouched(4, 0)
  })

  test('a push let go on something else than it showed', async () => {
    const { paint, button } = await slider()
    const push = () => commitRoomPush({ wallId: EAST, t0: 0, t1: 1 } as never, [1, 0], 1)
    await act(async () => void push())
    await paint()
    await act(async () => void push())
    expect(rooms()).toHaveLength(2)
    expect(asked()).toMatch(JOINS)
    await act(async () => button('Join rooms')!.click())
    expect(rooms()).toHaveLength(1)
    expect(steps()).toBe(1)
  })
})

test('a question stays until it is answered, and what only tells goes by itself', async () => {
  const { type, dom, paint, button } = await inspect(MID)
  const timers: (() => void)[] = []
  dom.setTimeout = (run: () => void) => timers.push(run)
  const later = () =>
    act(async () => {
      for (const run of timers.splice(0)) run()
    })
  await type('Length', '3')
  await later()
  expect(asked()).toMatch(JOINS)
  await paint()
  // Asked for again it is the same question.
  await act(async () =>
    useFloorplanMode.getState().renewNotice(useFloorplanMode.getState().notice!.answer),
  )
  await later()
  await act(async () => button('Join rooms')!.click())
  expect(rooms()).toHaveLength(1)
  await act(async () => useFloorplanMode.getState().showNotice('Only told'))
  expect(asked()).toBe('Only told')
  await later()
  expect(asked()).toBeUndefined()
})

describe('an arrow key held down on what is selected in the plan', () => {
  const LINE = 'separator_line' as AnyNodeId
  const Keys = () => {
    useKeyboard()
    return null
  }
  async function plan(id: AnyNodeId) {
    await house()
    if (id === LINE)
      await act(async () =>
        useScene
          .getState()
          .createNode(
            SeparatorNode.parse({ id: LINE, parentId: level.id, start: [0, 2], end: [4, 2] }),
            level.id as AnyNodeId,
          ),
      )
    useScene.temporal.getState().clear()
    useViewer.setState({ unit: 'metric' })
    const page = await mount(<Keys />)
    const { dom } = page
    const drawing = dom.document.body.appendChild(dom.document.createElement('div'))
    drawing.setAttribute('data-floorplan-scene', '')
    drawing.ownerSVGElement = { getBoundingClientRect: () => ({ width: 100, height: 100 }) }
    drawing.getScreenCTM = () => ({ inverse: () => null })
    await act(async () => select(id))
    const key = (type: string, name: string, extra = {}) =>
      act(async () =>
        dom.document.body.dispatchEvent(
          new dom.KeyboardEvent(type, { key: name, code: name, bubbles: true, ...extra }),
        ),
      )
    const hold = async (times: number, name = 'ArrowDown') => {
      for (let i = 0; i < times; i++) await key('keydown', name, { repeat: i > 0 })
    }
    return { ...page, key, hold }
  }
  const at = (id: AnyNodeId) => (nodes()[id] as { start: number[] }).start[1]!
  const shown = (id: AnyNodeId) =>
    (useLiveNodeOverrides.getState().get(id)?.start as number[] | undefined)?.[1]
  /** The widths of the rooms beside it as they are on screen. */
  const widths = () => {
    const { drag } = useRoomHandleDrag.getState()
    return drag && 'dimensions' in drag ? drag.dimensions.map(({ distance }) => distance) : null
  }
  const SOUTH = 'wall_s' as AnyNodeId

  test.each([
    [SOUTH, 'ArrowUp', -1],
    [LINE, 'ArrowDown', 1],
  ] as const)('%s: one step for the whole hold', async (id, name, way) => {
    const { key, hold } = await plan(id)
    const [before, from] = [nodes(), at(id)]
    await hold(40, name)
    expect(nodes()).toBe(before)
    expect(shown(id)).toBeCloseTo(from + way * 0.4)
    await key('keyup', name)
    expect(at(id)).toBeCloseTo(from + way * 0.4)
    expect(shown(id)).toBeUndefined()
    expect(steps()).toBe(1)
    await hold(2, name)
    await key('keyup', name)
    expect(at(id)).toBeCloseTo(from + way * 0.42)
    expect(steps()).toBe(2)
    await act(async () => void runUndo())
    await act(async () => void runUndo())
    expect(at(id)).toBeCloseTo(from)
  })

  const ENDS: Record<string, (page: Awaited<ReturnType<typeof plan>>) => Promise<unknown>> = {
    'another arrow': ({ key }) => key('keydown', 'ArrowLeft'),
    'a press of the pointer': ({ dom }) =>
      act(async () =>
        dom.document.body.dispatchEvent(new dom.Event('pointerdown', { bubbles: true })),
      ),
    'the window left': ({ dom }) => act(async () => dom.dispatchEvent(new dom.Event('blur'))),
  }
  for (const [name, end] of Object.entries(ENDS))
    test(`${name} writes it as it is shown`, async () => {
      const page = await plan(SOUTH)
      await page.hold(5, 'ArrowUp')
      await end(page)
      expect(at(SOUTH)).toBeCloseTo(-0.05)
      expect(steps()).toBe(1)
      await page.key('keyup', 'ArrowUp')
      expect(steps()).toBe(1)
    })

  const OFF: Record<string, (page: Awaited<ReturnType<typeof plan>>) => Promise<unknown>> = {
    Escape: ({ key }) => key('keydown', 'Escape'),
    undo: () => act(async () => void runUndo()),
  }
  for (const [name, off] of Object.entries(OFF))
    test(`${name} calls it off`, async () => {
      const page = await plan(SOUTH)
      const before = nodes()
      await page.hold(5, 'ArrowUp')
      await off(page)
      expect(shown(SOUTH)).toBeUndefined()
      await page.key('keyup', 'ArrowUp')
      expect(nodes()).toBe(before)
      expect(steps()).toBe(0)
    })

  for (const [name, off] of Object.entries(OFF))
    test(`${name} calls it off until the key is let go`, async () => {
      const page = await plan(SOUTH)
      await page.hold(2, 'ArrowUp')
      await off(page)
      await page.key('keyup', 'Escape')
      await page.key('keydown', 'ArrowUp', { repeat: true })
      expect(shown(SOUTH)).toBeUndefined()
      await page.key('keyup', 'ArrowUp')
      expect(steps()).toBe(0)
      await page.hold(2, 'ArrowUp')
      await page.key('keyup', 'ArrowUp')
      expect(at(SOUTH)).toBeCloseTo(-0.02)
      expect(steps()).toBe(1)
    })

  test('a modifier alone writes nothing, and undo with it leaves redo as it was', async () => {
    const { key, hold } = await plan(SOUTH)
    await hold(1)
    await key('keyup', 'ArrowDown')
    await act(async () => void runUndo())
    const before = nodes()
    for (const name of ['Control', 'Meta']) {
      const down = { ctrlKey: name === 'Control', metaKey: name === 'Meta' }
      await hold(2, 'ArrowUp')
      await key('keydown', name, down)
      expect(shown(SOUTH)).toBeCloseTo(-0.02)
      expect(nodes()).toBe(before)
      await key('keydown', 'z', down)
      expect(shown(SOUTH)).toBeUndefined()
      await key('keyup', name)
      await key('keyup', 'ArrowUp')
      expect(nodes()).toBe(before)
      expect(steps()).toBe(0)
    }
    await act(async () => void runRedo())
    expect(at(SOUTH)).toBeCloseTo(0.01)
  })

  // While Command is down a Mac tells of no other key coming up.
  test('Command let go writes it', async () => {
    const { key, hold } = await plan(SOUTH)
    await hold(2, 'ArrowUp')
    await key('keydown', 'Meta', { metaKey: true })
    await key('keyup', 'Meta')
    expect(at(SOUTH)).toBeCloseTo(-0.02)
    expect(steps()).toBe(1)
  })

  test("another person's change waits until it is written", async () => {
    const { key, hold } = await plan(SOUTH)
    await hold(2, 'ArrowUp')
    const theirs = structuredClone(getSceneDocument())
    theirs.nodes[SOUTH]!.name = 'Named by a colleague'
    const arrives = () => applySceneSnapshot(theirs, { origin: 'host' })
    expect(useScene.hasPendingDrafts()).toBe(true)
    expect(arrives).toThrow('active interaction')
    await key('keyup', 'ArrowUp')
    expect(at(SOUTH)).toBeCloseTo(-0.02)
    expect(useScene.hasPendingDrafts()).toBe(false)
    await act(async () => void arrives())
    expect(nodes()[SOUTH]!.name).toBe('Named by a colleague')
  })

  test('turned under the key, a wall goes no further', async () => {
    const FREE = 'wall_free' as AnyNodeId
    const { key, hold } = await plan(SOUTH)
    await act(async () => {
      const free = WallNode.parse({ id: FREE, parentId: level.id, start: [20, 0], end: [24, 0] })
      useScene.getState().createNode(free, level.id as AnyNodeId)
      select(FREE)
    })
    await hold(2, 'ArrowUp')
    expect(shown(FREE)).toBeCloseTo(-0.02)
    await act(async () => useScene.getState().updateNode(FREE, { end: [20, 4] } as never))
    const turned = nodes()
    expect((turned[FREE] as WallNode).end).toEqual([20, 4])
    await key('keyup', 'ArrowUp')
    expect(nodes()).toBe(turned)
  })

  test('the width of the room follows while it is down', async () => {
    const { key, hold } = await plan(SOUTH)
    await hold(1, 'ArrowUp')
    const [first] = widths()!
    await hold(1, 'ArrowUp')
    expect(widths()![0]).toBeCloseTo(first! + 0.01)
    await key('keyup', 'ArrowUp')
    expect(widths()).toBeNull()
  })

  test('it stops before a room goes, and asks', async () => {
    const { key, hold, paint } = await plan(EAST)
    while (!asked()) {
      await hold(1, 'ArrowRight')
      expect(steps()).toBeLessThan(2)
    }
    const [x, taken] = [wall().start[0], steps()]
    expect(shown(EAST)).toBeUndefined()
    await paint()
    await key('keydown', 'ArrowRight', { repeat: true })
    expect(wall().start[0]).toBe(x)
    expect(rooms()).toHaveLength(2)
    await key('keyup', 'ArrowRight')
    await key('keydown', 'ArrowRight')
    await key('keyup', 'ArrowRight')
    expect(rooms()).toHaveLength(1)
    expect(steps()).toBe(taken + 1)
  })
})

describe('a question is one edit on one state of the scene', () => {
  const POINTERS = ['mouse', 'touch', 'pen']
  const at = () => [wall(MID).start, wall(MID).end]
  /** The button pressed by hand. Kept by whoever saw it, it can be gone by now. */
  const press = async (dom: any, button: HTMLButtonElement, pointerType: string) => {
    for (const type of ['pointerdown', 'pointerup'])
      await act(async () =>
        button.dispatchEvent(new dom.PointerEvent(type, { bubbles: true, pointerType }) as never),
      )
    await act(async () => button.click())
  }
  /** The length asked for in the panel, its question drawn, and its button. */
  async function question(value = '3') {
    const page = await inspect(MID)
    await page.type('Length', value)
    await page.paint()
    const button = page.button('Join rooms')!
    const { run } = useFloorplanMode.getState().notice!.answer!
    return { ...page, button, run }
  }

  for (const pointer of POINTERS) {
    test(`its button writes it once, by ${pointer}`, async () => {
      const { dom, button, run } = await question()
      await press(dom, button, pointer)
      expect(rooms()).toHaveLength(1)
      expect(at()[1]).toEqual([3, 2])
      const written = nodes()
      await act(async () => run())
      expect(nodes()).toBe(written)
      expect(steps()).toBe(1)
    })

    test(`a field opened again and given its old value takes it away, by ${pointer}`, async () => {
      const { dom, box, button, run } = await question()
      const before = nodes()
      await act(async () => box.querySelector('button[aria-label="Edit Length"]').click())
      expect(asked()).toBeUndefined()
      const input = box.querySelector('input:focus')
      await enter(dom, input, '4')
      await press(dom, button, pointer)
      await act(async () => run())
      expect(nodes()).toBe(before)
      await enter(dom, input, null, 'Enter')
      expect(nodes()).toBe(before)
      expect(rooms()).toHaveLength(2)
    })
  }

  const CHANGES: Record<string, () => void> = {
    undo: () => runUndo(),
    'someone else': () =>
      useScene.getState().updateNode(EAST, { name: 'Moved by a colleague' } as never),
    'a room renamed': () => useScene.getState().updateNode(rooms()[0]!.id, { name: 'Study' }),
  }
  for (const [name, change] of Object.entries(CHANGES))
    test(`it goes with the scene it was asked in: ${name}`, async () => {
      await house()
      // The rooms and the partition were others a step ago.
      await act(async () => {
        const [office, nursery] = rooms()
        useScene.getState().updateNodes([
          { id: office!.id, data: { name: 'Bedroom' } },
          { id: nursery!.id, data: { name: 'Kitchen' } },
        ])
      })
      select(MID)
      useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
      const page = await mount(<Inspector />)
      const set = () => editByHand([{ id: MID, data: { end: [3, 2] } as never }])
      await act(async () => void set())
      expect(asked()).toBeDefined()
      await page.paint()
      const button = page.button('Join rooms')!
      const { run } = useFloorplanMode.getState().notice!.answer!
      await act(async () => void change())
      expect(asked()).toBeUndefined()
      const left = nodes()
      await press(page.dom, button, 'mouse')
      await act(async () => run())
      expect(nodes()).toBe(left)
      expect(rooms()).toHaveLength(2)
    })

  test('redo takes it away', async () => {
    const page = await inspect(MID)
    await act(async () => useScene.getState().updateNode(EAST, { name: 'East' } as never))
    await act(async () => void runUndo())
    await page.type('Length', '3')
    await page.paint()
    const { run } = useFloorplanMode.getState().notice!.answer!
    await act(async () => void runRedo())
    expect(asked()).toBeUndefined()
    await act(async () => run())
    expect(rooms()).toHaveLength(2)
  })
})

describe('one question is open in the whole editor', () => {
  type Page = Awaited<ReturnType<typeof inspect>>
  const click = async (dom: any, on: any) => {
    for (const type of ['pointerdown', 'pointerup'])
      await act(async () => on.dispatchEvent(new dom.PointerEvent(type, { bubbles: true })))
    await act(async () => on.click())
  }
  const keyOn = (dom: any, on: any, key: string, extra = {}) =>
    act(async () =>
      on.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key, code: key, bubbles: true, ...extra }),
      ),
    )
  const label = ({ box }: Page, name: string) =>
    box.querySelector(`button[aria-label="Edit ${name}"]`).closest('.group')
  const PLAN_LENGTH = { x1: 0, y1: 2, x2: 4, y2: 2 }

  /** Every way a question is put. */
  const RAISED: Record<string, () => Promise<Page>> = {
    'a length typed': async () => {
      const page = await inspect(MID)
      await page.type('Length', '3')
      return page
    },
    'a curve typed': async () => {
      const page = await inspect(EAST)
      await page.type('Curve', '1.5')
      return page
    },
    'a height typed': async () => {
      const page = await inspect(MID, true)
      await page.type('Height', '2.2')
      return page
    },
    'the height let follow the level': async () => {
      const page = await inspect(MID, true)
      await click(page.dom, page.box.querySelector('[data-intent-chip="top"]'))
      await click(page.dom, page.dom.document.querySelector('[data-intent-reset="top"]'))
      // The closed menu hands focus back to its chip a task later, before anyone can click again.
      await act(async () => new Promise((resolve) => page.dom.setTimeout(resolve)))
      return page
    },
    'an arrow key': async () => {
      const page = await inspect(MID)
      const row = label(page, 'Length')
      await act(async () =>
        row.dispatchEvent(new page.dom.MouseEvent('mouseover', { bubbles: true })),
      )
      await keyOn(page.dom, page.dom.document.body, 'ArrowDown', { shiftKey: true })
      return page
    },
    'the wheel': async () => {
      const page = await inspect(MID)
      const at = label(page, 'Length').querySelector('.cursor-ew-resize')
      for (let i = 0; i < 40 && !asked(); i++)
        await act(async () =>
          at.dispatchEvent(new page.dom.WheelEvent('wheel', { deltaY: 100, bubbles: true })),
        )
      return page
    },
    'a slider dragged': async () => {
      const page = await inspect(MID)
      const at = label(page, 'Length').querySelector('.cursor-ew-resize')
      for (const [type, clientX] of [
        ['pointerdown', 100],
        ['pointermove', 0],
        ['pointerup', 0],
      ] as const)
        await act(async () =>
          at.dispatchEvent(
            new page.dom.PointerEvent(type, { bubbles: true, pointerId: 1, clientX }),
          ),
        )
      return page
    },
    'a dimension on the plan': async () => {
      const page = await inspect(MID)
      const { dom } = page
      const { x1, y1, x2, y2 } = PLAN_LENGTH
      const at = `witness-start-x="${x1}" data-floorplan-dimension-witness-start-y="${y1}" data-floorplan-dimension-witness-end-x="${x2}" data-floorplan-dimension-witness-end-y="${y2}" data-floorplan-dimension-value="4" data-floorplan-dimension-text="4 m"`
      const host = dom.document.body.appendChild(dom.document.createElement('div'))
      host.innerHTML = `<div data-node-id="${MID}"><div data-floorplan-annotation-label="" data-floorplan-dimension-${at}><i data-floorplan-dimension-hit=""></i></div></div>`
      await act(async () =>
        host
          .querySelector('i')
          .dispatchEvent(new dom.MouseEvent('click', { bubbles: true, button: 0 })),
      )
      const input = dom.document.querySelector('[data-floorplan-dimension-edit-overlay] input')
      await enter(dom, input, '3', 'Enter')
      return page
    },
    'a wall pushed, in either view': async () => {
      const page = await inspect(MID)
      await act(async () => void commitRoomPush({ wallId: EAST, t0: 0, t1: 1 } as never, [1, 0], 1))
      return page
    },
    'a height for several walls': async () => {
      const page = await inspect(MID, true)
      await act(async () =>
        commitMultiNodeFields([MID], () => ({ top: undefined, height: 2.2 }) as never),
      )
      return page
    },
  }

  const field = ({ box }: Page) => box.querySelector('button[aria-label="Edit Thickness"]')
  /** Everything a person can begin, call off or leave meanwhile. */
  const ENDED: Record<string, (page: Page) => Promise<unknown>> = {
    'another field opened': (page) => act(async () => field(page).click()),
    'Escape in another field': async (page) => {
      await act(async () => field(page).click())
      await keyOn(page.dom, page.box.querySelector('input:focus'), 'Escape')
    },
    'something typed elsewhere': ({ dom }) =>
      act(async () => {
        const text = dom.document.body.appendChild(dom.document.createElement('textarea'))
        text.dispatchEvent(new dom.Event('input', { bubbles: true }))
      }),
    'a field elsewhere entered': ({ dom }) =>
      act(async () =>
        dom.document.body.appendChild(dom.document.createElement('textarea')).focus(),
      ),
    Escape: ({ dom }) => keyOn(dom, dom.document.body, 'Escape'),
    'another key': ({ dom }) => keyOn(dom, dom.document.body, 'v'),
    'a control or a drag begun': ({ dom }) =>
      act(async () =>
        dom.document.body.dispatchEvent(new dom.PointerEvent('pointerdown', { bubbles: true })),
      ),
    'the wheel on another control': (page) =>
      act(async () =>
        label(page, 'Thickness')
          .querySelector('.cursor-ew-resize')
          .dispatchEvent(
            new page.dom.WheelEvent('wheel', { deltaY: 0, bubbles: true, cancelable: true }),
          ),
      ),
    'the wheel on a control that writes nothing in the scene': async ({ dom }) => {
      const box = dom.document.body.appendChild(dom.document.createElement('div'))
      const root = createRoot(box)
      let set = 0
      await act(async () =>
        root.render(<SliderControl label="Zoom" onChange={(value) => (set = value)} value={3} />),
      )
      await act(async () =>
        box
          .querySelector('.cursor-ew-resize')
          .dispatchEvent(
            new dom.WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }),
          ),
      )
      expect(set).toBe(2)
      await act(async () => root.unmount())
    },
    'a tool taken up': () => act(async () => useEditor.setState({ tool: 'slab' })),
    'something picked up': () =>
      act(async () => useEditor.getState().setMovingNode(wall(EAST) as never)),
    'something else selected': () => act(async () => select('wall_n' as AnyNodeId)),
    'something deleted': () => act(async () => deleteByHand(['item_none' as AnyNodeId])),
    'a material made': () =>
      act(async () =>
        useScene
          .getState()
          .addSceneMaterial({ id: 'mat_x', name: 'X', material: { preset: 'white' } } as never),
      ),
    dismissed: ({ box }) =>
      act(async () => box.querySelector('[role="status"] [aria-label="Dismiss"]').click()),
  }

  for (const [how, raise] of Object.entries(RAISED)) {
    test(`${how}: answered once, by its button`, async () => {
      const page = await raise()
      expect(asked()).toMatch(JOINS)
      await page.paint()
      const { run } = useFloorplanMode.getState().notice!.answer!
      const before = steps()
      await click(page.dom, page.button('Join rooms'))
      expect(rooms()).toHaveLength(1)
      expect(steps()).toBe(before + 1)
      const written = nodes()
      await act(async () => run())
      expect(nodes()).toBe(written)
    })
    test.each(Object.keys(ENDED))(`${how}: ended by %s`, async (what) => {
      const page = await raise()
      expect(asked()).toMatch(JOINS)
      await page.paint()
      const button = page.button('Join rooms')!
      const { run } = useFloorplanMode.getState().notice!.answer!
      await ENDED[what]!(page)
      expect(asked()).toBeUndefined()
      const left = nodes()
      await act(async () => button.click())
      await act(async () => run())
      expect(nodes()).toBe(left)
      expect(rooms()).toHaveLength(2)
      await act(async () => useEditor.getState().setMovingNode(null))
      await act(async () => useEditor.setState({ tool: null }))
    })
  }

  test('a height typed after the wall was to follow the level, and called off', async () => {
    const page = await RAISED['the height let follow the level']!()
    expect(asked()).toMatch(JOINS)
    await page.paint()
    const button = page.button('Join rooms')!
    await page.type('Height', '4.90', 'Escape')
    expect(asked()).toBeUndefined()
    const before = nodes()
    await act(async () => button.click())
    expect(nodes()).toBe(before)
    expect(rooms()).toHaveLength(2)
  })

  test('a dimension left with Tab ends it', async () => {
    const { dom, paint, box } = await RAISED['a dimension on the plan']!()
    await paint()
    expect(asked()).toMatch(JOINS)
    await act(async () => box.querySelector('button[aria-label="Edit Thickness"]').focus())
    expect(asked()).toBeUndefined()
    expect(dom.document.querySelector('[data-floorplan-dimension-edit-overlay]')).toBeNull()
  })

  test.each([
    ['another view', () => void cancelGestures('view')],
    [
      'its pointer',
      (at: any, dom: any) =>
        at.dispatchEvent(new dom.PointerEvent('pointercancel', { bubbles: true, pointerId: 1 })),
    ],
  ])('a drag that is called off by %s takes its question along', async (_, callOff) => {
    const page = await inspect(MID)
    const at = label(page, 'Length').querySelector('.cursor-ew-resize')
    for (const [type, clientX] of [
      ['pointerdown', 100],
      ['pointermove', 0],
    ] as const)
      await act(async () =>
        at.dispatchEvent(new page.dom.PointerEvent(type, { bubbles: true, pointerId: 1, clientX })),
      )
    expect(asked()).toMatch(JOINS)
    await act(async () => callOff(at, page.dom))
    expect(asked()).toBeUndefined()
    expect(rooms()).toHaveLength(2)
  })

  test('undo and redo of a material alone end it', async () => {
    for (const [first, then] of [
      [() => {}, runUndo],
      [runUndo, runRedo],
    ] as const) {
      const page = await inspect(MID)
      await act(async () =>
        useScene
          .getState()
          .addSceneMaterial({ id: 'mat_x', name: 'X', material: { preset: 'white' } } as never),
      )
      await act(async () => void first())
      await page.type('Length', '3')
      expect(asked()).toMatch(JOINS)
      await page.paint()
      const { run } = useFloorplanMode.getState().notice!.answer!
      const before = nodes()
      await act(async () => void then())
      expect(nodes()).toBe(before)
      expect(asked()).toBeUndefined()
      await act(async () => run())
      expect(rooms()).toHaveLength(2)
      await close()
    }
  })

  test('its own button is reached with the keyboard', async () => {
    const page = await RAISED['a length typed']!()
    await page.paint()
    const button = page.button('Join rooms')!
    await keyOn(page.dom, page.dom.document.body, 'Tab')
    await act(async () => button.focus())
    await keyOn(page.dom, button, 'Enter')
    expect(asked()).toMatch(JOINS)
    await act(async () => button.click())
    expect(rooms()).toHaveLength(1)
  })
})

test.each(['input', 'textarea', 'select', 'div'])(
  'the arrows of a focused %s are not for the slider under the pointer',
  async (tag) => {
    const { dom, box, paint } = await inspect(MID)
    const slider = box.querySelector('button[aria-label="Edit Length"]').closest('.group')
    const field = dom.document.body.appendChild(dom.document.createElement(tag))
    if (tag === 'div') {
      field.setAttribute('contenteditable', 'true')
      field.tabIndex = 0
    }
    await act(async () => field.focus())
    expect(dom.document.activeElement).toBe(field)
    await act(async () =>
      slider.dispatchEvent(new dom.MouseEvent('mouseover', { bubbles: true }) as never),
    )
    const before = nodes()
    const press = async () => {
      let taken = false
      for (const type of ['keydown', 'keyup'])
        await act(async () => {
          const event = new dom.KeyboardEvent(type, {
            key: 'ArrowLeft',
            code: 'ArrowLeft',
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          })
          field.dispatchEvent(event)
          taken ||= event.defaultPrevented
        })
      return taken
    }
    expect(await press()).toBe(false)
    await paint()
    expect(await press()).toBe(false)
    expect(nodes()).toBe(before)
    expect(asked()).toBeUndefined()
    // With nothing to type in, the arrows are the slider's.
    await act(async () => field.blur())
    expect(await press()).toBe(true)
    expect(asked()).toMatch(JOINS)
  },
)

test('a wall lowered by its arrow says so beside it, and is let go only on what was said', async () => {
  stop = await twoStoreyHouse('3d', true)
  await act(async () => select(MID))
  const parent = new three.Object3D()
  const object = new three.Object3D()
  object.position.set(0, 0, 2)
  parent.add(object)
  sceneRegistry.nodes.set(level.id, parent)
  sceneRegistry.nodes.set(MID, object)
  extend(three as never)
  // Seen from the side: 10 m across 100 px, 3 m up in the middle.
  const camera = new three.OrthographicCamera(-5, 5, 5, -5, 0.1, 500)
  camera.position.set(2, 3, 100)
  camera.lookAt(2, 3, 0)
  camera.updateMatrixWorld()
  const canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) }
  const root = createThreeRoot({} as HTMLCanvasElement)
  await root.configure({
    gl: { render() {}, setSize() {}, setPixelRatio() {}, domElement: canvas } as never,
    camera: Object.assign(camera, { manual: true }),
    frameloop: 'never',
    size: { width: 100, height: 100, top: 0, left: 0 },
  })
  await act(async () =>
    root.render(
      <>
        <primitive object={parent} />
        <NodeArrowHandles />
      </>,
    ),
  )
  close = async () => {
    await act(async () => root.unmount())
    sceneRegistry.nodes.delete(level.id)
    sceneRegistry.nodes.delete(MID)
  }
  const event = (type: string, y: number, buttons = 1) =>
    Object.assign(new Event(type, { cancelable: true }), {
      pointerId: 1,
      button: type === 'pointermove' ? -1 : 0,
      buttons,
      clientX: 50,
      clientY: y,
      altKey: true,
    })
  const send = (type: string, y: number, buttons = 1) =>
    act(async () => void window.dispatchEvent(event(type, y, buttons)))
  const grips: ((e: unknown) => void)[] = []
  parent.traverse((o) => {
    const press = (o as any).__r3f?.handlers?.onPointerDown
    if (press) grips.push(press)
  })
  const height = () =>
    (useLiveNodeOverrides.getState().get(MID) as Partial<WallNode> | undefined)?.height
  // The one of its arrows that goes up and down.
  for (const press of grips) {
    await act(async () =>
      press({ button: 0, stopPropagation() {}, nativeEvent: event('pointerdown', 22) }),
    )
    await send('pointermove', 55)
    if (height() !== undefined) break
    await act(async () => void emitter.emit('tool:cancel'))
  }
  expect(height()).toBeCloseTo(2.2, 1)
  const said = () => usePlacementPreview.getState().reason
  expect(said()).toMatch(JOINS)
  expect(steps()).toBe(0)
  const office = rooms().find(({ name }) => name === 'Office')!
  await act(async () => useScene.getState().updateNode(office.id, { name: 'Study' }))
  const renamed = steps()
  await send('pointerup', 55, 0)
  // Nothing is written, and nothing stays in hand for the next click to put down.
  expect(asked()).toBe('Someone else changed this meanwhile. Take it again.')
  expect(said()).toBeNull()
  expect(height()).toBeUndefined()
  await send('pointerdown', 55)
  await send('pointerup', 55, 0)
  expect(rooms()).toHaveLength(2)
  expect(steps()).toBe(renamed)
})
