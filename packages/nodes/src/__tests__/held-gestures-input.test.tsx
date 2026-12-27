import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type BuildingNode,
  emitter,
  FloorOpeningNode,
  type GridEvent,
  GuideNode,
  openingShape,
  type SiteNode,
  SlabNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  SelectionManager,
  useEditor,
  useMeasurementDraft,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { FloorplanPanel } from '../../../editor/src/components/editor/floorplan-panel'
import { SiteBoundaryEditor } from '../../../editor/src/components/tools/site/site-boundary-editor'
import FloorplanSitePlanLayer from '../../../editor/src/lib/floorplan/site-plan/site-plan-layer'
import { liveGestureKinds } from '../../../editor/src/lib/gesture-lifecycle'
import { sceneLayout } from '../../../editor/src/store/view-layout'
import { installEditorScene, level, seed, site } from './editor-scene'

installEditorScene()

type At = [number, number]
const square = (): At[] => [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]
const undo = () => useScene.temporal.getState().undo()
const steps = () => useScene.temporal.getState().pastStates.length

describe('on the plan', () => {
  const NAMES = [
    'window',
    'document',
    'ResizeObserver',
    'MutationObserver',
    'SVGSVGElement',
    'SVGGElement',
    'SVGElement',
    'HTMLElement',
    'Element',
    'Node',
    'localStorage',
    'getComputedStyle',
  ] as const
  let saved: (readonly [string, PropertyDescriptor | undefined])[]
  let dom: Window
  let root: ReturnType<typeof createRoot>
  const guide = GuideNode.parse({ parentId: level.id, url: 'https://example.com/plan.png' })
  const guideNow = () => useScene.getState().nodes[guide.id] as GuideNode
  const shown = () => dom.document.querySelector('image')!.parentElement!.getAttribute('transform')

  beforeEach(async () => {
    dom = new Window({ url: 'http://localhost' })
    saved = [...NAMES, 'Image', 'DOMPoint'].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ])
    for (const name of NAMES)
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: name === 'window' ? dom : (dom as never as Record<string, unknown>)[name],
      })
    Object.defineProperty(globalThis, 'Image', {
      configurable: true,
      value: class {
        width = 200
        height = 100
        onload?: () => void
        set src(_: string) {
          queueMicrotask(() => this.onload?.())
        }
      },
    })
    // One plan metre is ten pixels; happy-dom measures nothing.
    const matrix = { a: 10, b: 0, c: 0, d: 10, e: 0, f: 0, inverse: () => ({ scale: 0.1 }) }
    Object.assign(dom.SVGGraphicsElement.prototype, { getScreenCTM: () => matrix })
    Object.assign(dom.SVGSVGElement.prototype, {
      getScreenCTM: () => matrix,
      createSVGPoint: () => ({
        x: 0,
        y: 0,
        matrixTransform({ scale }: { scale: number }) {
          return { x: this.x * scale, y: this.y * scale }
        },
      }),
    })
    Object.defineProperty(globalThis, 'DOMPoint', {
      configurable: true,
      value: class Point {
        constructor(
          readonly x: number,
          readonly y: number,
        ) {}
        matrixTransform({ a, scale = a! }: { a?: number; scale?: number }) {
          return new Point(this.x * scale, this.y * scale)
        }
      },
    })
    seed([guide])
    useScene.temporal.getState().resume()
    useEditor.setState({
      mode: 'select',
      tool: null,
      phase: 'building',
      floorplanSelectionTool: 'click',
      viewLayouts: { edit: sceneLayout('2d') },
      selectedReferenceId: guide.id,
      guideUi: {},
    })
    root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as never)
    await act(async () => root.render(<FloorplanPanel />))
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    useEditor.setState({ selectedReferenceId: null, phase: 'building' })
    for (const [name, value] of saved)
      if (value) Object.defineProperty(globalThis, name, value)
      else Reflect.deleteProperty(globalThis, name)
  })

  const send = (type: string, [x, z]: At, init: object = {}, on: unknown = dom.document.body) =>
    act(
      async () =>
        void (on as Window['document']['body']).dispatchEvent(
          new dom.PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 7,
            pointerType: 'mouse',
            clientX: x * 10,
            clientY: z * 10,
            buttons: type === 'pointerup' ? 0 : 1,
            ...init,
          }),
        ),
    )
  const body = () => dom.document.querySelector('image')!.parentElement!.querySelector('rect')!
  const corner = () => {
    const handles = [...dom.document.querySelectorAll('circle')].filter((c) =>
      c.getAttribute('style')!.includes('data:image'),
    )
    expect(handles).toHaveLength(4)
    return handles[2]!
  }

  const RIGHT = { button: 2, buttons: 3 }
  const plan = () => dom.document.querySelector('[data-pascal-floorplan-2d]')!

  test('a point of a measure is dragged by one button, and Escape puts it back', async () => {
    await act(async () =>
      useEditor.setState({
        mode: 'build',
        tool: 'measurement',
        toolDefaults: { measurement: { kind: 'area' } },
      } as never),
    )
    await act(async () =>
      useMeasurementDraft.setState({
        owner: '2d',
        kind: 'area',
        stage: 'collecting',
        levelId: useViewer.getState().selection.levelId,
        points: [
          [0, 0, 0],
          [4, 0, 0],
          [4, 0, 4],
        ],
      } as never),
    )
    const point = () => useMeasurementDraft.getState().points[2]!
    const drag = async () => {
      await send('pointerdown', [4, 4], {}, plan())
      await send('pointermove', [6, 6], {}, plan())
      expect(point()[0]).toBeCloseTo(6, 1)
    }
    await drag()
    await send('pointermove', [6, 6], RIGHT, plan())
    await send('pointerup', [6, 6], { button: 2, buttons: 1 }, plan())
    expect(useMeasurementDraft.getState().vertexDrag).toBeTruthy()
    await act(async () =>
      dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })),
    )
    expect(useMeasurementDraft.getState().vertexDrag).toBeFalsy()
    expect(point()).toEqual([4, 0, 4])
    await send('pointerup', [6, 6], {}, plan())
    expect(point()).toEqual([4, 0, 4])
    await drag()
    await send('pointerup', [6, 6], {}, plan())
    expect(point()[0]).toBeCloseTo(6, 1)
    expect(useMeasurementDraft.getState().points).toHaveLength(3)
    act(() => useMeasurementDraft.getState().reset())
  })

  test('the building on the site plan is written once, where it is let go, or not at all', async () => {
    const building = () =>
      Object.values(useScene.getState().nodes).find((n) => n.type === 'building') as BuildingNode
    act(() =>
      useScene.setState(({ nodes }) => ({
        nodes: {
          ...nodes,
          slab_a: SlabNode.parse({ id: 'slab_a', parentId: level.id, polygon: square() }),
        },
      })),
    )
    const host = dom.document.body.appendChild(
      dom.document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
    )
    const layer = createRoot(host as never)
    await act(async () => layer.render(<FloorplanSitePlanLayer />))
    const body = host.querySelector('[data-site-plan-building]')!
    const [x, , z] = building().position
    const before = steps()
    await send('pointerdown', [1, 1], {}, body)
    await send('pointermove', [3, 2], {}, body)
    expect(building().position).toEqual([x, 0, z])
    await send('pointercancel', [3, 2], {}, body)
    await send('pointerup', [3, 2], {}, body)
    expect(building().position).toEqual([x, 0, z])
    await send('pointerdown', [1, 1], {}, body)
    await send('pointermove', [3, 2], {}, body)
    await send('pointerup', [3, 2], {}, body)
    expect(building().position).toEqual([x + 2, 0, z + 1])
    expect(steps()).toBe(before + 1)
    await act(async () => layer.unmount())
  })

  test('an image guide dragged to a place is written there once, and lets go of the pointer', async () => {
    await send('pointerdown', [0, 0], {}, body())
    await send('pointermove', [3, 4])
    await send('pointerup', [3, 4])
    expect(guideNow().position).toEqual([3, 0, 4])
    expect(steps()).toBe(1)
    const at = shown()
    await send('pointermove', [5, 6], { buttons: 0 })
    expect(shown()).toBe(at)
    expect(dom.document.body.style.cursor).toBe('')
    expect(liveGestureKinds()).toEqual([])
    await act(async () => undo())
    expect(guideNow().position).toEqual([0, 0, 0])
  })

  test('an image guide is resized and turned from its corner', async () => {
    await send('pointerdown', [5, 2.5], {}, corner())
    await send('pointermove', [10, 5])
    await send('pointerup', [10, 5])
    expect(guideNow().scale).toBeGreaterThan(1)
    expect(guideNow().rotation).toEqual([0, 0, 0])
    const { scale } = guideNow()
    await send('pointerdown', [10, 5], { ctrlKey: true }, corner())
    await send('pointermove', [-5, 10])
    await send('pointerup', [-5, 10])
    expect(Math.abs(guideNow().rotation[1])).toBeGreaterThan(0.5)
    expect(guideNow().scale).toBe(scale)
    expect(steps()).toBe(2)
  })

  test.each([
    ['Escape', () => new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })],
    ['undo', () => new dom.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true })],
    ['a lost window', () => new dom.Event('blur')],
    ['a lost pointer', () => new dom.PointerEvent('pointercancel', { pointerId: 7 })],
  ] as const)('%s puts an image guide back', async (_name, event) => {
    const at = shown()
    await send('pointerdown', [0, 0], {}, body())
    await send('pointermove', [3, 4])
    expect(shown()).not.toBe(at)
    await act(async () => void dom.dispatchEvent(event() as never))
    await send('pointermove', [5, 6])
    await send('pointerup', [5, 6])
    expect(shown()).toBe(at)
    expect(guideNow().position).toEqual([0, 0, 0])
    expect(dom.document.body.style.cursor).toBe('')
  })

  test('an image guide whose release was never heard is put back, not dropped by a later click', async () => {
    const at = shown()
    await send('pointerdown', [0, 0], {}, body())
    await send('pointermove', [3, 4])
    await send('pointermove', [5, 6], { buttons: 0 })
    expect(shown()).toBe(at)
    await send('pointerdown', [7, 7])
    await send('pointerup', [7, 7])
    expect(guideNow().position).toEqual([0, 0, 0])
  })

  test('a second pointer neither moves an image guide nor takes it over', async () => {
    await send('pointerdown', [0, 0], {}, body())
    await send('pointermove', [3, 4])
    await send('pointerdown', [0, 0], { pointerId: 8 }, body())
    await send('pointermove', [9, 9], { pointerId: 8 })
    await send('pointerup', [9, 9], { pointerId: 8 })
    expect(guideNow().position).toEqual([0, 0, 0])
    await send('pointerup', [3, 4])
    expect(guideNow().position).toEqual([3, 0, 4])
    expect(liveGestureKinds()).toEqual([])
  })

  test('a second pointer neither moves a site corner nor takes another', async () => {
    const outline = () => (useScene.getState().nodes[site.id] as SiteNode).polygon!.points
    const before = outline()
    await act(async () => useEditor.setState({ phase: 'site', selectedReferenceId: null }))
    const handles = () =>
      [...dom.document.querySelectorAll('circle')].filter(
        (c) => c.getAttribute('stroke') === 'transparent',
      )
    expect(handles().length).toBeGreaterThan(1)
    await send('pointerdown', before[0] as At, {}, handles()[0])
    await send('pointermove', [-20, -20])
    await send('pointerdown', before[1] as At, { pointerId: 8 }, handles()[1])
    await send('pointermove', [30, 30], { pointerId: 8 })
    expect(liveGestureKinds()).toEqual(['outline-drag'])
    await send('pointerup', [30, 30], { pointerId: 8 })
    await send('pointerup', [-20, -20])
    expect(outline()).toEqual([[-20, -20], ...before.slice(1)])
    expect(liveGestureKinds()).toEqual([])
  })

  test('the property line does not cross itself: red with why, and saved nowhere', async () => {
    const outline = () => (useScene.getState().nodes[site.id] as SiteNode).polygon!.points
    const before = outline()
    const [[x0, z0], , [x1]] = before as [At, At, At]
    await act(async () => useEditor.setState({ phase: 'site', selectedReferenceId: null }))
    useScene.temporal.getState().clear()
    const grip = [...dom.document.querySelectorAll('circle')].find(
      (c) => c.getAttribute('stroke') === 'transparent',
    )
    const red = () => dom.document.querySelector('[data-refused-outline]')
    await send('pointerdown', [x0, z0], {}, grip)
    await send('pointermove', [x1 + 5, 5])
    expect(usePlacementPreview.getState()).toMatchObject({
      valid: false,
      reason: "Edges can't cross",
      reasonAt: [x1 + 5, 0, 5],
    })
    expect(red()).toBeTruthy()
    expect(useLiveNodeOverrides.getState().get(site.id)?.polygon).toBeUndefined()
    await send('pointerup', [x1 + 5, 5])
    expect([outline(), steps()]).toEqual([before, 0])
    expect(red()).toBeNull()
    expect(usePlacementPreview.getState()).toMatchObject({ valid: true, reason: null })
  })

  test('only a drag adds a corner to an opening, in one step, and Escape leaves none', async () => {
    const opening = FloorOpeningNode.parse({ parentId: level.id, polygon: square() })
    const outline = () => (useScene.getState().nodes[opening.id] as FloorOpeningNode).polygon
    await act(async () => {
      seed([opening])
      useScene.temporal.getState().resume()
      useEditor.setState({ mode: 'select', tool: null, viewLayouts: { edit: sceneLayout('2d') } })
      useEditor.getState().setSnappingMode('polygon', 'off')
      useViewer.getState().setSelection({ selectedIds: [opening.id] })
    })
    const middle = () =>
      [...dom.document.querySelectorAll('circle')].find(
        (c) =>
          c.getAttribute('fill') === 'transparent' &&
          c.getAttribute('cx') === '2' &&
          c.getAttribute('cy') === '0',
      )!
    const press = () => send('pointerdown', [2, 0], {}, middle())
    await press()
    await send('pointermove', [2.1, 0.1])
    await send('pointerup', [2.1, 0.1])
    expect([outline(), steps()]).toEqual([square(), 0])

    await press()
    await send('pointermove', [2, -1])
    const shown = () => useLiveNodeOverrides.getState().get(opening.id)?.polygon
    expect(shown()).toHaveLength(5)
    expect(outline()).toEqual(square())
    await act(async () => void emitter.emit('tool:cancel'))
    await send('pointerup', [2, -1])
    expect([shown(), outline(), steps()]).toEqual([undefined, square(), 0])

    await press()
    await send('pointermove', [2, -1])
    await send('pointermove', [3, -2])
    await send('pointerup', [3, -2])
    expect(outline()).toEqual(openingShape([[0, 0], [3, -2], ...square().slice(1)]))
    expect(steps()).toBe(1)
    await act(async () => undo())
    expect(outline()).toEqual(square())
  })
})

describe('the property line in 3D', () => {
  const outline = () => (useScene.getState().nodes[site.id] as SiteNode).polygon.points
  const corner = () => outline()[0]
  const mount = async () => {
    seed([])
    useScene.setState(({ nodes }) => ({
      nodes: { ...nodes, [site.id]: { ...site, polygon: { type: 'polygon', points: square() } } },
    }))
    useScene.temporal.getState().clear()
    Object.assign(window, { requestAnimationFrame: () => 0, cancelAnimationFrame() {} })
    useEditor.setState({ mode: 'select', viewLayouts: { edit: sceneLayout('3d') } })
    useEditor.getState().setSnappingMode('polygon', 'off')
    const view = await create(<SiteBoundaryEditor />)
    const grips = () => view.scene.findAll((o) => !!o.props.onDoubleClick)
    const press = (index: number, pointerId: number) =>
      view.fireEvent(grips()[index]!, 'pointerDown', {
        button: 0,
        pointerId,
        nativeEvent: { pointerId, stopImmediatePropagation() {}, stopPropagation() {} },
      })
    return { view, grips, press }
  }
  /** What a pointer does reaches the window first, then the ground under it. */
  const pointer = (type: string, [x, z]: At, pointerId = 7, buttons = 1, client: object = {}) =>
    act(async () => {
      const native = Object.assign(new Event(type, { cancelable: true }), {
        pointerId,
        pointerType: 'mouse',
        button: type === 'pointermove' ? -1 : 0,
        buttons,
        ...client,
      })
      window.dispatchEvent(native)
      if (type === 'pointermove')
        emitter.emit('grid:move', {
          position: [x, 0, z],
          localPosition: [x, 0, z],
          nativeEvent: native,
        } as never as GridEvent)
    })

  test('a corner whose release was never heard goes back; a later click writes nothing', async () => {
    const { view, press } = await mount()
    await press(0, 7)
    await pointer('pointermove', [1, 1])
    await pointer('pointermove', [7, 5], 7, 0)
    expect(liveGestureKinds()).toEqual([])
    await pointer('pointerdown', [7, 5])
    await pointer('pointerup', [7, 5], 7, 0)
    expect(corner()).toEqual([0, 0])
    expect(useViewer.getState().inputDragging).toBe(false)
    await view.unmount()
  })

  test('a second pointer moves nothing', async () => {
    const { view, press } = await mount()
    await press(0, 7)
    await pointer('pointermove', [1, 1])
    await pointer('pointermove', [4, 3], 8)
    await pointer('pointerup', [1, 1], 7, 0)
    expect(corner()).toEqual([1, 1])
    await view.unmount()
  })

  test('a second pointer starts nothing, and the input state comes back', async () => {
    const { view, grips, press } = await mount()
    const second = grips()[1]!
    await press(0, 7)
    await view.fireEvent(second, 'pointerDown', {
      button: 0,
      pointerId: 8,
      nativeEvent: { pointerId: 8, stopImmediatePropagation() {}, stopPropagation() {} },
    })
    expect(liveGestureKinds()).toEqual(['outline-drag'])
    await pointer('pointermove', [1, 1])
    await pointer('pointerup', [4, 0], 8, 0)
    await pointer('pointerup', [1, 1], 7, 0)
    expect(corner()).toEqual([1, 1])
    await view.unmount()
    expect(useViewer.getState().inputDragging).toBe(false)
    expect(liveGestureKinds()).toEqual([])
  })

  test('across its opposite side it is refused in hand, and saved nowhere', async () => {
    const { view, press } = await mount()
    await press(0, 7)
    await pointer('pointermove', [6, 2])
    expect(usePlacementPreview.getState()).toMatchObject({
      valid: false,
      reason: "Edges can't cross",
      reasonAt: expect.any(Array),
    })
    expect(useLiveNodeOverrides.getState().get(site.id)?.polygon).toBeUndefined()
    await pointer('pointerup', [6, 2], 7, 0)
    expect(outline()).toEqual(square())
    expect(steps()).toBe(0)
    expect(usePlacementPreview.getState()).toMatchObject({ valid: true, reason: null })
    await view.unmount()
  })

  test('only a drag adds a corner in the middle of a side', async () => {
    const { view } = await mount()
    const middle = () =>
      view.scene
        .findAll((o) => {
          const at = o.props.position as number[] | undefined
          return at?.[0] === 2 && at[2] === 0
        })
        .flatMap((o) => o.findAll((inside) => !!inside.props.onPointerDown))
        // The side's own arrow stands there too, drawn before what is added.
        .at(-1)!
    const press = () =>
      view.fireEvent(middle(), 'pointerDown', {
        button: 0,
        pointerId: 7,
        nativeEvent: {
          pointerId: 7,
          clientX: 20,
          clientY: 0,
          stopImmediatePropagation() {},
          stopPropagation() {},
        },
      })
    await press()
    await pointer('pointerup', [2, 0], 7, 0)
    expect(outline()).toEqual(square())
    await press()
    // Three pixels of a hand that shakes.
    await pointer('pointermove', [2.3, 0], 7, 1, { clientX: 23, clientY: 0 })
    await pointer('pointerup', [2.3, 0], 7, 0)
    expect(outline()).toEqual(square())
    await press()
    await pointer('pointermove', [2.3, -1], 7, 1, { clientX: 23, clientY: -10 })
    await pointer('pointerup', [2.3, -1], 7, 0)
    expect(outline()).toEqual([[0, 0], [2, -1], ...square().slice(1)])
    await view.unmount()
  })
})

test('a click in 3D picks the opening it goes through, but not one a stair cut', async () => {
  const opening = FloorOpeningNode.parse({ parentId: level.id, polygon: square() })
  const cut = FloorOpeningNode.parse({
    parentId: level.id,
    polygon: square().map(([x, z]) => [x + 5, z]),
    source: 'stair',
    ownerId: 'stair_1',
  })
  seed([opening, cut])
  useEditor.setState({ mode: 'select', tool: null, phase: 'building' })
  const view = await create(<SelectionManager />)
  const click = (x: number, z: number) =>
    act(
      async () =>
        void emitter.emit('grid:click', {
          position: [x, 0, z],
          localPosition: [x, 0, z],
          localRay: { origin: [x, 10, z], direction: [0, -1, 0] },
          nativeEvent: new Event('click'),
        } as never as GridEvent),
    )
  const selected = () => useViewer.getState().selection.selectedIds as string[]
  await click(2, 2)
  expect(selected()).toEqual([opening.id])
  await click(7, 2)
  expect(selected()).toEqual([])
  await click(2, 2)
  await click(-3, 2)
  expect(selected()).toEqual([])
  await view.unmount()
})
