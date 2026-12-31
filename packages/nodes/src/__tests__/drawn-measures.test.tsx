import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  ItemNode,
  LevelNode,
  type MeasurementFeatureAnchor,
  type MeasurementNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import {
  getSavedSceneDocument,
  type SnappingMode,
  sceneLayout,
  ToolManager,
  useAlignmentGuides,
  useEditor,
  useQuickMeasurementHud,
  useWallSnapIndicator,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { isValidElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'

import { ExtrusionHeight } from '../measurement/height'
import Selection from '../measurement/selection'
import { type DrawnView, openView, peerEdit, storey } from './drawn-views'
import {
  building,
  FloorplanRegisteredToolLayer,
  installEditorScene,
  level,
  showsHtml,
} from './editor-scene'
import { boxAsset, paintFrame, stubHtml } from './harness'
import { recordMeasurementFrame } from './measurement-frame'

let canvas: HTMLCanvasElement
function Capture() {
  canvas = useThree((s) => s.gl.domElement)
  return null
}

type At = [number, number]
type Point = [number, number, number]
type Pane = '3d' | '2d'
type Layout = Pane | 'split'
let view: DrawnView
const originalSelect = Object.getOwnPropertyDescriptor(globalThis, 'HTMLSelectElement')
const originalPoint = Object.getOwnPropertyDescriptor(globalThis, 'DOMPoint')
const errors: unknown[] = []
afterEach(async () => {
  await view?.close()
  if (originalSelect) Object.defineProperty(globalThis, 'HTMLSelectElement', originalSelect)
  else Reflect.deleteProperty(globalThis, 'HTMLSelectElement')
  if (originalPoint) Object.defineProperty(globalThis, 'DOMPoint', originalPoint)
  else Reflect.deleteProperty(globalThis, 'DOMPoint')
  expect(errors.splice(0)).toEqual([])
})
installEditorScene()
const measurementFrame = recordMeasurementFrame()
const draft = measurementFrame.read
const tool = 'measurement'
const wall = WallNode.parse({
  parentId: level.id,
  start: [0, 0],
  end: [4, 0],
  thickness: 0.2,
  height: 3,
})
const slab = SlabNode.parse({
  parentId: level.id,
  elevation: 0,
  polygon: [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ],
})
const base = [
  [0, 0, 0],
  [4, 0, 0],
  [4, 0, 3],
  [0, 0, 3],
]
const clean = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'number' ? +v.toFixed(6) : v)))
const saved = () =>
  Object.values(getSavedSceneDocument().nodes).filter((n): n is MeasurementNode => n.type === tool)
function placed(measurement: unknown, parentId = level.id) {
  expect(saved()).toHaveLength(1)
  const node = saved()[0]!
  expect(clean(node)).toEqual({
    object: 'node',
    id: node.id,
    type: tool,
    name: 'Measurement 1',
    parentId,
    visible: true,
    metadata: {},
    measurement,
  })
  expect(draft().points).toEqual([])
  expect(draft().owner).toBeNull()
  return node
}
function box(size: Point, position: Point, node?: AnyNode) {
  const mesh = new Mesh(new BoxGeometry(...size), new MeshBasicMaterial())
  mesh.position.set(...position)
  if (node) sceneRegistry.nodes.set(node.id, mesh)
  else mesh.userData.measurementSurface = true
  view.canvas!.scene().add(mesh)
  mesh.updateMatrixWorld()
  return mesh
}
async function open(
  layout: Layout,
  kind = 'distance',
  entries: AnyNode[] = [],
  snap: SnappingMode = 'lines',
) {
  storey(entries, layout)
  if (layout === '3d') {
    // The canvas harness supplies a window but its document has no event target.
    Object.assign(window, { cancelAnimationFrame: globalThis.cancelAnimationFrame })
    const doc = new EventTarget()
    Object.assign(document, {
      addEventListener: doc.addEventListener.bind(doc),
      removeEventListener: doc.removeEventListener.bind(doc),
      dispatchEvent: doc.dispatchEvent.bind(doc),
      elementFromPoint: () => null,
    })
  }
  useEditor.setState({
    toolDefaults: { measurement: { kind } },
    isFloorplanHovered: layout === '2d',
    magneticSnap: true,
    gridSnapStep: 0.5,
  })
  useEditor.getState().setSnappingMode('wall', snap)
  useEditor.getState().setSnappingMode('polygon', snap)
  useEditor.getState().armToolMode({ mode: 'build', tool })
  useViewer.setState({ showMeasurements: true })
  view = await openView(layout, {
    also: (
      <>
        <Capture />
        <ToolManager />
        <Selection />
      </>
    ),
  })
  if (view.plan) {
    Object.assign(globalThis, {
      DOMPoint: view.plan.dom.DOMPoint,
      HTMLSelectElement: view.plan.dom.HTMLSelectElement,
    })
    view.plan.dom.addEventListener('error', (e) => errors.push('error' in e ? e.error : e))
  }
  if (view.canvas) sceneRegistry.nodes.get(level.id)!.add(box([20, 1, 20], [0, -0.5, 0]))
}
/** The viewer rebuilds what an edit marked, then draws. */
const frame = (built = true) =>
  act(async () => {
    const { dirtyNodes, clearDirty } = useScene.getState()
    if (built) for (const id of [...dirtyNodes]) clearDirty(id)
    paintFrame()
  })
function pane(side: Pane) {
  const send = side === '2d' ? view.plan!.event : view.canvas!.event
  const event = async (type: string, at: At, extra = {}) => {
    await send(type, at, { detail: 1, buttons: type === 'pointerdown' ? 1 : 0, ...extra })
    await frame()
  }
  const click = async (at: At, extra = {}) => {
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
      await event(type, at, extra)
  }
  const key = async (key: string) => {
    if (key === 'Escape') return view.key(key)
    const event = (view.plan ?? view.canvas)!.keyEvent('keydown', key, {})
    await act(async () => {
      document.dispatchEvent(event)
    })
  }
  const triangle = async () => {
    await click([0, 0])
    await click([4, 0])
    await click([4, 3])
  }
  return { click, event, key, triangle }
}
const cases = [
  ['3d', '3d'],
  ['2d', '2d'],
  ['split', '2d'],
  ['split', '3d'],
] as const
for (const [layout, side] of cases) {
  for (const kind of ['distance', 'angle', 'area', 'perimeter']) {
    test(`${layout} ${side}: ${kind}, complete points in order and keep measuring`, async () => {
      await open(layout, kind)
      const { click, event } = pane(side)
      await event('pointermove', [0, 0])
      expect(clean(draft().hover?.point)).toEqual(base[0])
      await click([0, 0])
      await click([4, 0])
      if (kind !== 'distance') await click([4, 3])
      if (kind === 'area' || kind === 'perimeter') {
        await click([0, 3])
        if (kind === 'area') await click([0, 0])
        else await event('dblclick', [0, 3], { detail: 2 })
        placed({ kind, base })
      } else placed({ kind, points: base.slice(0, kind === 'distance' ? 2 : 3) })
      expect(useEditor.getState().tool).toBe(tool)
      expect(useViewer.getState().selection.selectedIds).toEqual([])
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    })
  }
  test(`${layout} ${side}: drag a vertex, cancel then insert a midpoint`, async () => {
    await open(layout, 'area')
    const { triangle, event, click } = pane(side)
    await triangle()
    const drag = async (from: At, to: At, cancel = false) => {
      // Its capture listener consumes this press. Replaying it on the window would be a second down.
      if (side === '3d')
        await act(async () => {
          canvas.dispatchEvent(
            Object.assign(
              new Event('pointerdown', { cancelable: true }),
              view.canvas!.screen(from),
              { pointerId: 1, button: 0, buttons: 1 },
            ),
          )
        })
      else await event('pointerdown', from)
      await event('pointermove', to, { buttons: 1, altKey: true })
      expect(draft().vertexDrag).toBeTruthy()
      await event(cancel ? 'pointercancel' : 'pointerup', to)
      expect(draft().vertexDrag).toBeNull()
    }
    await drag([4, 3], [4, 4])
    await drag([2, 0], [2, 1], true)
    expect(clean(draft().points)).toEqual([...base.slice(0, 2), [4, 0, 4]])
    await drag([2, 0], [2, 1])
    await click([0, 0])
    placed({ kind: 'area', base: [base[0], [2, 0, 1], base[1], [4, 0, 4]] })
  })
}
for (const side of ['2d', '3d'] as const) {
  test(`split: a ${side} draft continues across views, including Backspace and Enter`, async () => {
    await open('split', 'perimeter')
    const { click, key } = pane(side)
    await click([0, 0])
    const other = pane(side === '2d' ? '3d' : '2d')
    await other.click([1, 2])
    expect(clean(draft().points)).toEqual([base[0], [1, 0, 2]])
    await click([2, 2])
    await other.key('Backspace')
    expect(clean(draft().points)).toEqual([base[0], [1, 0, 2]])
    await other.click([4, 0])
    await click([4, 3])
    await key('Enter')
    placed({ kind: 'perimeter', base: [base[0], [1, 0, 2], base[1], base[2]] })
  })
  test(`${side}: Escape saves a valid area, stays armed and exits on a second Escape`, async () => {
    await open(side === '3d' ? '3d' : 'split', 'area')
    const { key, triangle } = pane(side)
    await triangle()
    await key('Escape')
    placed({ kind: 'area', base: base.slice(0, 3) })
    expect(useEditor.getState().tool).toBe(tool)
    await key('Escape')
    expect(useEditor.getState().tool).toBeNull()
  })
}
for (const layout of ['3d', 'split'] as const)
  test(`${layout}: pull the volume up in the canvas`, async () => {
    await open(layout, 'volume', [], 'grid')
    const { triangle, key, click } = pane('3d')
    await triangle()
    await key('Enter')
    expect(draft().stage).toBe('extruding')
    expect(showsHtml(ExtrusionHeight)).toBe(true)
    if (view.plan)
      expect(view.plan.root().querySelector('[data-measurement-extrusion-control]')).toBeNull()
    await key('Enter')
    expect(saved()).toEqual([])
    const p = new Vector3(8 / 3, 2.12, 1).project(view.canvas!.camera)
    await click([0, 0], { clientX: (p.x + 1) * 500, clientY: (1 - p.y) * 500 })
    placed({ kind: 'volume', base: base.slice(0, 3), extrusion: [0, 2, 0] })
  })
for (const layout of ['2d', 'split'] as const)
  test(`${layout}: type a volume height in the plan`, async () => {
    await open(layout, 'volume')
    const { triangle, click } = pane('2d')
    await triangle()
    await click([0, 0])
    expect(showsHtml(ExtrusionHeight)).toBe(false)
    const box = view
      .plan!.root()
      .querySelector('foreignObject[data-measurement-extrusion-control]')!
    expect(Number(box.getAttribute('width'))).toBe(260)
    expect(box.parentElement!.getAttribute('transform')).toContain('scale(')
    await typeHeight()
    const dom = view.plan!.dom
    await act(async () => {
      dom.document
        .querySelector('[data-measurement-extrusion-control] button')!
        .dispatchEvent(new dom.MouseEvent('click', { bubbles: true }))
    })
    placed({ kind: 'volume', base: base.slice(0, 3), extrusion: [0, 2.5, 0] })
  })
async function typeHeight() {
  const dom = view.plan!.dom
  const input = dom.document.querySelector('input[aria-label="Extrusion height"]')!
  // React DOM loaded before the page and listens for changes on keyup in this harness.
  Object.assign(input, { attachEvent() {}, detachEvent() {} })
  const type = async (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        value,
      )
      input.dispatchEvent(new dom.Event('input', { bubbles: true }))
      input.dispatchEvent(new dom.KeyboardEvent('keyup', { bubbles: true, key: value.at(-1) }))
    })
  await act(async () => {
    input.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }))
  })
  await type('bad')
  expect(draft().extrusionHeight).toBe(0)
  await type('2.5')
  expect(draft().extrusionHeight).toBe(2.5)
  await act(async () => {
    input.dispatchEvent(new dom.FocusEvent('focusout', { bubbles: true }))
  })
}
// The canvas harness normally discards drei's Html. Mount the actual height field on the
// adjoining page so both panes' inputs can be checked.
function canvasHeight() {
  const dom = view.plan!.dom
  const container = dom.document.createElement('div')
  dom.document.body.prepend(container)
  const label = createRoot(container as never)
  let control: ReactNode
  stubHtml(({ children }) => {
    if (isValidElement(children) && children.type === ExtrusionHeight) control = children
    return null
  })
  return {
    render: () => act(async () => label.render(control)),
    unmount: () => act(async () => label.unmount()),
  }
}
test('split: entering a canvas height preserves the signed normal of the base', async () => {
  await open('split', 'volume')
  const dom = view.plan!.dom
  const label = canvasHeight()
  try {
    const { triangle, key } = pane('3d')
    await triangle()
    await key('Enter')
    await label.render()
    await typeHeight()
    await label.render()
    const input = dom.document.querySelector('input[aria-label="Extrusion height"]')!
    await act(async () => {
      input.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }))
      input.dispatchEvent(new dom.KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }))
      input.dispatchEvent(new dom.FocusEvent('focusout', { bubbles: true }))
    })
    placed({ kind: 'volume', base: base.slice(0, 3), extrusion: [0, -2.5, 0] })
  } finally {
    await label.unmount()
  }
})
const wallBox = () => box([4, 3, 0.2], [2, 1.5, 0], wall)
const onSurface = ([x, y, z]: Point): At => {
  const ray = new Vector3(x, y, z).sub(view.canvas!.camera.position)
  const floor = ray
    .multiplyScalar(-view.canvas!.camera.position.y / ray.y)
    .add(view.canvas!.camera.position)
  return [floor.x, floor.z]
}
for (const [layout, side] of cases)
  test(`${layout} ${side}: Smart hover, pin, leave, peer edit and removal`, async () => {
    await open(layout, 'smart', [wall])
    if (view.canvas) wallBox()
    const hud = () => useQuickMeasurementHud.getState().sources[side]
    const event = async (type: string) => {
      if (side === '3d') await pane(side).event(type, onSurface([2, 3, 0]))
      else
        await view.plan!.event(
          type,
          [2, 0],
          {},
          view.plan!.root().querySelector(`[data-node-id="${wall.id}"]`)!,
        )
      await frame()
    }
    await event('pointermove')
    expect(hud()?.report.metrics.map((m) => [m.key, m.value])).toEqual([
      ['length', 4],
      ['height', 3],
      ['surface', 12],
      ['thickness', 0.2],
    ])
    expect(hud()?.lensState).toBe('live')
    await event('click')
    await pane(side).event('pointerleave', [5, 5])
    expect(hud()?.lensState).toBe('pinned')
    await peerEdit((s) => {
      Object.assign(s.nodes[wall.id]!, { end: [6, 0] })
    })
    expect(hud()?.report.metrics[0]?.value).toBe(6)
    await peerEdit((s) => {
      delete s.nodes[wall.id]
      Object.assign(s.nodes[level.id]!, { children: [] })
    })
    expect(hud()).toBeNull()
    expect(saved()).toEqual([])
  })
for (const side of ['2d', '3d'] as const)
  test(`${side}: drag a saved endpoint, release once and undo`, async () => {
    await open(side)
    const { click, event } = pane(side)
    await click([0, 0])
    await click([4, 0])
    const node = placed({ kind: 'distance', points: base.slice(0, 2) })
    await act(async () => {
      useEditor.getState().setMode('select')
      useEditor.getState().setTool(null)
      useViewer.getState().setSelection({ selectedIds: [node.id] })
    })
    await frame()
    if (side === '3d') {
      const handles: Array<(e: unknown) => void> = []
      sceneRegistry.nodes.get(level.id)!.traverse((o) => {
        const down = (
          o as unknown as { __r3f?: { handlers: { onPointerDown?: (e: unknown) => void } } }
        ).__r3f?.handlers.onPointerDown
        if (down) handles.push(down)
      })
      expect(handles).toHaveLength(2)
      const nativeEvent = Object.assign(new Event('pointerdown'), {
        button: 0,
        pointerId: 1,
        buttons: 1,
        ...view.canvas!.screen([4, 0]),
      })
      await act(async () => handles[1]!({ button: 0, nativeEvent, stopPropagation() {} }))
    } else {
      const plan = view.plan!
      const grip = plan
        .root()
        .querySelector(`[data-node-id="${node.id}"] circle[cx="4"][pointer-events="all"]`)!
      await plan.event('pointerdown', [4, 0], { buttons: 1 }, grip)
    }
    await event('pointermove', [5, 2], { buttons: 1 })
    expect(useLiveNodeOverrides.getState().overrides.has(node.id)).toBe(true)
    expect(saved()).toEqual([node])
    await event('pointerup', [5, 2])
    expect(placed({ kind: 'distance', points: [base[0], [5, 0, 2]] }).id).toBe(node.id)
    expect(useLiveNodeOverrides.getState().overrides.has(node.id)).toBe(false)
    await act(async () => useScene.temporal.getState().undo())
    expect(saved()).toEqual([node])
  })
const feature = (
  node: AnyNode,
  featureId: string,
  fallback: Point,
  parameters: Record<string, number>,
): MeasurementFeatureAnchor => ({
  kind: 'feature',
  reference: { nodeId: node.id, featureId, parameters },
  fallback,
})
const start = feature(wall, 'wall:start', [0, 0, 0], { t: 0 })
const end = feature(wall, 'wall:end', [4, 0, 0], { t: 0 })
const face = (x: number, height: number, right = false) =>
  feature(wall, right ? 'wall:face:right' : 'wall:face:left', [x, height, right ? -0.1 : 0.1], {
    t: x / 4,
    height,
  })
for (const snap of ['lines', 'off', 'grid'] as const) {
  test(`2d ${snap}: a projected corner beats the edge, the centerline binds to a face and Alt reduces reach`, async () => {
    await open('2d', 'distance', [wall], snap)
    await view.move([0.04, 0.02])
    expect(clean(draft().hover?.anchor)).toEqual(start)
    await view.move([2.02, -0.03])
    expect(clean(draft().hover?.anchor)).toEqual(face(snap === 'off' ? 2.02 : 2, 0))
    await view.move([2.02, 0.21], { altKey: true })
    expect(draft().hover?.anchor).toBeUndefined()
    await view.click([1, 0.08], { altKey: true })
    await view.click([3.12, 2.18])
    placed({ kind: 'distance', points: [face(1, 0), [3.12, 0, 2.18]] })
  })
  test(`3d ${snap}: nearest wall over floor, Alt releases the axis but still binds to the face`, async () => {
    await open('3d', 'distance', [wall], snap)
    wallBox()
    const at = onSurface([2.02, 3, -0.03])
    await view.move(at)
    expect(clean(draft().hover?.anchor)).toEqual(face(2, 3, true))
    await view.click(at, { altKey: true })
    await view.click(onSurface([3, 3, 0.05]))
    placed({ kind: 'distance', points: [face(2.02, 3, true), face(3, 3)] })
  })
}
test('the measured length follows moved ends and falls back after deletion', async () => {
  await open('2d', 'distance', [wall])
  await view.click([0, 0])
  await view.click([4, 0])
  const n = placed({ kind: 'distance', points: [start, end] })
  await act(async () => {
    useEditor.getState().setMode('select')
    useViewer.getState().setSelection({ selectedIds: [n.id] })
  })
  const label = () => view.plan!.root().querySelector(`[data-node-id="${n.id}"] text`)?.textContent
  expect(label()).toBe('4m')
  await peerEdit((s) => {
    Object.assign(s.nodes[wall.id]!, { start: [1, 1], end: [7, 1] })
  })
  expect(label()).toBe('6m')
  await peerEdit((s) => {
    delete s.nodes[wall.id]
    Object.assign(s.nodes[level.id]!, { children: [n.id] })
  })
  expect(label()).toBe('Unlinked · 4m')
})
for (const change of ['delete', 'resize', 'undo'])
  test(`2d: ${change} under a still pointer refreshes the measurement snap`, async () => {
    await open('2d', 'distance', [wall])
    if (change === 'undo')
      await act(async () => useScene.getState().updateNode(wall.id, { end: [6, 0] }))
    await view.click([0, 0])
    await view.move([4, 0])
    const before = draft().hover?.anchor
    expect(before?.reference.featureId).toBe(change === 'undo' ? 'wall:face:left' : 'wall:end')
    if (change === 'undo') await act(async () => useScene.temporal.getState().undo())
    else
      await peerEdit((s) => {
        if (change === 'resize') Object.assign(s.nodes[wall.id]!, { end: [8, 0] })
        else {
          delete s.nodes[wall.id]
          Object.assign(s.nodes[level.id]!, { children: [] })
        }
      })
    expect(draft().hover?.anchor).toEqual(
      change === 'delete'
        ? undefined
        : change === 'resize'
          ? feature(wall, 'wall:face:left', [4, 0, 0.1], { t: 0.5, height: 0 })
          : end,
    )
    expect(draft().anchors[0]).toEqual(change === 'delete' ? null : start)
    await view.pressHere([4, 0])
    placed({
      kind: 'distance',
      points: [
        change === 'delete' ? base[0] : start,
        change === 'delete'
          ? [4, 0, 0]
          : change === 'resize'
            ? feature(wall, 'wall:face:left', [4, 0, 0.1], { t: 0.5, height: 0 })
            : end,
      ],
    })
  })
// Use small pickable patches at the top of the curve and along the ridge. The raycaster,
// level conversion and binding to the registered host are the same as on a whole mesh.
test('canvas: a slab edge closer than its corner wins with construction snapping off', async () => {
  await open('3d', 'distance', [slab], 'off')
  box([4, 0.4, 4], [2, -0.2, 2], slab)
  await view.click([0.04, 0.02])
  await view.click([1, 0.03])
  placed({
    kind: 'distance',
    points: [
      feature(slab, 'slab:boundary', [0.04, 0, 0], { t: 0.0025 }),
      feature(slab, 'slab:boundary', [1, 0, 0], { t: 0.0625 }),
    ],
  })
})
test('canvas: a catalog item and the ground give free surface points at different heights', async () => {
  const item = ItemNode.parse({
    parentId: level.id,
    position: [2, 0, 2],
    asset: { ...boxAsset, dimensions: [1, 1, 1] },
  })
  await open('3d', 'distance', [item], 'off')
  box([1, 1, 1], [2, 0.5, 2], item)
  await view.click(onSurface([2, 1, 2]), { altKey: true })
  await view.click([3, 4], { altKey: true })
  placed({
    kind: 'distance',
    points: [
      [2, 1, 2],
      [3, 0, 4],
    ],
  })
})
test('canvas: Alt along a gable ridge keeps both parameters and the roof segment id', async () => {
  const roof = RoofNode.parse({ parentId: level.id })
  const segment = RoofSegmentNode.parse({
    parentId: roof.id,
    roofType: 'gable',
    width: 6,
    depth: 6,
    wallHeight: 3,
    pitch: 30,
    overhang: 0,
  })
  await open('3d', 'distance', [roof, segment], 'off')
  const y = 3 + Math.sqrt(3)
  box([6, 0.1, 0.1], [0, y - 0.05, 0], segment)
  for (const x of [0, 1.5]) await view.click(onSurface([x, y, 0]), { altKey: true })
  placed({
    kind: 'distance',
    points: [
      feature(segment, 'roof:ridge:0', [0, 4.732051, 0], { t: 0.5 }),
      feature(segment, 'roof:ridge:0', [1.5, 4.732051, 0], { t: 0.75 }),
    ],
  })
})
test('canvas: the outside of the arc keeps its height and halfway parameter', async () => {
  const arc = WallNode.parse({ ...wall, curveOffset: 1 })
  await open('3d', 'distance', [arc], 'off')
  box([0.1, 3, 0.2], [2, 1.5, -1], arc)
  await view.click(onSurface([2, 3, -1.05]), { altKey: true })
  await view.click([1, 3], { altKey: true })
  placed({
    kind: 'distance',
    points: [feature(arc, 'wall:face:right', [2, 3, -1.1], { t: 0.5, height: 3 }), [1, 0, 3]],
  })
})
for (const side of ['2d', '3d'] as const)
  for (const kind of ['distance', 'smart'])
    test(`2,000 nodes: ${side} ${kind} hover`, async () => {
      const items = Array.from({ length: 1996 }, (_, i) =>
        ItemNode.parse({
          parentId: level.id,
          asset: boxAsset,
          position: [10 + (i % 50), 0, 10 + Math.floor(i / 50)],
        }),
      )
      await open(side, kind, [wall, ...items])
      if (view.canvas) {
        wallBox()
        for (const item of items) box([0.1, 0.2, 0.1], item.position, item)
      }
      const nodes = useScene.getState().nodes
      expect(Object.keys(nodes)).toHaveLength(2000)
      const wallEntry = view.plan?.root().querySelector(`[data-node-id="${wall.id}"]`)
      // The two events are in the same cache interval, before Smart's next 30 ms sample.
      const clock = spyOn(performance, 'now').mockReturnValue(100)
      const scans = spyOn(Object, 'values')
      const registry = spyOn(sceneRegistry.nodes, 'entries')
      const rays = spyOn(Raycaster.prototype, 'intersectObjects')
      const matches = spyOn(nodeRegistry.forNode(wall)!.measurement!, 'match')
      const traversal = view.canvas && spyOn(view.canvas.scene(), 'traverse')
      const projected = view.plan && spyOn(view.plan.root(), 'querySelectorAll')
      const reports = spyOn(nodeRegistry.forNode(wall)!.measurement!, 'quickMeasure')
      const writes = [0, 0, 0, 0, 0, 0, 0]
      const stop = [
        useScene,
        useViewer,
        useEditor,
        useWallSnapIndicator,
        useAlignmentGuides,
        measurementFrame,
        useQuickMeasurementHud,
      ].map((s, i) =>
        s.subscribe(() => {
          writes[i]!++
        }),
      )
      try {
        for (const x of [1, 1.1]) {
          if (side === '2d') await view.plan!.event('pointermove', [x, 0], {}, wallEntry!)
          else await view.canvas!.event('pointermove', onSurface([x, 3, 0.05]))
          await frame()
          const first = x === 1
          const smart = kind === 'smart'
          const plan = side === '2d'
          expect(scans.mock.calls.filter(([n]) => n === nodes)).toHaveLength(
            smart ? 0 : Number(first) + Number(plan),
          )
          expect(registry).toHaveBeenCalledTimes(!plan && first ? 1 : 0)
          expect(rays).toHaveBeenCalledTimes(plan ? 0 : smart ? Number(first) : 9)
          expect(matches).toHaveBeenCalledTimes(smart ? 0 : 1)
          if (traversal) expect(traversal).toHaveBeenCalledTimes(first ? 1 : 0)
          if (projected)
            expect(
              projected.mock.calls.filter(([selector]) =>
                selector.includes('floorplan-registry-base'),
              ),
            ).toHaveLength(first && !smart ? 1 : 0)
          expect(reports).toHaveBeenCalledTimes(smart && first ? 2 : 0)
          expect(writes).toEqual([
            0,
            0,
            0,
            Number(plan && !smart),
            0,
            Number(!smart),
            smart && first ? 2 : 0,
          ])
          scans.mockClear()
          registry.mockClear()
          rays.mockClear()
          matches.mockClear()
          traversal?.mockClear()
          projected?.mockClear()
          reports.mockClear()
          writes.fill(0)
        }
      } finally {
        for (const spy of [clock, scans, registry, rays, matches, reports, traversal, projected])
          spy?.mockRestore()
        for (const off of stop) off()
      }
    }, 20000)
for (const scale of [50, 100, 200])
  test(`plan at ${scale} px/m: corner reach is 16 px, edge reach 10 px even with snapping off`, async () => {
    await open('2d', 'distance', [wall], 'off')
    const plan = view.plan!
    Object.assign(plan.dom.SVGGraphicsElement.prototype, {
      getScreenCTM: () => ({
        a: scale,
        b: 0,
        c: 0,
        d: scale,
        e: 0,
        f: 0,
        inverse: () => ({ scale: 1 / scale }),
      }),
    })
    const aim = async (clientX: number, clientY: number) => {
      await view.move([0, 0], { clientX, clientY })
      return draft().hover?.anchor
    }
    expect(await aim(-15, 0)).toEqual(start)
    expect(await aim(-17, 0)).toBeUndefined()
    expect(await aim(scale, 9)).toEqual(face(1, 0))
    expect(await aim(scale, 11)).toBeUndefined()
    await view.click([0, 0], { clientX: -15, clientY: 0 })
    await view.click([0, 0], { clientX: scale, clientY: 9 })
    placed({ kind: 'distance', points: [start, face(1, 0)] })
  })
for (const distance of [10, 20, 40])
  test(`camera at ${distance} m: the 16 px axis lock holds to 24 px`, async () => {
    await open('3d')
    const c = view.canvas!
    c.camera.position.y = distance
    c.camera.updateMatrixWorld()
    await view.click([0, 0])
    const p = c.screen([4, 0])
    for (const [dy, snapped] of [
      [17, false],
      [15, true],
      [23, true],
      [25, false],
    ] as const) {
      await view.move([4, 0], { clientY: p.clientY + dy })
      expect(draft().axisGuide).toMatchObject({ axis: 'x', snapped })
      if (snapped) expect(clean(draft().hover?.point)).toEqual(base[1])
    }
  })
test('a rotated building on an upper storey saves local X, Y and Z', async () => {
  const upper = LevelNode.parse({ parentId: building.id, level: 1 })
  await open('3d', 'distance', [{ ...building, rotation: [0, Math.PI / 2, 0] }, upper])
  const parent = sceneRegistry.nodes.get(building.id)!
  parent.rotation.y = Math.PI / 2
  const high = new Group()
  high.position.y = 3
  parent.add(high)
  sceneRegistry.nodes.set(upper.id, high)
  high.add(box([10, 1, 10], [0, -0.5, 0]))
  parent.updateMatrixWorld(true)
  await act(async () => useViewer.getState().setSelection({ levelId: upper.id }))
  await view.click(onSurface([1, 3, -1]), { altKey: true })
  await view.click(onSurface([3, 3, -4]), { altKey: true })
  placed(
    {
      kind: 'distance',
      points: [
        [1, 0, 1],
        [4, 0, 3],
      ],
    },
    upper.id,
  )
})
for (const side of ['2d', '3d'] as const)
  test(`${side} coincident clicks keep the first point and wait for a distinct second point`, async () => {
    await open(side)
    await view.click([2, 2])
    await view.click([2, 2])
    expect(saved()).toEqual([])
    expect(clean(draft().points)).toEqual([[2, 0, 2]])
    await view.click([4, 2])
    placed({
      kind: 'distance',
      points: [
        [2, 0, 2],
        [4, 0, 2],
      ],
    })
  })
for (const side of ['2d', '3d'] as const) {
  test(`${side}: collinear points report an area error, then Backspace allows correction`, async () => {
    await open(side === '2d' ? 'split' : '3d', 'area')
    const { click, key } = pane(side)
    await click([0, 0])
    await click([4, 0])
    await click([6, 0])
    await key('Enter')
    expect(draft().error).toBe('Measurement points must enclose an area.')
    await key('Escape')
    expect(draft().points).toHaveLength(3)
    await key('Backspace')
    await click([4, 3])
    expect(draft().error).toBeNull()
    await key('Enter')
    placed({ kind: 'area', base: base.slice(0, 3) })
  })
  test(`${side}: an unfinished distance ignores Enter and Escape clears it for a retry`, async () => {
    await open(side === '2d' ? 'split' : '3d')
    const { click, key } = pane(side)
    await click([3, 1])
    await key('Enter')
    expect(draft().points).toHaveLength(1)
    await key('Escape')
    expect(draft().owner).toBeNull()
    await click([0, 0])
    await click([4, 0])
    placed({ kind: 'distance', points: base.slice(0, 2) })
  })
  test(`${side}: keyboard undo between clicks`, async () => {
    await open(side === '2d' ? 'split' : '3d', 'distance', [wall])
    await act(async () => useScene.getState().updateNode(wall.id, { end: [6, 0] }))
    await pane(side).click([0, 3])
    await view.key('z', { metaKey: true, code: 'KeyZ' })
    expect(draft().points).toEqual([])
    expect(useEditor.getState().tool).toBe(tool)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(saved()).toEqual([])
  })
}
test('a missed ray and a right click leave no measurement behind', async () => {
  await open('3d')
  await view.click([1, 1], { button: 2 })
  expect(saved()).toEqual([])
  await view.click([11, 2])
  expect(draft().hover).toBeNull()
  expect(draft().owner).toBeNull()
  await view.click([0, 0])
  await view.click([4, 0])
  placed({ kind: 'distance', points: base.slice(0, 2) })
})
test('Smart picks the smallest room on the slab', async () => {
  const zone = ZoneNode.parse({
    parentId: level.id,
    name: 'Inner',
    polygon: [
      [1, 1],
      [3, 1],
      [3, 3],
      [1, 3],
    ],
  })
  const outer = ZoneNode.parse({ parentId: level.id, name: 'Outer', polygon: slab.polygon })
  await open('3d', 'smart', [slab, outer, zone])
  box([4, 0.4, 4], [2, -0.2, 2], slab)
  await view.click([2, 2])
  const hud = useQuickMeasurementHud.getState().sources['3d']
  expect(hud?.lensState).toBe('pinned')
  expect(hud?.report.title).toBe('Inner')
  expect(hud?.report.metrics.map((m) => [m.key, m.value])).toEqual([
    ['area', 4],
    ['perimeter', 8],
  ])
  expect(saved()).toEqual([])
})
for (const change of ['resize', 'delete'])
  test(`3d: ${change} under a still pointer refreshes both surface anchors`, async () => {
    await open('3d', 'distance', [wall])
    const mesh = wallBox()
    await view.click(onSurface([1, 3, 0.05]), { altKey: true })
    const at = onSurface([3, 3, 0.05])
    await view.move(at, { altKey: true })
    expect(clean(draft().hover?.anchor)).toEqual(face(3, 3))
    if (change === 'delete') {
      await peerEdit((s) => {
        delete s.nodes[wall.id]
        Object.assign(s.nodes[level.id]!, { children: [] })
      })
      mesh.visible = false
      sceneRegistry.nodes.delete(wall.id)
    } else {
      await peerEdit((s) => {
        Object.assign(s.nodes[wall.id]!, { end: [8, 0] })
      })
      mesh.scale.x = 2
      mesh.position.x = 4
      mesh.updateMatrixWorld()
    }
    await frame()
    expect(clean(draft().hover?.anchor ?? null)).toEqual(
      change === 'delete'
        ? null
        : feature(wall, 'wall:face:left', [3, 3, 0.1], { t: 0.375, height: 3 }),
    )
    expect(clean(draft().points[0])).toEqual([change === 'delete' ? 1 : 2, 3, 0.1])
    await view.pressHere(at, { altKey: true })
    placed({
      kind: 'distance',
      points: [
        change === 'delete'
          ? [1, 3, 0.1]
          : feature(wall, 'wall:face:left', [2, 3, 0.1], { t: 0.25, height: 3 }),
        change === 'delete'
          ? [3.176471, 0, -0.294118]
          : feature(wall, 'wall:face:left', [3, 3, 0.1], { t: 0.375, height: 3 }),
      ],
    })
  })
test('a pointer leaving the plan clears hover but keeps the first point', async () => {
  await open('2d')
  await view.click([0, 0])
  await view.move([4, 0])
  expect(draft().hover?.point).toEqual([4, 0, 0])
  await view.event('pointerleave', [4, 0])
  expect(draft().hover).toBeNull()
  await view.click([4, 0])
  placed({ kind: 'distance', points: base.slice(0, 2) })
})
test('changing levels while collecting drops the old draft', async () => {
  const upper = LevelNode.parse({ parentId: building.id, level: 1 })
  await open('split', 'area', [upper])
  await pane('2d').triangle()
  await act(async () => useViewer.getState().setSelection({ levelId: upper.id }))
  expect(draft().owner).toBeNull()
  expect(draft().points).toEqual([])
  expect(saved()).toEqual([])
})

for (const side of ['2d', '3d'] as const)
  test(`a volume started in ${side} keeps its winding across views and shares the pull`, async () => {
    await open('split', 'volume', [], 'grid')
    const label = canvasHeight()
    const other = pane(side === '2d' ? '3d' : '2d')
    await pane(side).click([0, 0])
    await other.click([4, 0])
    await pane(side).click([4, 3])
    await other.click([0, 0])
    const p = new Vector3(8 / 3, 2.12, 1).project(view.canvas!.camera)
    await pane('3d').event('pointermove', [0, 0], {
      clientX: (p.x + 1) * 500,
      clientY: (1 - p.y) * 500,
    })
    await label.render()
    const fields = view.plan!.dom.document.querySelectorAll('input[aria-label="Extrusion height"]')
    expect(fields).toHaveLength(1)
    const field = fields.item(0)
    expect(view.plan!.root().contains(field!)).toBe(side === '2d')
    expect((field as HTMLInputElement | null)?.value).toBe(side === '2d' ? '2' : '-2')
    await label.unmount()
    if (side === '3d') {
      await act(async () => useEditor.getState().setViewLayout(sceneLayout('2d')))
      const input = view.plan!.root().querySelector('input[aria-label="Extrusion height"]')
      expect(input).toHaveProperty('value', '-2')
    }
    await pane('2d').key('Enter')
    placed({ kind: 'volume', base: base.slice(0, 3), extrusion: [0, 2, 0] })
  })
test('editing a wall cancels the drag and restores its newly resolved vertex', async () => {
  await open('split', 'area', [wall])
  const plan = pane('2d')
  await plan.triangle()
  await plan.event('pointerdown', [4, 0])
  await plan.event('pointermove', [5, 2], { buttons: 1, altKey: true })
  expect(draft().vertexDrag?.index).toBe(1)
  await act(async () => useScene.getState().updateNode(wall.id, { end: [6, 0] }))
  expect(draft().vertexDrag).toBeNull()
  await plan.event('pointerup', [5, 2])
  expect(draft().anchors[1]).toEqual({ ...end, fallback: [6, 0, 0] })
  expect(saved()).toEqual([])
  await pane('3d').key('Enter')
  placed({ kind: 'area', base: [start, { ...end, fallback: [6, 0, 0] }, base[2]] })
})
test('a wall ring has no plan hover or new plan point, but a grip retains its height', async () => {
  await open('split', 'area')
  box([6, 4, 0.2], [2, 2, 0])
  const camera = view.canvas!.camera
  camera.position.set(2, 6, 9)
  camera.lookAt(2, 1, 0)
  camera.updateMatrixWorld()
  for (const p of [
    [0, 1, 0.1],
    [4, 1, 0.1],
    [3, 3, 0.1],
  ] as Point[])
    await pane('3d').click(onSurface(p), { altKey: true })
  const plan = pane('2d')
  await plan.event('pointerdown', [2, 0.1])
  await plan.event('pointermove', [2, 2], { buttons: 1, altKey: true })
  await plan.event('pointerup', [2, 2])
  expect(draft().points).toHaveLength(3)
  expect(view.plan!.root().querySelectorAll('circle[fill="#a3e635"]')).toHaveLength(0)
  await plan.click([1, 2])
  await plan.click([0, 0.1])
  expect(saved()).toEqual([])
  expect(draft().hover).toBeNull()
  expect(clean(draft().points)).toEqual([
    [0, 1, 0.1],
    [4, 1, 0.1],
    [3, 3, 0.1],
  ])
  await plan.event('pointerdown', [4, 0.1])
  await plan.event('pointermove', [5, 1], { buttons: 1, altKey: true })
  await plan.event('pointerup', [5, 1])
  expect(clean(draft().points[1])).toEqual([5, 1, 0.1])
  await plan.key('Enter')
  placed({
    kind: 'area',
    base: [
      [0, 1, 0.1],
      [5, 1, 0.1],
      [3, 3, 0.1],
    ],
  })
})
test('two mounted plans accept a click once and detaching one retains the points', async () => {
  await open('2d', 'area')
  const other = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    await act(async () =>
      other.render(
        <svg id="second">
          <FloorplanRegisteredToolLayer />
          <FloorplanRegisteredToolLayer />
        </svg>,
      ),
    )
    await view.click([0, 0])
    await view.plan!.event('click', [4, 0], { detail: 1 }, document.querySelector('#second')!)
    expect(draft().points).toEqual(base.slice(0, 2) as Point[])
  } finally {
    await act(async () => other.unmount())
  }
  await view.click([4, 3])
  await view.key('Enter')
  placed({ kind: 'area', base: base.slice(0, 3) })
})
test('Smart cannot repin a deleted live hit when its node reappears', async () => {
  await open('2d', 'smart', [wall])
  const plan = view.plan!
  Object.assign(plan.dom.document, { elementsFromPoint: () => [] })
  const target = plan.root().querySelector(`[data-node-id="${wall.id}"]`)!
  await plan.event('pointermove', [2, 0], {}, target)
  await frame()
  const hud = () => useQuickMeasurementHud.getState().sources['2d']
  expect(hud()?.lensState).toBe('live')
  await peerEdit(({ nodes }) => {
    delete nodes[wall.id]
    Object.assign(nodes[level.id]!, { children: [] })
  })
  expect(hud()).toBeNull()
  await plan.event('click', [2, 0])
  await plan.event('pointerleave', [2, 0])
  await peerEdit(({ nodes }) => {
    nodes[wall.id] = wall
    Object.assign(nodes[level.id]!, { children: [wall.id] })
  })
  expect(hud()).toBeNull()
  expect(saved()).toEqual([])
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
})

test('a second touch cancels a midpoint drag without accepting its new point', async () => {
  await open('split', 'area')
  const plan = pane('2d')
  await plan.triangle()
  const touch = { pointerType: 'touch', buttons: 1 }
  await plan.event('pointerdown', [2, 0], touch)
  await plan.event('pointermove', [2, 1], touch)
  expect(draft().points).toHaveLength(4)
  await plan.event('pointerdown', [3, 1], { ...touch, pointerId: 2 })
  expect(draft().vertexDrag).toBeNull()
  expect(draft().points).toEqual(base.slice(0, 3) as Point[])
  expect(saved()).toEqual([])
})

test('a rejected cross-view save keeps the first point and retry writes once', async () => {
  await open('split')
  await pane('3d').click([0, 0])
  const write = spyOn(useScene, 'transaction').mockImplementationOnce(() => {
    throw new Error('Write refused')
  })
  try {
    await pane('2d').click([4, 0])
    expect(write).toHaveBeenCalledTimes(1)
    expect(saved()).toEqual([])
    expect(clean(draft().points)).toEqual([base[0]])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    await pane('2d').click([4, 0])
    expect(write).toHaveBeenCalledTimes(2)
    placed({ kind: 'distance', points: base.slice(0, 2) })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  } finally {
    write.mockRestore()
  }
})

test('switching the only visible view carries the first pick but no stale hover', async () => {
  await open('split')
  await act(async () => useEditor.getState().setViewLayout(sceneLayout('2d')))
  await pane('2d').click([0, 0])
  await pane('2d').event('pointermove', [2, 2])
  await act(async () => useEditor.getState().setViewLayout(sceneLayout('3d')))
  expect(draft().hover).toBeNull()
  expect(draft().points).toEqual([[0, 0, 0]])
  await pane('3d').click([4, 0])
  placed({ kind: 'distance', points: base.slice(0, 2) })
})

test('switching kind cancels a held grip and remembers the new mode on exit', async () => {
  await open('split', 'area')
  const plan = pane('2d')
  await plan.triangle()
  await plan.event('pointerdown', [4, 0])
  await plan.event('pointermove', [5, 2], { buttons: 1 })
  expect(draft().vertexDrag).toBeTruthy()
  await act(async () => useEditor.getState().setToolDefaults(tool, { kind: 'angle' }))
  expect(draft().vertexDrag).toBeNull()
  expect(draft().points).toEqual([])
  await plan.event('pointerup', [5, 2])
  expect(saved()).toEqual([])
  await plan.key('Escape')
  expect(useEditor.getState().tool).toBeNull()
  expect(useEditor.getState().toolDefaults[tool]).toEqual({ kind: 'angle' })
})

test('Smart finds a new object after the plan paints under a still pointer', async () => {
  await open('2d', 'smart')
  const plan = view.plan!
  let drawn = false
  Object.assign(plan.dom.document, {
    elementsFromPoint: () =>
      !drawn ? [] : [...plan.root().querySelectorAll(`[data-node-id="${wall.id}"]`)],
  })
  await view.move([2, 0])
  expect(useQuickMeasurementHud.getState().sources['2d']).toBeNull()
  await peerEdit(({ nodes }) => {
    nodes[wall.id] = wall
    Object.assign(nodes[level.id]!, { children: [wall.id] })
  })
  drawn = true
  await frame()
  expect(useQuickMeasurementHud.getState().sources['2d']?.report.metrics[0]?.value).toBe(4)
})

test('a newly drawn mesh under a still pointer replaces the floor hit', async () => {
  await open('3d')
  const at = onSurface([3, 3, 0.05])
  await view.move(at, { altKey: true })
  expect(draft().hover?.point[1]).toBeCloseTo(0)
  await peerEdit(({ nodes }) => {
    nodes[wall.id] = wall
    Object.assign(nodes[level.id]!, { children: [wall.id] })
  })
  const mesh = wallBox()
  mesh.visible = false
  await act(async () => Promise.resolve())
  mesh.visible = true
  await frame()
  expect(draft().hover?.targetNodeId).toBe(wall.id)
})

test('a wall being rebuilt after an edit elsewhere keeps the point on it', async () => {
  await open('3d', 'area', [wall])
  const mesh = wallBox()
  const top = onSurface([2, 3, 0.05])
  await view.move(top, { altKey: true })
  expect(draft().hover?.point[1]).toBeCloseTo(3)
  await peerEdit(({ nodes }) => {
    nodes[level.id]!.name = 'Renamed'
  })
  useScene.getState().markDirty(wall.id)
  mesh.visible = false
  for (let i = 0; i < 6; i++) await frame(false)
  expect(draft().hover?.point[1]).toBeCloseTo(3)
  mesh.visible = true
  for (let i = 0; i < 3; i++) await frame()
  expect(draft().hover?.point[1]).toBeCloseTo(3)
  await view.pressHere(top, { altKey: true })
  expect(draft().points[0]![1]).toBeCloseTo(3)
})

test('a ring begun in the plan takes points on a floor 5 cm up', async () => {
  await open('split', 'area')
  box([20, 0.05, 20], [0, 0.025 + 1e-7, 0])
  await pane('2d').click([0, 0])
  for (const [x, z] of [
    [4, 0],
    [4, 3],
    [1.3, 2.7],
  ] as const) {
    await pane('3d').click(onSurface([x, 0.05, z]), { altKey: true })
  }
  expect(draft().points).toHaveLength(4)
  for (const point of draft().points) expect(point[1]).toBeCloseTo(0, 9)
})

test('choosing distance explicitly keeps the first point of a default measurement', async () => {
  await open('2d')
  await act(async () => useEditor.getState().setToolDefaults(tool, null))
  await view.click([0, 0])
  await act(async () => useEditor.getState().setToolDefaults(tool, { kind: 'distance' }))
  await view.click([4, 0])
  placed({ kind: 'distance', points: base.slice(0, 2) })
})

test('a new plan edge is picked as soon as its SVG geometry is drawn', async () => {
  await open('2d')
  await view.move([2, 0.04])
  expect(draft().hover?.targetNodeId).toBeNull()
  await peerEdit(({ nodes }) => {
    nodes[slab.id] = slab
    Object.assign(nodes[level.id]!, { children: [slab.id] })
  })
  const entry = view
    .plan!.root()
    .querySelector(`.floorplan-registry-base [data-node-id="${slab.id}"]`)!
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'line')
  line.setAttribute('x2', '4')
  entry.appendChild(line as never)
  await frame()
  expect(draft().hover?.targetNodeId).toBe(slab.id)
})

test('leaving before the first point clears the measurement hover', async () => {
  await open('2d')
  await view.move([1, 2])
  expect(draft().hover?.point).toEqual([1, 0, 2])
  await view.key('Escape')
  expect(draft().hover).toBeNull()
})

for (const side of ['2d', '3d'] as const)
  for (const insert of [false, true])
    test(`${side}: a ${insert ? 'midpoint' : 'vertex'} released before paint keeps the final move`, async () => {
      await open('split', 'area')
      await pane(side).triangle()
      const plan = view.plan!
      const from: At = insert ? [2, 0] : [4, 3]
      const to: At = insert ? [2, 1.5] : [5, 5]
      const screen = ([x, z]: At) =>
        side === '2d' ? { clientX: x * 100, clientY: z * 100 } : view.canvas!.screen([x, z])
      await act(async () => {
        const down = { ...screen(from), pointerId: 1, button: 0, buttons: 1 }
        if (side === '2d') plan.root().dispatchEvent(new plan.dom.PointerEvent('pointerdown', down))
        else canvas.dispatchEvent(Object.assign(new Event('pointerdown'), down))
        for (const type of ['pointermove', 'pointerup'])
          plan.dom.dispatchEvent(
            new plan.dom.PointerEvent(type, {
              ...screen(to),
              pointerId: 1,
              altKey: true,
              buttons: type === 'pointermove' ? 1 : 0,
            }),
          )
      })
      expect(draft().vertexDrag).toBeNull()
      expect(clean(draft().points)).toEqual(
        insert ? [base[0], [2, 0, 1.5], base[1], base[2]] : [base[0], base[1], [5, 0, 5]],
      )
    })

for (const height of ['typed', 'pulled', 'zero'])
  test(`a canvas click confirms the ${height} height without another pull`, async () => {
    await open('split', 'volume', [], 'grid')
    const plan = pane('2d')
    await plan.triangle()
    await plan.key('Enter')
    if (height === 'typed') await typeHeight()
    if (height === 'pulled') {
      const p = new Vector3(8 / 3, 2.12, 1).project(view.canvas!.camera)
      await pane('3d').event('pointermove', [0, 0], {
        clientX: (p.x + 1) * 500,
        clientY: (1 - p.y) * 500,
      })
      expect(draft().extrusionHeight).toBe(2)
    }
    await pane('3d').event('click', [1, 1])
    if (height === 'zero') {
      expect(saved()).toEqual([])
      expect(draft().stage).toBe('extruding')
    } else
      placed({
        kind: 'volume',
        base: base.slice(0, 3),
        extrusion: [0, height === 'typed' ? 2.5 : 2, 0],
      })
  })

test('a corner projected onto a raised ring cannot bind to the floor below', async () => {
  await open('split', 'area', [wall])
  box([6, 1, 6], [2, 0.5, 2])
  await pane('3d').click(onSurface([0, 1, 0]), { altKey: true })
  const plan = pane('2d')
  await plan.click([4, 0])
  await plan.click([4, 3])
  await plan.key('Enter')
  placed({
    kind: 'area',
    base: [
      [0, 1, 0],
      [4, 1, 0],
      [4, 1, 3],
    ],
  })
})

test('a corner keeps its link on a ring that is off its height by a rounding error', async () => {
  await open('split', 'area', [wall])
  const top = 6e-8
  box([6, 1, 6], [2, top - 0.5, 2])
  await pane('3d').click(onSurface([0, top, 2]), { altKey: true })
  const plan = pane('2d')
  await plan.click([4, 0])
  await plan.click([4, 3])
  expect(draft().points[0]![1]).not.toBe(0)
  expect(draft().anchors[1]).toMatchObject({ reference: end.reference })
})

for (const after of ['Backspace', 'drag', 'miss'])
  test(`double click closes a ring after a ${after}`, async () => {
    await open('split', 'area')
    const plan = pane('2d')
    await plan.triangle()
    if (after === 'Backspace') {
      await plan.click([0, 3])
      await plan.key('Backspace')
    } else if (after === 'drag') {
      await plan.event('pointerdown', [4, 3])
      await plan.event('pointermove', [5, 5], { buttons: 1, altKey: true })
      await plan.event('pointerup', [5, 5])
    }
    const target = after === 'miss' ? pane('3d') : plan
    const at: At = after === 'miss' ? [15, 15] : [4, 0]
    await target.event('click', at)
    await target.event('click', at, { detail: 2 })
    await target.event('dblclick', at, { detail: 2 })
    placed({ kind: 'area', base: [base[0], base[1], after === 'drag' ? [5, 0, 5] : base[2]] })
  })

test('Escape clears a distance even before its moved wall paints', async () => {
  await open('2d', 'distance', [wall])
  await view.click([0, 0])
  await act(async () => {
    useScene.getState().updateNode(wall.id, { start: [1, 0] })
    view.plan!.press(view.plan!.keyEvent('keydown', 'Escape', {}))
  })
  expect(draft().points).toEqual([])
  expect(useEditor.getState().tool).toBe(tool)
})

test('a read-only save clears the measurement without writing', async () => {
  await open('2d')
  await view.click([0, 0])
  await act(async () => useScene.getState().setReadOnly(true))
  try {
    await view.click([4, 0])
    expect(saved()).toEqual([])
    expect(draft().points).toEqual([])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  } finally {
    await act(async () => useScene.getState().setReadOnly(false))
  }
})

test('Smart keeps the pinned card throughout deletion of a different hovered wall', async () => {
  const other = WallNode.parse({ parentId: level.id, start: [0, 3], end: [6, 3] })
  await open('2d', 'smart', [wall, other])
  const plan = view.plan!
  Object.assign(plan.dom.document, { elementsFromPoint: () => [] })
  const hover = async (id: string, z: number) => {
    const target = plan.root().querySelector(`[data-node-id="${id}"]`)!
    await plan.event('pointermove', [2, z], {}, target)
    await frame()
  }
  await hover(wall.id, 0)
  await plan.event('click', [2, 0])
  await plan.event('pointerleave', [2, 0])
  await hover(other.id, 3)
  expect(useQuickMeasurementHud.getState().sources['2d']?.report.metrics[0]?.value).toBe(6)
  const cards: unknown[] = []
  const stop = useQuickMeasurementHud.subscribe(({ sources }) => {
    const card = sources['2d']
    cards.push(card && [card.lensState, card.report.metrics[0]?.value])
  })
  try {
    await peerEdit(({ nodes }) => {
      delete nodes[other.id]
      Object.assign(nodes[level.id]!, { children: [wall.id] })
    })
    expect(cards).toEqual([['pinned', 4]])
  } finally {
    stop()
  }
})

test('the point under the pointer stays as the line drawn to it goes, and goes with the plan', async () => {
  await open('2d')
  await view.click([0, 0])
  await view.move([2, 0])
  const plan = view.plan!
  await plan.event('pointerleave', [2, 0], {}, plan.root().querySelector('g')!)
  expect(draft().hover?.point).toEqual([2, 0, 0])
  await plan.event('pointerleave', [2, 0])
  expect(draft().hover).toBeNull()
})

test('renaming a level between the last grip move and release keeps the move', async () => {
  await open('2d', 'area')
  const plan = pane('2d')
  await plan.triangle()
  await plan.event('pointerdown', [4, 3])
  const { dom } = view.plan!
  await act(async () => {
    const to = { clientX: 500, clientY: 500, pointerId: 1, altKey: true }
    dom.dispatchEvent(new dom.PointerEvent('pointermove', { ...to, buttons: 1 }))
    useScene.getState().updateNode(level.id, { name: 'Renamed' })
    dom.dispatchEvent(new dom.PointerEvent('pointerup', to))
  })
  expect(draft().vertexDrag).toBeNull()
  expect(draft().points).toEqual([
    [0, 0, 0],
    [4, 0, 0],
    [5, 0, 5],
  ])
})
