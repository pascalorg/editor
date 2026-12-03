import { beforeEach, expect, spyOn, test } from 'bun:test'
import {
  clearSceneHistory,
  cutOpening,
  defineElementType,
  type ElementNode,
  isMovable,
  LevelNode,
  overridePlacement,
  placeElement,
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
import { type Camera, Quaternion, Vector3 } from 'three'
import * as actionButton from '../../../editor/src/components/ui/controls/action-button'
import * as slider from '../../../editor/src/components/ui/controls/slider-control'
import { ParametricInspector } from '../../../editor/src/components/ui/panels/parametric-inspector'
import { useInspectorExpanded } from '../../../editor/src/lib/inspector-expanded'
import { registryMoveDisabled } from '../../../editor/src/lib/node-action-movement'
import {
  GeometrySystem,
  installMountedScene,
  LevelScene,
  mount,
  settle,
} from '../__tests__/harness'
import { computeUniformity, GATED_LISTS } from '../__tests__/uniformity-counts'

installMountedScene()
beforeEach(() => {
  window.requestAnimationFrame = globalThis.requestAnimationFrame
  window.cancelAnimationFrame = globalThis.cancelAnimationFrame
})

const SET = 'element_set' as const
const ROW = `${SET}#pl_i_7`

function seed() {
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
      bimClass: 'communications-appliance',
      shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      params: { width: 0.6, depth: 1, height: 2 },
    })
    placeElementSet(doc, {
      id: SET,
      typeId: type.id,
      containedIn: level.id,
      generator: {
        kind: 'linear',
        axis: [1, 0, 0],
        count: 12,
        pitch: 2,
        align: 'start',
        namePattern: 'Rack {n}',
      },
    })
  })
  useInteractionScope.getState().end()
  useEditor.setState({ mode: 'select', tool: null })
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [SET] })
  clearSceneHistory()
  return level
}

const element = () => useScene.getState().nodes[SET] as ElementNode
const rowOf = (placementId: string) =>
  element().placements!.rows.find((row) => row.placementId === placementId)!
const history = () => useScene.temporal.getState().pastStates.length

type Recorded = { section: string; props: Record<string, any> }

/** Server-renders the generated inspector, recording each slider and action button it shows. */
function renderInspector() {
  const sliders: Recorded[] = []
  const actions: Recorded[] = []
  const useSyncExternalStore = React.useSyncExternalStore
  const expanded = useInspectorExpanded.getState()
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  const spies = [
    spyOn(slider, 'SliderControl').mockImplementation(((props: Record<string, any>) => {
      sliders.push({ section: '', props })
      return null
    }) as never),
    spyOn(actionButton, 'ActionButton').mockImplementation(((props: Record<string, any>) => {
      actions.push({ section: '', props })
      return null
    }) as never),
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

  for (const copy of [
    'Identity',
    'Parameters',
    'Repetition',
    'Communications appliance',
    'Server rack',
  ])
    expect(html).toContain(copy)
  expect(html).toContain('value="Rack 8"')
  expect(sliderNamed(sliders, 'Width').value).toBe(0.6)
  expect(sliderNamed(sliders, 'Depth').value).toBe(1)
  expect(sliderNamed(sliders, 'Height').value).toBe(2)
  expect(sliderNamed(sliders, 'Count').value).toBe(12)
  // Next to row-scoped fields, the node-wide actions say they act on the whole element.
  expect(actions.map((a) => a.props.label)).toEqual([
    'Move element',
    'Detach part',
    'Delete element',
  ])

  // Without a row the inspector edits the node and offers no detach.
  useViewer.getState().setSelectedSubId(null)
  expect(renderInspector().actions.map((a) => a.props.label)).toEqual(['Move', 'Delete'])
})

test('a row height edit previews live, then overrides only that row as one undo step', () => {
  seed()
  useViewer.getState().setSelection({ selectedIds: [SET], selectedSubId: ROW })
  const height = sliderNamed(renderInspector().sliders, 'Height')
  expect(height.restoreOnCommit).toBe(false)

  height.onChange(2.4)
  height.onChange(2.6)
  const preview = useLiveNodeOverrides.getState().overrides.get(SET)
    ?.placements as ElementNode['placements']
  expect(preview!.rows.find((r) => r.placementId === 'pl_i_7')!.paramOverrides).toEqual({
    height: 2.6,
  })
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
})

test('repetition count commits through setRepetition as one undo step', () => {
  seed()
  sliderNamed(renderInspector().sliders, 'Count').onCommit(10)
  expect(element().placements!.rows).toHaveLength(10)
  expect(history()).toBe(1)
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
  const standalone = useScene.getState().nodes[selected[0] as ElementNode['id']] as ElementNode
  expect(standalone.type).toBe('element')
  expect(standalone.id).not.toBe(SET)
  expect(standalone.partOf).toBeUndefined()
  expect(standalone.placements).toBeUndefined()
  expect(useViewer.getState().selectedSubId).toBeNull()
  expect(rowOf('pl_i_7').suppressed).toBe(true)
  expect(element().placements!.rows.filter((r) => r.placementId !== 'pl_i_7')).toEqual(before)
  expect(history()).toBe(1)

  useScene.temporal.getState().undo()
  expect(useScene.getState().nodes[standalone.id]).toBeUndefined()
  expect(rowOf('pl_i_7').suppressed).toBeUndefined()
})

test('hosted and assembly-relative elements are not handed to the plan-frame mover', () => {
  const level = seed()
  const { hosted, child } = useScene.transaction(() => {
    const doc = useScene.document
    const { node: host } = defineElementType(doc, {
      id: 'element-type_host',
      bimClass: 'slab',
      shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      contracts: {
        hostsOpening: [
          {
            surfaceId: 'front',
            frame: { origin: [0, 1, 0.5], uAxis: [1, 0, 0], normal: [0, 0, 1] },
            polygon: [
              [-1, -1],
              [1, -1],
              [1, 1],
              [-1, 1],
            ],
            thickness: 0.2,
            cutMode: 'none',
          },
        ],
      },
    })
    const hostNode = placeElement(doc, {
      typeId: host.id,
      containedIn: level.id,
      rotation: [0, Math.PI / 2, 0],
    }).node
    const assembly = placeElement(doc, {
      bimClass: 'assembly',
      shape: { kind: 'none' },
      containedIn: level.id,
    }).node
    return {
      hosted: placeElement(doc, {
        typeId: 'element-type_rack',
        containedIn: level.id,
        hostedBy: { hostId: hostNode.id, surfaceId: 'front', cutMode: 'none' },
      }).node,
      child: placeElement(doc, {
        typeId: 'element-type_rack',
        containedIn: level.id,
        partOf: { assemblyId: assembly.id, partId: 'rack' },
      }).node,
    }
  })
  const nodes = useScene.getState().nodes
  expect(isMovable(element())).toBe(true)
  for (const id of [hosted.id, child.id]) {
    expect(isMovable(nodes[id]!)).toBe(false)
    expect(registryMoveDisabled(nodes[id]!)).toBe(true)
  }
  useViewer.getState().setSelection({ selectedIds: [hosted.id] })
  expect(renderInspector().actions.map((a) => a.props.label)).toEqual(['Delete'])
})

test('Detach part is not offered for a part whose hosted opening the standalone element cannot keep', () => {
  const level = seed()
  const set = useScene.transaction(() => {
    const doc = useScene.document
    defineElementType(doc, {
      id: 'element-type_fronted',
      bimClass: 'assembly',
      shape: { kind: 'none' },
      contracts: {
        hostsOpening: [
          {
            surfaceId: 'front',
            frame: { origin: [0, 0, 0.5], uAxis: [1, 0, 0], normal: [0, 0, 1] },
            polygon: [
              [-1, -1],
              [1, -1],
              [1, 1],
              [-1, 1],
            ],
            thickness: 0.2,
            cutMode: 'analytic-2d',
          },
        ],
      },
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
      generator: {
        kind: 'linear',
        count: 2,
        axis: [1, 0, 0],
        pitch: 2,
        align: 'start',
        namePattern: 'F {n}',
      },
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
    useViewer.getState().setSelection({ selectedIds: [set.id], selectedSubId: subId })
    return renderInspector().actions.map((a) => a.props.label)
  }
  expect(labels(`${set.id}#pl_i_0/p`)).not.toContain('Detach part')
  // The sibling row's part has no opening to keep, and the whole row keeps the surface.
  expect(labels(`${set.id}#pl_i_1/p`)).toContain('Detach part')
  expect(labels(`${set.id}#pl_i_0`)).toContain('Detach part')
})

test('the element adds no entry to any uniformity list', async () => {
  const report = await computeUniformity()
  for (const key of GATED_LISTS) {
    expect(report[key]).not.toContain('element')
    expect(report[key]).not.toContain('element-type')
  }
})

// ─── Standard resize handles ─────────────────────────────────────────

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
      Object.assign(new Event(type, { cancelable: true }), {
        button: 0,
        shiftKey: false,
        altKey: false,
        ...extra,
      }),
    )
  })
}
async function pressNearest(renderer: Awaited<ReturnType<typeof mount>>, point: number[]) {
  const target = new Vector3(...point)
  const arrows = renderer.scene.findAll(
    (entry) => typeof entry.props.onPointerDown === 'function' && entry.props.userData,
  )
  const arrow = arrows.sort(
    (a, b) =>
      a.instance.getWorldPosition(new Vector3()).distanceToSquared(target) -
      b.instance.getWorldPosition(new Vector3()).distanceToSquared(target),
  )[0]!
  expect(arrow.instance.getWorldPosition(new Vector3()).distanceTo(target)).toBeLessThan(0.5)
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
  const preview = useLiveNodeOverrides.getState().overrides.get(SET)
    ?.placements as ElementNode['placements']
  const previewHeight = preview!.rows.find((r) => r.placementId === 'pl_i_7')!.paramOverrides!
    .height as number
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

test('a tilted row points its resize arrows along the axes they drag', async () => {
  const level = seed()
  useScene.transaction(() =>
    overridePlacement(
      useScene.document,
      { nodeId: SET, placementId: 'pl_i_7' },
      {
        pose: [14, 0, 0, Math.PI / 2, 0, 0],
      },
    ),
  )
  useViewer.getState().setSelection({ selectedIds: [SET], selectedSubId: ROW })
  const renderer = await mount(<Scene level={level} />)
  await settle(renderer)
  // Pitched 90 degrees about X, the row's height runs along +Z: its arrow sits past z = 2.
  const arrow = renderer.scene
    .findAll((entry) => typeof entry.props.onPointerDown === 'function' && entry.props.userData)
    .map((entry) => entry.instance)
    .find(
      (instance) =>
        instance.getWorldPosition(new Vector3()).distanceTo(new Vector3(14, 0, 2.15)) < 0.2,
    )
  expect(arrow).toBeDefined()
  const pointing = new Vector3(1, 0, 0).applyQuaternion(arrow!.getWorldQuaternion(new Quaternion()))
  expect(pointing.x).toBeCloseTo(0, 6)
  expect(pointing.y).toBeCloseTo(0, 6)
  expect(pointing.z).toBeCloseTo(1, 6)
})
