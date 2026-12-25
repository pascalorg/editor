import { afterEach, describe, expect, jest, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AnyNodeId,
  ColumnNode,
  emitter,
  getSceneDocument,
  initializeWallLayout,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { sceneLayout, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { BoxGeometry, type Camera, Mesh, Plane, Raycaster, Vector2, Vector3 } from 'three'
import {
  duplicateSelectionAndPickUp,
  startGroupPickUp,
} from '../../../editor/src/components/editor/group-actions'
import { armGroupMove3d } from '../../../editor/src/components/editor/group-move-3d'
import { startHandleDrag } from '../../../editor/src/components/editor/handles/use-handle-drag'
import {
  startFloorplanGroupMove,
  startFloorplanGroupRotate,
} from '../../../editor/src/components/editor-2d/floorplan-group-move'
import { holdAffordanceDrag } from '../../../editor/src/components/editor-2d/renderers/floorplan-registry-layer'
import { startDirectMove } from '../../../editor/src/lib/direct-move'
import { startDirectRotate } from '../../../editor/src/lib/direct-rotate'
import { cancelGestures } from '../../../editor/src/lib/gesture-lifecycle'
import { INTERACTION_IDLE_MS } from '../../../editor/src/lib/interaction-idle'
import { runWallPushDrag, wallPushHandles } from '../../../editor/src/lib/room-handle-drag'
import { startWallPull } from '../../../editor/src/lib/wall-pull'
import { type HoldHandle, useHandleDragScope } from '../shared/handle-drag-scope'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'

// Every drag in the editor is held by the one owner of presses (`holdPress`), so every one ends the
// same ways. The table below runs each of them against each ending.

type At = [number, number]
type Mode = '2d' | '3d'
type Press = PointerEvent & { clientX: number; clientY: number }
type Driver = {
  /** Takes it up at `from` with pointer 1 down; null where the view has no such drag. */
  start: Partial<Record<Mode, (press: Press) => unknown>>
  from: At
  to: At
  /** In hand without a button: it is pressed where it is put down. */
  carried?: true
  /** Put down where the views say the pointer is; over a panel it is shown nowhere. */
  led?: true
}

const { PointerEvent: browsers } = globalThis
let view: DrawnView
let canvas: { camera: Camera; element: HTMLCanvasElement } | null = null
afterEach(async () => {
  await act(async () => void cancelGestures('unmount'))
  await view?.close()
  Object.assign(globalThis, { PointerEvent: browsers })
  canvas = null
  pressed = null
  sceneRegistry.nodes.delete('wall_a')
  sceneRegistry.nodes.delete('wall_b')
  useLiveNodeOverrides.getState().clearAll()
})
installEditorScene()

/** The scene as it would be saved: what is only in hand is not in it. */
const nodes = () => getSceneDocument().nodes
const node = (id: string) => nodes()[id as AnyNodeId]!
const select = (...ids: string[]) =>
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: ids as AnyNodeId[] })

/** Where the ground is under the pointer, in either view. */
const ground = (x: number, y: number): At | null => {
  if (!canvas) return [x / 100, y / 100]
  const caster = new Raycaster()
  caster.setFromCamera(new Vector2(x / 500 - 1, 1 - y / 500), canvas.camera)
  const hit = caster.ray.intersectPlane(new Plane(new Vector3(0, 1, 0), 0), new Vector3())
  return hit && [hit.x, hit.z]
}
const push = (press: Press) => {
  const handle = wallPushHandles(node('wall_a') as WallNode, nodes()).find(
    ({ outward }) => outward[1] < 0,
  )!
  return runWallPushDrag({
    press,
    view: canvas ? '3d' : '2d',
    handle,
    levelId: level.id,
    from: ground(press.clientX, press.clientY)![1] * -1,
    along: (x, y) => (ground(x, y)?.[1] ?? 0) * -1,
  })
}
const group = (run: (press: Press) => unknown) => (press: Press) => {
  select('wall_a', 'wall_b')
  return run(press)
}
const column = () => node('column_a') as ColumnNode
const placed = ([x, z]: At) => ({ position: [x, 0, z] as [number, number, number] })
let holdHandle: HoldHandle
/** What a driver presses itself, where that is not the view. */
let pressed: HTMLElement | null = null
const both = (start: (press: Press) => unknown) => ({ '2d': start, '3d': start })

const DRIVERS: Record<string, Driver> = {
  'an arrow beside a wall': { start: both(push), from: [2, 0], to: [2, -1] },
  'a wall pulled out of an end': {
    start: both((press) => startWallPull('wall_a', 'end', press)),
    from: [4, 0],
    to: [6, 0],
    led: true,
  },
  'a group by its body': {
    start: {
      '2d': group((press) => startFloorplanGroupMove('wall_a' as AnyNodeId, press)),
      '3d': group((press) =>
        armGroupMove3d({
          nodeId: 'wall_a' as AnyNodeId,
          clientX: press.clientX,
          clientY: press.clientY,
          nativeEvent: press,
          camera: canvas!.camera,
          raycaster: new Raycaster(),
          domElement: canvas!.element,
        }),
      ),
    },
    from: [2, 0],
    to: [2, 1],
  },
  'a group turned by its corner': {
    start: { '2d': group(startFloorplanGroupRotate) },
    from: [4, 1],
    to: [2, 3],
  },
  'a group picked up': {
    start: both(group(() => startGroupPickUp({ grabbed: true }))),
    from: [2, 0],
    to: [2, 1],
    carried: true,
  },
  'copies picked up': {
    start: both(group(duplicateSelectionAndPickUp)),
    from: [2, 0],
    to: [8, 0],
    carried: true,
  },
  'a node by its body': {
    start: both((press) =>
      startDirectMove(node('wall_a'), press, { followFrom: () => canvas?.element ?? window }),
    ),
    from: [2, 0],
    to: [2, -1],
    led: true,
  },
  'a handle in the plan': {
    start: {
      '2d': async (press) => {
        await act(async () => select('column_a'))
        const arrow = view.plan!.dom.document.querySelector(
          '[data-node-id="column_a"] path[style*="ew-resize"]',
        )!
        pressed = arrow as never
        const { buttons } = press
        await view.plan!.event('pointerdown', [2.4, 4], { buttons }, arrow as never)
      },
    },
    from: [2.4, 4],
    to: [3.4, 4],
  },
  'an outline or a point in the plan': {
    start: {
      '2d': (press) => {
        let to: At | null = null
        const session = {
          affectedIds: ['column_a'],
          apply: ({ planPoint }: { planPoint: At }) => {
            to = planPoint
          },
          canCommit: () => true,
          commit: () => to && useScene.getState().updateNode(column().id, placed(to)),
        }
        const writes = { record: (run: () => void) => run(), revert() {}, changes() {}, size: 0 }
        holdAffordanceDrag({ session, writes, historyPaused: false } as never, press, null, {
          setActiveDragId() {},
          setRotationOverlay() {},
        })
      },
    },
    from: [2, 4],
    to: [3, 4],
  },
  'a handle in 3D': {
    start: {
      '3d': (press) =>
        startHandleDrag(
          {
            kind: 'drag',
            cursor: 'grab',
            dragControls: { onStart() {}, onEnd() {} },
            handleIndex: 0,
            node: column(),
            onStart: () => ({
              move: ({ event }) => placed(ground(event.clientX, event.clientY)!),
              commit: (patch) => useScene.getState().updateNode(column().id, patch),
            }),
            rideObject: new Mesh(),
            setIsDragging() {},
          },
          Object.assign(press, { nativeEvent: press }) as never,
          {
            camera: canvas!.camera,
            raycaster: new Raycaster(),
            gl: { domElement: canvas!.element },
          },
          { current: null },
        ),
    },
    from: [2, 4],
    to: [3, 4],
  },
  'a handle of a run or a fitting': {
    start: {
      '3d': (press) => {
        let to: At | null = null
        holdHandle('column_a', 'move', press, {
          onMove: (event) => {
            to = ground(event.clientX, event.clientY)
          },
          finish: (commit) =>
            commit && to && useScene.getState().updateNode(column().id, placed(to)),
        })
      },
    },
    from: [2, 4],
    to: [3, 4],
  },
  'a node turned by dragging aside': {
    start: both((press) => startDirectRotate(node('column_a'), press, () => true)),
    from: [2, 4],
    to: [3, 4],
  },
}

/** What holds a press, and the drivers above it is held for, or the test that covers it. */
const HOLDERS: Record<string, string[] | { test: string } | { untested: string }> = {
  'editor/src/lib/room-handle-drag.ts': ['an arrow beside a wall'],
  'editor/src/lib/wall-pull.ts': ['a wall pulled out of an end'],
  'editor/src/components/editor/group-session.ts': [
    'a group by its body',
    'a group turned by its corner',
  ],
  'editor/src/components/editor/group-actions.ts': ['a group picked up', 'copies picked up'],
  'editor/src/lib/placement-drag-release.ts': ['a node by its body'],
  'editor/src/lib/direct-rotate.ts': ['a node turned by dragging aside'],
  'editor/src/components/editor-2d/floorplan-handle-layer.tsx': ['a handle in the plan'],
  'editor/src/components/editor-2d/renderers/floorplan-registry-layer.tsx': [
    'an outline or a point in the plan',
  ],
  'editor/src/components/editor/handles/use-handle-drag.ts': ['a handle in 3D'],
  'nodes/src/shared/handle-drag-scope.ts': ['a handle of a run or a fitting'],
  'editor/src/components/editor/floorplan-panel.tsx': {
    test: 'nodes/src/__tests__/held-gestures-input.test.tsx',
  },
  'editor/src/components/tools/shared/polygon-editor.tsx': {
    test: 'nodes/src/__tests__/held-gestures-input.test.tsx',
  },
  'editor/src/lib/room-transform-session.ts': { test: 'editor/src/lib/room-selection.test.ts' },
  'nodes/src/block/selection.tsx': { test: 'nodes/src/__tests__/block-edit-audit2.test.tsx' },
  'nodes/src/block/modal-session.ts': { test: 'nodes/src/__tests__/block-edit-audit.test.tsx' },
  'editor/src/components/editor/room-controls.tsx': {
    test: 'editor/src/lib/room-structure.test.ts',
  },
  'editor/src/lib/measurement-point-drag.ts': {
    test: 'nodes/src/__tests__/held-gestures-input.test.tsx',
  },
  'editor/src/lib/floorplan/site-plan/site-plan-layer.tsx': {
    test: 'nodes/src/__tests__/held-gestures-input.test.tsx',
  },
  'nodes/src/measurement/selection.tsx': {
    untested: 'its point is read off rendered surfaces, of which a test has none',
  },
}

const send = (type: string, fields: object = {}, target?: unknown) =>
  act(async () => {
    const Kind = (window as { Event?: typeof Event }).Event ?? Event
    const event = Object.assign(new Kind(type, { cancelable: true }), fields)
    if (target) Object.defineProperty(event, 'target', { value: target })
    window.dispatchEvent(event)
  })
const target = () =>
  (pressed ??
    canvas?.element ??
    document.querySelector('[data-pascal-floorplan-2d]')) as HTMLElement
const other = (mode: Mode) => sceneLayout(mode === '2d' ? '3d' : '2d')

/** What calls a press off. `keeps`: what is carried stays in hand, and only its click is lost. */
const LOST: Record<string, { run: (mode: Mode, at: At) => Promise<unknown>; keeps?: true }> = {
  Escape: { run: () => view.key('Escape') },
  'tool:cancel': { run: () => act(async () => void emitter.emit('tool:cancel')) },
  undo: { run: () => view.key('z', { metaKey: true }) },
  redo: { run: () => view.key('z', { metaKey: true, shiftKey: true }) },
  'another tool': {
    run: () => act(async () => useEditor.getState().armToolMode({ mode: 'build', tool: 'column' })),
  },
  'another mode': { run: () => act(async () => useEditor.setState({ mode: 'delete' })) },
  'another view': {
    run: (mode) => act(async () => useEditor.getState().setViewLayout(other(mode))),
    keeps: true,
  },
  'the editor closing': { run: () => act(async () => void cancelGestures('unmount')) },
  'the window losing focus': { run: () => send('blur'), keeps: true },
  'lost capture': {
    run: () => send('lostpointercapture', { pointerId: 1 }, target()),
    keeps: true,
  },
  'the pointer taken away': {
    run: (_, at) => view.event('pointercancel', at, { buttons: 0 }),
    keeps: true,
  },
  'a minute with nobody there': {
    run: () => act(async () => void jest.advanceTimersByTime(INTERACTION_IDLE_MS + 5)),
  },
  'a move with no button down': { run: (_, at) => view.move(at, { buttons: 0 }), keeps: true },
}

const RIGHT = { button: 2, buttons: 3 }
/** What may happen beside a drag and is no part of it. */
const MEANWHILE: Record<string, (at: At) => Promise<unknown>> = {
  'another button, as a press of its own': async () => {
    await send('pointerdown', { pointerId: 1, ...RIGHT })
    await send('pointerup', { pointerId: 1, button: 2, buttons: 1 })
  },
  'another button, as a browser tells it': async (at) => {
    await view.move(at, RIGHT)
    await send('contextmenu', { pointerId: 1, button: 2 })
    await view.move(at, { button: 2, buttons: 1 })
    await send('auxclick', { pointerId: 1, button: 2 })
  },
  'the wheel': () => send('wheel', { deltaY: 40 }),
  'a pinch': () => send('gesturestart', { scale: 1.2 }),
  'a long press': () => send('contextmenu', { pointerId: 1, button: 0 }),
}

/** The same thing pressed by another pointer. */
let pressAgain: (pointerId: number) => Promise<void>
async function take(driver: Driver, mode: Mode, travelled = true) {
  const walls = [
    WallNode.parse({ id: 'wall_a', parentId: level.id, start: [0, 0], end: [4, 0] }),
    WallNode.parse({ id: 'wall_b', parentId: level.id, start: [0, 2], end: [4, 2] }),
  ]
  initializeWallLayout(walls)
  storey(
    [...walls, ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [2, 0, 4] })],
    mode,
  )
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.setState({ gridSnapStep: 0.5 })
  function Canvas() {
    const { camera, gl } = useThree()
    canvas = { camera, element: gl.domElement }
    holdHandle = useHandleDragScope()
    return null
  }
  view = await openView(mode, { also: <Canvas /> })
  // A group is carried on the plane through its middle, which its bodies give.
  for (const { id } of walls) sceneRegistry.nodes.set(id, new Mesh(new BoxGeometry(1, 1, 1)))
  Object.assign(globalThis, {
    PointerEvent:
      view.plan?.dom.PointerEvent ??
      class extends Event {
        constructor(type: string, init: PointerEventInit) {
          super(type, { cancelable: true })
          for (const name of ['clientX', 'clientY', 'pointerId', 'button', 'buttons'] as const)
            Object.assign(this, { [name]: init[name] })
        }
      },
    ...(canvas && { requestAnimationFrame: (run: () => void) => setTimeout(run, 0) }),
  })
  if (canvas) Object.assign(canvas.element, { closest: (s: string) => s === 'canvas' && canvas })
  // A browser takes an event made for the canvas on to the window; the fake canvas has no parent.
  canvas?.element.addEventListener('pointerup', (event) => {
    if (!(event instanceof PointerEvent)) return
    const { clientX, clientY, pointerId, button } = event
    const heard = Object.assign(new Event('pointerup', { cancelable: true }), {
      clientX,
      clientY,
      pointerId,
      button,
    })
    Object.defineProperty(heard, 'target', { value: canvas!.element })
    window.dispatchEvent(heard)
  })
  const before = structuredClone(nodes())
  let at: Press | null = null
  const listen = (event: Event) => {
    at = event as Press
  }
  // Read where the view puts this point, then take it up there.
  window.addEventListener('pointermove', listen)
  await view.move(driver.from, { buttons: 0 })
  window.removeEventListener('pointermove', listen)
  const { clientX, clientY } = at!
  pressAgain = async (pointerId) => {
    const press = { pointerId, pointerType: 'mouse', button: 0, buttons: 1, clientX, clientY }
    const event = Object.assign(new Event('pointerdown'), press)
    Object.defineProperty(event, 'target', { value: target() })
    await driver.start[mode]!(event as never)
  }
  await pressAgain(1)
  await act(async () => {})
  if (travelled) await travel(driver)
  expect(nodes()).toEqual(before)
  return before
}
async function travel(driver: Driver) {
  const held = { buttons: driver.carried ? 0 : 1 }
  const middle: At = [(driver.from[0] + driver.to[0]) / 2, (driver.from[1] + driver.to[1]) / 2]
  for (const at of [driver.from, middle, driver.to]) {
    await view.move(at, held)
    // A mover that has just come hears the move that picked it up a frame later.
    await act(async () => void jest.advanceTimersByTime(20))
  }
  if (driver.carried) await view.event('pointerdown', driver.to, { buttons: 1 })
}
/** The release may land where the view was: it is heard all the same. */
async function letGo(at: At) {
  const fields = { pointerId: 1, button: 0, buttons: 0 }
  if (view.plan && !view.plan.root())
    await send('pointerup', { ...fields, clientX: at[0] * 100, clientY: at[1] * 100 })
  else await view.event('pointerup', at, fields)
  // What the views lead is put down once they have heard it.
  await act(async () => void jest.advanceTimersByTime(5))
}
const steps = () => useScene.temporal.getState().pastStates.length

for (const [name, driver] of Object.entries(DRIVERS))
  for (const mode of ['2d', '3d'] as const) {
    if (!driver.start[mode]) continue
    describe(`${mode}: ${name}`, () => {
      test('its own release puts it down, in one step that undo takes back', async () => {
        const before = await take(driver, mode)
        await letGo(driver.to)
        expect(nodes()).not.toEqual(before)
        expect(steps()).toBe(1)
        await act(async () => void cancelGestures('unmount'))
        await act(async () => useScene.temporal.getState().undo())
        expect(nodes()).toEqual(before)
      })

      test('it stays in hand for as long as anybody is there', async () => {
        await take(driver, mode)
        // Written with a pen or spoken, what is typed comes as nothing but input.
        for (const there of ['input', 'pointermove', 'input']) {
          await act(async () => void jest.advanceTimersByTime(INTERACTION_IDLE_MS - 1000))
          if (there === 'input')
            await act(
              async () => void window.dispatchEvent(new (view.plan?.dom.Event ?? Event)('input')),
            )
          else await view.move(driver.to, { buttons: driver.carried ? 0 : 1 })
        }
        expect(useScene.hasPendingDrafts()).toBe(true)
        if (driver.carried) await view.event('pointerdown', driver.to, { buttons: 1 })
        await letGo(driver.to)
        expect(steps()).toBe(1)
        expect(useScene.hasPendingDrafts()).toBe(false)
      })

      test('a second pointer does nothing until the first is let go', async () => {
        const before = await take(driver, mode)
        const far: At = [driver.to[0] + 2, driver.to[1] + 3]
        await view.event('pointerdown', far, { pointerId: 2, buttons: 1 })
        await view.move([far[0] + 1, far[1]], { pointerId: 2, buttons: 1 })
        await view.event('pointerup', far, { pointerId: 2, buttons: 0 })
        expect(nodes()).toEqual(before)
        // The fake canvas hears the other pointer before the window can keep it back.
        await view.move(driver.to, { buttons: 1 })
        await letGo(driver.to)
        expect(steps()).toBe(1)
      })

      // What is carried has no button down: whatever takes it up again replaces it.
      if (!driver.carried)
        test('a second pointer on the same thing, before the first has moved, does nothing', async () => {
          await take(driver, mode)
          await letGo(driver.to)
          const alone = structuredClone(nodes())
          await act(async () => void cancelGestures('unmount'))
          await view.close()
          const before = await take(driver, mode, false)
          await act(async () => pressAgain(2))
          await travel(driver)
          await view.move([driver.to[0] + 1, driver.to[1]], { pointerId: 2, buttons: 1 })
          expect(nodes()).toEqual(before)
          await view.move(driver.to, { buttons: 1 })
          await letGo(driver.to)
          await view.event('pointerup', driver.from, { pointerId: 2, button: 0, buttons: 0 })
          await act(async () => void jest.advanceTimersByTime(5))
          expect(nodes()).toEqual(alone)
          expect(steps()).toBe(1)
          expect(useScene.hasPendingDrafts()).toBe(false)
        })

      const saved = !driver.carried && !driver.led
      const said = saved ? 'saved as it was shown' : 'not put down'
      test(`let go outside the page, it is ${said}`, async () => {
        const before = await take(driver, mode)
        const sized = { clientWidth: { value: 5000 }, clientHeight: { value: 5000 } }
        const page = document as { documentElement?: object }
        const made = !page.documentElement
        page.documentElement ??= {}
        Object.defineProperties(page.documentElement, sized)
        await send('pointerup', { pointerId: 1, button: 0, buttons: 0, clientX: 9, clientY: -9 })
        const after = nodes()
        await letGo(driver.to)
        if (made) delete page.documentElement
        if (saved) expect(after).not.toEqual(before)
        else expect(after).toEqual(before)
        expect(nodes()).toEqual(after)
        expect(steps()).toBe(saved ? 1 : 0)
      })

      if (!driver.carried)
        for (const change of ['another tool', 'another view'])
          test(`${change} before it has travelled, and it never starts`, async () => {
            const before = await take(driver, mode, false)
            await LOST[change]!.run(mode, driver.from)
            await act(async () => useEditor.getState().setViewLayout(sceneLayout(mode)))
            await travel(driver)
            expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
            await letGo(driver.to)
            expect(nodes()).toEqual(before)
            expect(steps()).toBe(0)
          })

      for (const [what, run] of Object.entries(MEANWHILE))
        test(`${what} neither ends nor changes it`, async () => {
          const before = await take(driver, mode)
          const reached: string[] = []
          const listen = ({ type }: Event) => reached.push(type)
          const types = ['wheel', 'gesturestart', 'contextmenu', 'pointerdown', 'pointerup']
          for (const type of types) window.addEventListener(type, listen)
          await run(driver.to)
          for (const type of types) window.removeEventListener(type, listen)
          await act(async () => void jest.advanceTimersByTime(5))
          expect(reached).toEqual([])
          expect(nodes()).toEqual(before)
          expect(steps()).toBe(0)
          await letGo(driver.to)
          expect(steps()).toBe(1)
        })

      test('let go while another button is still down, it is put down', async () => {
        const before = await take(driver, mode)
        const at = driver.to
        let last: Press | null = null
        const listen = (event: Event) => {
          last = event as Press
        }
        window.addEventListener('pointermove', listen)
        await view.move(at, { buttons: 1 })
        window.removeEventListener('pointermove', listen)
        const { clientX, clientY } = last!
        // The window hears it before the view does.
        await send(
          'pointermove',
          { pointerId: 1, clientX, clientY, button: 0, buttons: 2 },
          target(),
        )
        await act(async () => void jest.advanceTimersByTime(5))
        expect(nodes()).not.toEqual(before)
        expect(steps()).toBe(1)
        await view.event('pointerup', at, { button: 2, buttons: 0 })
        expect(steps()).toBe(1)
      })

      test(`let go over a panel, it is ${said}`, async () => {
        const before = await take(driver, mode)
        let quiet = false
        const listen = () => {
          quiet = useViewer.getState().inputDragging
        }
        window.addEventListener('pointerup', listen)
        await send('pointerup', { pointerId: 1, button: 0, buttons: 0 }, { closest: () => null })
        window.removeEventListener('pointerup', listen)
        await act(async () => void jest.advanceTimersByTime(5))
        const after = nodes()
        if (saved) {
          expect(after).not.toEqual(before)
          // The canvas would click what lies behind the panel.
          expect(quiet).toBe(true)
        } else expect(after).toEqual(before)
        expect(useViewer.getState().inputDragging).toBe(false)
        expect(steps()).toBe(saved ? 1 : 0)
        await letGo(driver.to)
        expect(nodes()).toEqual(after)
        expect(steps()).toBe(saved ? 1 : 0)
      })

      test('the scene is not replaced while it is held, and may be once it has ended', async () => {
        await take(driver, mode)
        expect(useScene.hasPendingDrafts()).toBe(true)
        await letGo(driver.to)
        expect(useScene.hasPendingDrafts()).toBe(false)
        await act(async () => void cancelGestures('unmount'))
        await view.close()
        await take(driver, mode)
        await act(async () => void cancelGestures('unmount'))
        expect(useScene.hasPendingDrafts()).toBe(false)
      })

      if (driver.carried)
        test('a click on a panel that lies over the view leaves it in hand', async () => {
          const before = await take(driver, mode, false)
          for (const at of [driver.from, driver.to]) await view.move(at, { buttons: 0 })
          const panel = { closest: () => null, contains: () => true }
          const on = {
            pointerId: 1,
            button: 0,
            clientX: driver.to[0] * 100,
            clientY: driver.to[1] * 100,
          }
          await send(
            'pointermove',
            { ...on, button: -1, buttons: 0, clientX: on.clientX + 40 },
            panel,
          )
          await send('pointerdown', { ...on, buttons: 1 }, panel)
          await send('pointerup', { ...on, buttons: 0 }, panel)
          expect(nodes()).toEqual(before)
          expect(useScene.hasPendingDrafts()).toBe(true)
          await view.move(driver.to, { buttons: 0 })
          await view.event('pointerdown', driver.to, { buttons: 1 })
          await letGo(driver.to)
          expect(steps()).toBe(1)
        })

      if (driver.carried)
        test('tool:cancel takes it out of hand with no button down', async () => {
          const before = await take(driver, mode, false)
          expect(useScene.hasPendingDrafts()).toBe(true)
          await LOST['tool:cancel']!.run(mode, driver.from)
          expect(useScene.hasPendingDrafts()).toBe(false)
          expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
          await view.event('pointerdown', driver.to, { buttons: 1 })
          await letGo(driver.to)
          expect(nodes()).toEqual(before)
          expect(steps()).toBe(0)
        })

      for (const [ending, { run, keeps }] of Object.entries(LOST))
        test(`${ending} calls it off, and its release then does nothing`, async () => {
          const before = await take(driver, mode)
          await run(mode, driver.to)
          if (ending === 'tool:cancel') {
            expect(useScene.hasPendingDrafts()).toBe(false)
            expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
            expect(nodes()).toEqual(before)
          }
          await letGo(driver.to)
          expect(nodes()).toEqual(before)
          expect(steps()).toBe(0)
          if (!(driver.carried && keeps)) {
            expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
            return
          }
          // Still in hand: the next whole click puts it down.
          await act(async () => useEditor.getState().setViewLayout(sceneLayout(mode)))
          await view.click(driver.to)
          expect(steps()).toBe(1)
        })
    })
  }

const PACKAGES = join(import.meta.dir, '../../..')
const sources = ['editor', 'nodes', 'viewer'].flatMap((name) =>
  readdirSync(join(PACKAGES, name, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.|test-support|__tests__/.test(path))
    .map((path) => ({
      file: `${name}/src/${path}`,
      text: readFileSync(join(PACKAGES, name, 'src', path), 'utf8'),
    })),
)

test('everything that holds a press is covered', () => {
  const holders = sources
    .filter(({ file, text }) => /\bholdPress\(\{/.test(text) && !file.endsWith('/held-press.ts'))
    .map(({ file }) => file)
  expect(holders.sort()).toEqual(Object.keys(HOLDERS).sort())
  for (const covered of Object.values(HOLDERS))
    if (Array.isArray(covered)) for (const name of covered) expect(DRIVERS[name]).toBeDefined()
    else if ('test' in covered)
      expect(readFileSync(join(PACKAGES, covered.test), 'utf8')).toContain('pointer')
  expect(new Set(Object.values(HOLDERS).filter(Array.isArray).flat())).toEqual(
    new Set(Object.keys(DRIVERS)),
  )
})

/**
 * What else hears where the pointer goes or is let go, on whatever it listens to, and what else
 * captures it. None of it is a drag of something in the scene: that is held by `holdPress`.
 */
const HEARD_ELSEWHERE: Record<string, [listeners: number, captures: number, why: string]> = {
  'editor/src/lib/held-press.ts': [3, 1, 'the owner'],
  'editor/src/lib/gesture-lifecycle.ts': [0, 1, 'lets a capture go with its gesture'],
  'editor/src/lib/interaction-idle.ts': [1, 0, 'whether anyone is there'],
  // Clicks: nothing is held between them, and a drag asks `putsDown`.
  'editor/src/lib/swallow-click.ts': [1, 0, 'the click after a release'],
  'editor/src/components/tools/families/drawing-family-tool.tsx': [1, 0, 'a corner a click'],
  'editor/src/components/tools/families/drawing-family-move-tool.tsx': [2, 0, 'click by click'],
  'editor/src/components/tools/families/placement-family-tool.tsx': [4, 0, 'click by click'],
  'editor/src/components/editor-2d/floorplan-registry-move-overlay.tsx': [5, 0, 'click by click'],
  'editor/src/components/editor-2d/renderers/floorplan-registry-layer.tsx': [2, 0, 'a click'],
  'editor/src/components/editor-2d/floorplan-measurement-tool-layer.tsx': [1, 0, 'a point a click'],
  'editor/src/components/editor-2d/floorplan-quick-measure-layer.tsx': [1, 0, 'what it is over'],
  'nodes/src/wall/split-pointer.ts': [3, 0, 'a cut a click'],
  'nodes/src/block/selection.tsx': [1, 0, 'where a cut would go'],
  'nodes/src/lean-to-extension/floorplan-tool.tsx': [1, 0, 'a corner a click'],
  'nodes/src/measurement/smart-tool.tsx': [1, 0, 'what it is over'],
  'nodes/src/measurement/tool.tsx': [1, 0, 'a point a click'],
  'nodes/src/shared/site-floorplan-draft.tsx': [1, 0, 'a corner a click'],
  'nodes/src/construction-dimension/floorplan-tool.tsx': [1, 0, 'a point a click'],
  // Marquees and brushes: they mark and paint, and carry nothing.
  'editor/src/components/tools/select/box-select-tool.tsx': [3, 1, 'a marquee'],
  'editor/src/components/tools/select/box-select-state.ts': [2, 0, 'a marquee'],
  'editor/src/components/tools/select/plane-box-select-tool.tsx': [2, 0, 'a marquee'],
  'editor/src/components/tools/paint-region/wall-paint-region-tool.tsx': [3, 0, 'a painted region'],
  'editor/src/components/editor/floor-region-controls.tsx': [3, 0, 'a painted region'],
  'editor/src/components/tools/site/terrain-brush-cursor.tsx': [1, 0, 'a brush'],
  'editor/src/lib/brush-gesture.ts': [3, 0, 'a brush'],
  'editor/src/components/editor/slab-hole-highlights.tsx': [2, 0, 'a hole pressed'],
  // A controller's ray, which is held by `spatial`.
  'editor/src/components/editor/group-rotate-handle.tsx': [0, 1, 'a controller'],
  'editor/src/components/editor/handles/handle-arrow.tsx': [0, 1, 'a controller'],
  // The panels, and the camera.
  'editor/src/components/editor/custom-camera-controls.tsx': [2, 0, 'the camera'],
  'editor/src/components/editor/floorplan-panel.tsx': [6, 5, 'the panel moved, and a marquee'],
  'editor/src/components/editor/index.tsx': [6, 0, 'panels resized'],
  'editor/src/components/editor/editor-layout-v2.tsx': [2, 0, 'panels resized'],
  'editor/src/components/editor/bottom-sheet.tsx': [0, 1, 'a panel'],
  'editor/src/components/editor/snapshot-capture-overlay.tsx': [0, 2, 'the frame of a picture'],
  'editor/src/components/ui/primitives/sidebar.tsx': [2, 0, 'panels resized'],
  'editor/src/components/ui/panels/panel-wrapper.tsx': [0, 1, 'a panel'],
  'editor/src/components/ui/sidebar/panels/site-panel/tree-node-drag.tsx': [2, 0, 'a row'],
  'editor/src/components/point-ask/bubble.tsx': [2, 0, 'a bubble over the views'],
  'viewer/src/ui/components/sky-control.tsx': [0, 1, 'a panel'],
  'viewer/src/ui/floorplan/floorplan-preview.tsx': [0, 1, 'the plan panned'],
  'viewer/src/ui/lib/walkthrough-touch.ts': [0, 1, 'the camera'],
  'viewer/src/components/viewer/perf-panel.tsx': [0, 1, 'a panel'],
  'viewer/src/components/viewer/drone-controller.tsx': [1, 0, 'the camera'],
  'viewer/src/components/viewer/glb-walkthrough-controller.tsx': [1, 0, 'the camera'],
  'viewer/src/components/viewer/live-walkthrough-controller.tsx': [1, 0, 'the camera'],
  'viewer/src/lib/pointer-events.ts': [0, 1, 'hands a capture on to the canvas'],
  // Only where the pointer is, or that it is in use.
  'editor/src/components/editor/room-controls.tsx': [1, 0, 'where a cut would go'],
  'editor/src/components/point-ask/pins.tsx': [1, 1, 'where the pointer is'],
  'editor/src/hooks/use-ceiling-events.ts': [1, 0, 'where the pointer is'],
  'editor/src/hooks/use-grid-events.ts': [3, 0, 'where the pointer is'],
  'editor/src/lib/point-ask/pointer-tracker.ts': [1, 0, 'where the pointer is'],
  'editor/src/lib/point-ask/session.ts': [2, 0, 'where the pointer is'],
  'editor/src/lib/selection-cycle.ts': [1, 0, 'where the pointer is'],
  'viewer/src/ui/components/rooms/room-labels.tsx': [2, 0, 'where the pointer is'],
  'viewer/src/lib/pointer-gesture.ts': [3, 0, 'whether a click was one'],
  // Browsers let sound start from a press: the walkthrough unlocks its audio on one.
  'editor/src/components/editor/first-person-controls.tsx': [1, 0, 'that it is in use'],
  'viewer/src/components/viewer/use-daylight-rooms.ts': [2, 0, 'that it is in use'],
  'viewer/src/systems/wall/wall-build-lifecycle.ts': [1, 0, 'that it is in use'],
  'viewer/src/engine/frame-scheduler.ts': [2, 0, 'that it is in use'],
}

const FOLLOWS = '(?:pointer|mouse|touch)(?:move|up|cancel|end)'
const NAMED = new RegExp(`['"\`]${FOLLOWS}['"\`]`)

test('nothing else follows the pointer for a drag', () => {
  const heard = sources.flatMap(({ file, text }) => {
    const calls = [...text.matchAll(/\.addEventListener\??\.?(?:<[^>]*>)?\(\s*(['"`]?)([\w.]+)/g)]
    // A name held in a variable is one of those the file spells out.
    const listeners = calls.filter(([, quoted, name]) =>
      quoted ? new RegExp(`^${FOLLOWS}$`).test(name!) : NAMED.test(text),
    ).length
    const captures = text.match(/\.setPointerCapture\??\.?\(/g)?.length ?? 0
    return listeners || captures ? [[file, [listeners, captures]] as const] : []
  })
  expect(Object.fromEntries(heard)).toEqual(
    Object.fromEntries(
      Object.entries(HEARD_ELSEWHERE).map(([file, [count, held]]) => [file, [count, held]]),
    ),
  )
})
