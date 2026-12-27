import { beforeEach, expect, spyOn, test } from 'bun:test'
import type { ElementLike } from '@pascal-app/core'
import {
  clearSceneHistory,
  cutOpening,
  defineElementType,
  LevelNode,
  placeElementSet,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { NodeArrowHandles, useEditor, useInteractionScope } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import React, { useMemo } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { type Camera, type Object3D, Vector3 } from 'three'
import * as actionButton from '../../../editor/src/components/ui/controls/action-button'
import * as slider from '../../../editor/src/components/ui/controls/slider-control'
import { ParametricInspector } from '../../../editor/src/components/ui/panels/parametric-inspector'
import { useInspectorExpanded } from '../../../editor/src/lib/inspector-expanded'
import {
  GeometrySystem,
  installMountedScene,
  LevelScene,
  mount,
  settle,
} from '../__tests__/harness'

installMountedScene()
beforeEach(() => {
  window.requestAnimationFrame = globalThis.requestAnimationFrame
  window.cancelAnimationFrame = globalThis.cancelAnimationFrame
})

const SET = 'element_set' as const
const ROW = `${SET}#pl_i_7`

function seed(bimClass: 'column' | 'communications-appliance' = 'communications-appliance') {
  const level = LevelNode.parse({ id: 'level_element_editing' })
  useScene.setState({
    nodes: { [level.id]: level },
    rootNodeIds: [level.id],
    dirtyNodes: new Set(),
    readOnly: false,
  })
  useScene.transaction(() => {
    const doc = useScene.document
    const { node: type } = defineElementType(doc, {
      id: 'element-type_rack',
      name: 'Server rack',
      bimClass,
      shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      params: { width: 0.6, depth: 1, height: 2 },
    })
    placeElementSet(doc, {
      id: SET,
      typeId: type.id,
      containedIn: level.id,
      generator: linear(12, 'Rack {n}'),
    })
  })
  useInteractionScope.getState().end()
  useEditor.setState({ mode: 'select', tool: null })
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [SET] })
  clearSceneHistory()
  return level
}

const linear = (count: number, namePattern: string) =>
  ({ kind: 'linear', axis: [1, 0, 0], count, pitch: 2, align: 'start', namePattern }) as const
/** A front opening surface on a 2 m square face. */
const front = (z: number, cutMode: 'none' | 'analytic-2d') => ({
  surfaceId: 'front',
  frame: { origin: [0, z ? 1 : 0, 0.5], uAxis: [1, 0, 0], normal: [0, 0, 1] },
  polygon: [-1, 1, 1, -1].map((x, i): [number, number] => [x, i < 2 ? -1 : 1]),
  thickness: 0.2,
  cutMode,
})
const element = () => useScene.getState().nodes[SET] as ElementLike
const rowOf = (placementId: string) =>
  element().placements!.rows.find((row) => row.placementId === placementId)!
const previewOf = (placementId: string) =>
  (useLiveNodeOverrides.getState().overrides.get(SET)
    ?.placements as ElementLike['placements'])!.rows.find((row) => row.placementId === placementId)!
    .paramOverrides
const history = () => useScene.temporal.getState().pastStates.length

type Recorded = { props: Record<string, any> }

/** Server-renders the generated inspector, recording each slider and action button it shows. */
function renderInspector() {
  const sliders: Recorded[] = []
  const actions: Recorded[] = []
  const useSyncExternalStore = React.useSyncExternalStore
  const expanded = useInspectorExpanded.getState()
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  const record = (into: Recorded[]) =>
    ((props: Record<string, any>) => void into.push({ props })) as never
  const spies = [
    spyOn(slider, 'SliderControl').mockImplementation(record(sliders)),
    spyOn(actionButton, 'ActionButton').mockImplementation(record(actions)),
    spyOn(React, 'useSyncExternalStore').mockImplementation((subscribe, getSnapshot) =>
      useSyncExternalStore(subscribe, getSnapshot, getSnapshot),
    ),
  ]
  try {
    const html = renderToStaticMarkup(<ParametricInspector />)
    return { html, sliders, actions }
  } finally {
    for (const spy of spies) spy.mockRestore()
    useInspectorExpanded.setState(expanded, true)
  }
}
const sliderNamed = (sliders: Recorded[], label: string) => {
  const found = sliders.filter((s) => s.props.label === label)
  expect(found).toHaveLength(1)
  return found[0]!.props
}

test('selecting a placement row shows generated identity, parameter and repetition rows', () => {
  seed()
  useViewer.getState().setSelection({ selectedIds: [SET], selectedSubId: ROW })
  const { html, sliders, actions } = renderInspector()

  for (const copy of ['Identity', 'Instance parameters', 'Repetition', 'Communications appliance'])
    expect(html).toContain(copy)
  expect(html).toContain('Server rack')
  expect(html).toContain('value="Rack 8"')
  const values = ['Width', 'Depth', 'Height', 'Count'].map((l) => sliderNamed(sliders, l).value)
  expect(values).toEqual([0.6, 1, 2, 12])
  // Next to row-scoped fields, the node-wide actions say they act on the whole element.
  const labels = actions.map((a) => a.props.label)
  expect(labels).toEqual([
    'Move whole communications appliance',
    'Duplicate',
    'Select parent',
    'Detach part',
    'Delete whole communications appliance',
  ])

  // Without a row the inspector edits the node and offers no detach.
  useViewer.getState().setSelectedSubId(null)
  expect(renderInspector().actions.map((a) => a.props.label)).toEqual([
    'Move communications appliance',
    'Duplicate',
    'Select parent',
    'Delete communications appliance',
  ])
})

test('a row height edit previews live, then overrides only that row as one undo step', () => {
  seed()
  useViewer.getState().setSelection({ selectedIds: [SET], selectedSubId: ROW })
  const height = sliderNamed(renderInspector().sliders, 'Height')
  expect(height.restoreOnCommit).toBe(false)

  height.onChange(2.4)
  height.onChange(2.6)
  expect(previewOf('pl_i_7')).toEqual({ height: 2.6 })
  expect(rowOf('pl_i_7').paramOverrides).toBeUndefined()
  expect(history()).toBe(0)

  height.onCommit(2.6)
  expect(useLiveNodeOverrides.getState().overrides.has(SET)).toBe(false)
  expect(rowOf('pl_i_7').paramOverrides).toEqual({ height: 2.6 })
  expect(element().placements!.rows.filter((r) => r.paramOverrides)).toHaveLength(1)
  expect(element().params).toEqual({})
  expect(history()).toBe(1)
  expect(sliderNamed(renderInspector().sliders, 'Height').value).toBe(2.6)

  useScene.temporal.getState().undo()
  expect(rowOf('pl_i_7').paramOverrides).toBeUndefined()

  // With no row selected the same field edits the node.
  useViewer.getState().setSelectedSubId(null)
  sliderNamed(renderInspector().sliders, 'Height').onCommit(3)
  expect(element().params).toEqual({ height: 3 })
  expect(element().placements!.rows.every((r) => !r.paramOverrides)).toBe(true)
  // The repetition count commits through setRepetition as one undo step.
  sliderNamed(renderInspector().sliders, 'Count').onCommit(10)
  expect(element().placements!.rows).toHaveLength(10)
  useScene.temporal.getState().undo()
  expect(element().placements!.rows).toHaveLength(12)
})

test('Detach part selects the new standalone element in one undo step and leaves siblings', () => {
  seed()
  useViewer.getState().setSelection({ selectedIds: [SET], selectedSubId: ROW })
  const before = element().placements!.rows.filter((r) => r.placementId !== 'pl_i_7')
  const detach = renderInspector().actions.find((a) => a.props.label === 'Detach part')!
  detach.props.onClick()

  const selected = useViewer.getState().selection.selectedIds
  expect(selected).toHaveLength(1)
  const standalone = useScene.getState().nodes[selected[0] as ElementLike['id']] as ElementLike
  expect([standalone.type, standalone.partOf, standalone.placements]).toEqual([
    'communications-appliance',
    undefined,
    undefined,
  ])
  expect(standalone.id).not.toBe(SET)
  expect(useViewer.getState().selectedSubId).toBeNull()
  expect(rowOf('pl_i_7').suppressed).toBe(true)
  expect(element().placements!.rows.filter((r) => r.placementId !== 'pl_i_7')).toEqual(before)
  expect(history()).toBe(1)

  useScene.temporal.getState().undo()
  expect(useScene.getState().nodes[standalone.id]).toBeUndefined()
  expect(rowOf('pl_i_7').suppressed).toBeUndefined()
})

test('Detach part is not offered for a part whose hosted opening the standalone element cannot keep', () => {
  const level = seed('column')
  const set = useScene.transaction(() => {
    const doc = useScene.document
    defineElementType(doc, {
      id: 'element-type_fronted',
      bimClass: 'assembly',
      shape: { kind: 'none' },
      contracts: { hostsOpening: [front(0, 'analytic-2d')] },
      parts: [
        {
          partId: 'p',
          bimClass: 'column',
          typeId: 'element-type_rack',
          namePattern: 'p',
          localPosition: [0, 0, 0],
          localRotation: [0, 0, 0],
        },
      ],
    })
    const set = placeElementSet(doc, {
      id: 'element_fronted',
      typeId: 'element-type_fronted',
      containedIn: level.id,
      generator: linear(2, 'F {n}'),
    }).node
    cutOpening(doc, {
      hostId: set.id,
      hostPlacementId: 'pl_i_0',
      surfaceId: 'front',
      partKey: 'p/body/front',
    })
    return set
  })
  const labels = (subId: string) => {
    useViewer
      .getState()
      .setSelection({ selectedIds: [set.id], selectedSubId: `${set.id}#${subId}` })
    return renderInspector().actions.map((a) => a.props.label)
  }
  expect(labels('pl_i_0/p')).not.toContain('Detach part')
  // The sibling row's part has no opening to keep, and the whole row keeps the surface.
  expect([labels('pl_i_1/p'), labels('pl_i_0')].every((l) => l.includes('Detach part'))).toBe(true)
})

test('a selected part is named by its class, and the actions by the whole element’s class', () => {
  const level = seed('column')
  const set = useScene.transaction(() => {
    const doc = useScene.document
    defineElementType(doc, {
      id: 'element-type_bay',
      bimClass: 'assembly',
      shape: { kind: 'none' },
      parts: [
        {
          partId: 'pier',
          bimClass: 'column',
          typeId: 'element-type_rack',
          namePattern: 'PI-{parent}',
          localPosition: [0, 0, 0],
          localRotation: [0, 0, 0],
        },
      ],
    })
    return placeElementSet(doc, {
      id: 'element_bays',
      typeId: 'element-type_bay',
      containedIn: level.id,
      generator: linear(2, 'Bay {n}'),
    }).node
  })
  useViewer
    .getState()
    .setSelection({ selectedIds: [set.id], selectedSubId: `${set.id}#pl_i_1/pier` })
  const { html, actions } = renderInspector()
  expect(html).toContain('>Column<')
  expect(actions.map((a) => a.props.label)).toEqual([
    'Move whole assembly',
    'Duplicate',
    'Select parent',
    'Detach part',
    'Delete whole assembly',
  ])
})

let camera: Camera
function Scene({ level }: { level: LevelNode }) {
  const three = useThree()
  camera = three.camera
  useMemo(() => {
    camera.position.set(14, 3, 12)
    camera.lookAt(14, 1, 0)
    camera.updateMatrixWorld()
    three.gl.domElement.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 1000, height: 1000 }) as DOMRect
  }, [three])
  return (
    <>
      <LevelScene level={level} />
      <NodeArrowHandles />
      <GeometrySystem />
    </>
  )
}
function client(point: number[]) {
  const projected = new Vector3(...point).project(camera)
  return { clientX: (projected.x + 1) * 500, clientY: (1 - projected.y) * 500 }
}
async function dispatch(type: string, extra: Record<string, unknown>) {
  await act(async () => {
    window.dispatchEvent(
      Object.assign(new Event(type, { cancelable: true }), { button: 0, ...extra }),
    )
  })
}
/** The resize arrow nearest `point`, which must lie within `tolerance` of it. */
function arrowNear(renderer: Awaited<ReturnType<typeof mount>>, point: number[], tolerance = 0.5) {
  const target = new Vector3(...point)
  const distance = (entry: { instance: Object3D }) =>
    entry.instance.getWorldPosition(new Vector3()).distanceTo(target)
  const arrow = renderer.scene
    .findAll((entry) => typeof entry.props.onPointerDown === 'function' && entry.props.userData)
    .sort((a, b) => distance(a) - distance(b))[0]!
  expect(distance(arrow)).toBeLessThan(tolerance)
  return arrow
}
async function pressNearest(renderer: Awaited<ReturnType<typeof mount>>, point: number[]) {
  const target = new Vector3(...point)
  const arrow = arrowNear(renderer, point)
  await renderer.fireEvent(arrow, 'pointerDown', {
    button: 0,
    object: arrow.instance,
    point: target,
    nativeEvent: {
      ...client(point),
      button: 0,
      stopPropagation() {},
      stopImmediatePropagation() {},
    },
    stopPropagation() {},
  })
}

test('row handles sit on the selected row; drag previews, commits once, and Escape reverts', async () => {
  const level = seed()
  useViewer.getState().setSelection({ selectedIds: [SET], selectedSubId: ROW })
  const renderer = await mount(<Scene level={level} />)
  await settle(renderer)
  // Row 7 stands at x = 14; its height arrow sits above its 2 m top.
  const top = [14, 2.15, 0]

  await pressNearest(renderer, top)
  await dispatch('pointermove', client([14, 2.9, 0]))
  await settle(renderer, 1)
  const previewHeight = previewOf('pl_i_7')!.height as number
  expect(previewHeight).toBeGreaterThan(2.5)
  expect(rowOf('pl_i_7').paramOverrides).toBeUndefined()
  await dispatch('pointerup', client([14, 2.9, 0]))
  await settle(renderer, 1)

  expect(useLiveNodeOverrides.getState().overrides.has(SET)).toBe(false)
  expect(rowOf('pl_i_7').paramOverrides!.height).toBeCloseTo(previewHeight, 6)
  expect(element().placements!.rows.filter((r) => r.paramOverrides)).toHaveLength(1)
  expect(history()).toBe(1)

  // A cancelled drag leaves the document and history as they were.
  const committed = element()
  await settle(renderer)
  await pressNearest(renderer, [14, previewHeight + 0.15, 0])
  await dispatch('pointermove', client([14, 3.5, 0]))
  await settle(renderer, 1)
  expect(useLiveNodeOverrides.getState().overrides.has(SET)).toBe(true)
  await dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} })
  expect(useLiveNodeOverrides.getState().overrides.has(SET)).toBe(false)
  expect(element()).toEqual(committed)
  expect(history()).toBe(1)

  useScene.temporal.getState().undo()
  expect(rowOf('pl_i_7').paramOverrides).toBeUndefined()
})
