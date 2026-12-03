import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import {
  type AnyNodeId,
  clearSceneHistory,
  defineElementType,
  type ElementNode,
  type FloorplanPalette,
  LevelNode,
  nodeRegistry,
  placeElementSet,
  registerNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { FloorplanRenderProvider } from '../../../editor/src/components/editor-2d/floorplan-render-context'
import { FloorplanRegistryLayer } from '../../../editor/src/components/editor-2d/renderers/floorplan-registry-layer'
import { ParametricInspector } from '../../../editor/src/components/ui/panels/parametric-inspector'
import { useInspectorExpanded } from '../../../editor/src/lib/inspector-expanded'
import { sceneLayout } from '../../../editor/src/store/view-layout'
import { builtinPlugin } from '../index'

const PALETTE = Object.fromEntries(
  [
    'selectedStroke',
    'selectedFill',
    'selectedHatch',
    'wallHoverStroke',
    'endpointHandleFill',
    'endpointHandleStroke',
    'endpointHandleHoverStroke',
    'endpointHandleActiveFill',
    'endpointHandleActiveStroke',
    'curveHandleFill',
    'curveHandleStroke',
    'curveHandleHoverStroke',
    'measurementStroke',
    'measurementLabelBackground',
    'measurementLabelText',
  ].map((key) => [key, '#3b82f6']),
) as unknown as FloorplanPalette
const SET = 'element_set' as const
const OTHER = 'element_other' as const
const LEVEL = 'level_element_dom'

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
  // Plan clicks arm a click-swallow timer on `window`; drain it before `window` goes.
  jest.useFakeTimers()
  dom = new Window()
  const proto = dom.HTMLElement.prototype as unknown as Record<string, unknown>
  proto.setPointerCapture = () => {}
  proto.releasePointerCapture = () => {}
  proto.hasPointerCapture = () => false
  const globals = {
    window: globalThis.window,
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
  }
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  })
  nodeRegistry._reset()
  for (const def of builtinPlugin.nodes!)
    if (def.kind === 'element' || def.kind === 'element-type' || def.kind === 'level')
      registerNode(def)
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

function seed() {
  const level = LevelNode.parse({ id: LEVEL })
  useScene.setState({
    nodes: { [level.id]: level },
    rootNodeIds: [level.id],
    dirtyNodes: new Set(),
    readOnly: false,
    installedPlugins: [],
  })
  useScene.transaction(() => {
    const doc = useScene.document
    const { node: type } = defineElementType(doc, {
      id: 'element-type_rack',
      bimClass: 'communications-appliance',
      shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      params: { width: 0.6, depth: 1, height: 2 },
    })
    const generator = {
      kind: 'linear',
      axis: [1, 0, 0],
      count: 12,
      pitch: 2,
      align: 'start',
      namePattern: 'Rack {n}',
    } as const
    placeElementSet(doc, { id: SET, typeId: type.id, containedIn: level.id, generator })
    placeElementSet(doc, {
      id: OTHER,
      typeId: type.id,
      containedIn: level.id,
      position: [0, 0, 5],
      generator,
    })
  })
  useViewer
    .getState()
    .setSelection({ levelId: LEVEL, selectedIds: [SET], selectedSubId: `${SET}#pl_i_0` })
  useEditor.setState({ mode: 'select', tool: null, room: null } as never)
  useEditor.getState().setViewLayout(sceneLayout('2d'))
  clearSceneHistory()
}

const element = (id: string = SET) => useScene.getState().nodes[id as AnyNodeId] as ElementNode
const rowOf = (placementId: string, id: string = SET) =>
  element(id).placements!.rows.find((row) => row.placementId === placementId)!

async function pointer(target: Element, type: string, clientX: number) {
  await act(async () => {
    target.dispatchEvent(
      new dom.PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX,
      }) as never,
    )
  })
}
const heightLabel = () =>
  [...container.querySelectorAll('span.font-medium')].find((span) => span.textContent === 'Height')!
    .parentElement!

/** Starts a Height drag on the mounted inspector and moves it to about 3 m. */
async function startHeightDrag() {
  await act(async () => root.render(<ParametricInspector />))
  const label = heightLabel()
  await pointer(label, 'pointerdown', 0)
  await pointer(label, 'pointermove', 400)
  return label
}
const preview = (id: string = SET) =>
  useLiveNodeOverrides.getState().overrides.get(id)?.placements as ElementNode['placements']

function expectUntouched() {
  expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  for (const id of [SET, OTHER]) {
    expect(element(id).params).toEqual({})
    expect(element(id).placements!.rows.every((row) => !row.paramOverrides)).toBe(true)
  }
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(useScene.temporal.getState().isTracking).toBe(true)
}

test('a slider drag in flight is cancelled on its own row when another row is selected', async () => {
  seed()
  await startHeightDrag()
  expect(preview()!.rows[0]!.paramOverrides!.height).toBeGreaterThan(2.5)
  expect(useScene.temporal.getState().isTracking).toBe(false)

  await act(async () => useViewer.getState().setSelectedSubId(`${SET}#pl_i_1`))
  await pointer(heightLabel(), 'pointerup', 400)
  expectUntouched()
  expect(rowOf('pl_i_0').paramOverrides).toBeUndefined()
})

test('clearing the sub-selection mid-drag does not redirect the edit to the whole set', async () => {
  seed()
  await startHeightDrag()
  await act(async () => useViewer.getState().setSelectedSubId(null))
  await pointer(heightLabel(), 'pointerup', 400)
  expectUntouched()
})

test('switching owner or unmounting mid-drag clears the first owner preview', async () => {
  seed()
  await startHeightDrag()
  await act(async () => useViewer.getState().setSelection({ selectedIds: [OTHER] }))
  expectUntouched()

  useViewer.getState().setSelection({ selectedIds: [SET], selectedSubId: `${SET}#pl_i_0` })
  await startHeightDrag()
  expect(preview()).toBeDefined()
  await act(async () => root.render(<></>))
  expectUntouched()
})

test('the floor plan draws one footprint per row, selects the row by address and shows previews', async () => {
  seed()
  useViewer.getState().setSelection({ levelId: LEVEL, selectedIds: [] })
  await act(async () =>
    root.render(
      <FloorplanRenderProvider
        getSceneRotationDeg={() => 0}
        hatchPatternId="hatch"
        palette={PALETTE}
        sceneRotationDeg={0}
        unitsPerPixel={0.01}
      >
        <svg>
          <FloorplanRegistryLayer />
        </svg>
      </FloorplanRenderProvider>,
    ),
  )
  const rows = container.querySelectorAll(`[data-node-id="${SET}"] [data-sub-id]`)
  expect(rows).toHaveLength(12)
  const row7 = () => container.querySelector(`[data-sub-id="${SET}#pl_i_7"] polygon`)!
  const xs = () =>
    row7()
      .getAttribute('points')!
      .split(' ')
      .map((pair) => Number(pair.split(',')[0]))
  expect(Math.min(...xs())).toBeCloseTo(13.7, 6)
  expect(Math.max(...xs())).toBeCloseTo(14.3, 6)

  await pointer(row7(), 'pointerdown', 0)
  expect(useViewer.getState().selection.selectedIds).toEqual([SET])
  expect(useViewer.getState().selectedSubId).toBe(`${SET}#pl_i_7`)
  const strokes = () =>
    new Set(
      [...container.querySelectorAll(`[data-node-id="${SET}"] [data-sub-id] polygon`)].map((p) =>
        p.getAttribute('stroke-width'),
      ),
    )
  expect(row7().getAttribute('stroke-width')).toBe('0.025')
  expect(strokes()).toEqual(new Set(['0.025', '0.015']))

  // An inspector or handle preview reaches the plan through the live override.
  const placements = element().placements!
  await act(async () =>
    useLiveNodeOverrides.getState().set(SET, {
      placements: {
        ...placements,
        rows: placements.rows.map((row) =>
          row.placementId === 'pl_i_7' ? { ...row, paramOverrides: { width: 3 } } : row,
        ),
      },
    }),
  )
  expect(Math.min(...xs())).toBeCloseTo(12.5, 6)
  expect(Math.max(...xs())).toBeCloseTo(15.5, 6)
})
