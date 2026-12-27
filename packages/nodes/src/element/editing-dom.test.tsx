import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import type { ElementLike } from '@pascal-app/core'
import {
  type AnyNodeId,
  clearSceneHistory,
  defineElementType,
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
import { hasLiveGestures } from '../../../editor/src/lib/gesture-lifecycle'
import { useInspectorExpanded } from '../../../editor/src/lib/inspector-expanded'
import { sceneLayout } from '../../../editor/src/store/view-layout'
import { builtinPlugin } from '../index'

/** Every plan colour is the same blue; the test reads geometry and stroke widths only. */
const PALETTE = new Proxy({}, { get: () => '#3b82f6' }) as FloorplanPalette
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
  Object.assign(dom.HTMLElement.prototype, {
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
  })
  const replaced = {
    window: dom,
    document: dom.document,
    Node: dom.Node,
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
    const generator = { kind: 'linear', axis: [1, 0, 0], count: 12, pitch: 2 } as const
    for (const [id, z] of [
      [SET, 0],
      [OTHER, 5],
    ] as const) {
      placeElementSet(doc, {
        id,
        typeId: type.id,
        containedIn: level.id,
        position: [0, 0, z],
        generator: { ...generator, align: 'start', namePattern: 'Rack {n}' },
      })
    }
  })
  useViewer
    .getState()
    .setSelection({ levelId: LEVEL, selectedIds: [SET], selectedSubId: `${SET}#pl_i_0` })
  useEditor.setState({ mode: 'select', tool: null, room: null } as never)
  useEditor.getState().setViewLayout(sceneLayout('2d'))
  clearSceneHistory()
}

const element = (id: string = SET) => useScene.getState().nodes[id as AnyNodeId] as ElementLike

async function pointer(target: Element, type: string, clientX: number) {
  const init = { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX }
  await act(async () => void target.dispatchEvent(new dom.PointerEvent(type, init) as never))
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
  useLiveNodeOverrides.getState().overrides.get(id)?.placements as ElementLike['placements']

test.each([
  // Selecting another row cancels the drag on its own row.
  ['selecting another row', () => useViewer.getState().setSelectedSubId(`${SET}#pl_i_1`), true],
  // Clearing the sub-selection must not redirect the edit to the whole set.
  ['clearing the sub-selection', () => useViewer.getState().setSelectedSubId(null), true],
  ['switching owner', () => useViewer.getState().setSelection({ selectedIds: [OTHER] }), false],
  ['unmounting the inspector', () => root.render(<></>), false],
] as const)(
  '%s mid-drag cancels the slider preview without an edit',
  async (_, interrupt, release) => {
    seed()
    await startHeightDrag()
    expect(preview()!.rows[0]!.paramOverrides!.height).toBeGreaterThan(2.5)
    expect(hasLiveGestures()).toBe(true)
    await act(async () => interrupt())
    if (release) await pointer(heightLabel(), 'pointerup', 400)
    expect(hasLiveGestures()).toBe(false)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    for (const id of [SET, OTHER]) {
      expect(element(id).params).toEqual({})
      expect(element(id).placements!.rows.every((row) => !row.paramOverrides)).toBe(true)
    }
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useScene.temporal.getState().isTracking).toBe(true)
  },
)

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
  const footprints = container.querySelectorAll(`[data-node-id="${SET}"] [data-sub-id]`)
  expect(footprints).toHaveLength(12)
  const row7 = () => container.querySelector(`[data-sub-id="${SET}#pl_i_7"] polygon`)!
  const span = () => {
    const xs = row7()
      .getAttribute('points')!
      .split(' ')
      .map((pair) => Number(pair.split(',')[0]))
    return [Math.min(...xs), Math.max(...xs)].map((x) => Math.round(x * 1e6) / 1e6)
  }
  expect(span()).toEqual([13.7, 14.3])

  await pointer(row7(), 'pointerdown', 0)
  expect(useViewer.getState().selection.selectedIds).toEqual([SET])
  expect(useViewer.getState().selectedSubId).toBe(`${SET}#pl_i_7`)
  const polygons = container.querySelectorAll(`[data-node-id="${SET}"] [data-sub-id] polygon`)
  expect(row7().getAttribute('stroke-width')).toBe('0.025')
  expect(new Set([...polygons].map((p) => p.getAttribute('stroke-width')))).toEqual(
    new Set(['0.025', '0.015']),
  )

  // An inspector or handle preview reaches the plan through the live override.
  const placements = element().placements!
  const rows = placements.rows.map((row, i) =>
    i === 7 ? { ...row, paramOverrides: { width: 3 } } : row,
  )
  await act(async () =>
    useLiveNodeOverrides.getState().set(SET, { placements: { ...placements, rows } }),
  )
  expect(span()).toEqual([12.5, 15.5])
})

test('parameter scopes group fields and an override dot resets by deleting the instance value', async () => {
  seed()
  useViewer.getState().setSelectedSubId(null)
  useScene.getState().updateNode('element-type_rack', {
    paramSchema: [{ id: 'height', kind: 'number', default: 2, axis: 'y', scope: 'type' }],
  })
  useScene.getState().updateNode(SET, { params: { height: 4 } })
  clearSceneHistory()
  await act(async () => root.render(<ParametricInspector />))
  expect(container.textContent).toContain('Type parameters')
  expect(container.textContent).toContain('Instance parameters')
  const reset = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Reset to type value"]',
  )
  expect(reset).not.toBeNull()
  await act(async () => reset!.click())
  expect(element().params).not.toHaveProperty('height')
  expect(container.querySelector('button[aria-label="Reset to type value"]')).toBeNull()
  await act(async () => useScene.temporal.getState().undo())
  expect(element().params.height).toBe(4)
})

test('binding and unbinding top on a mounted built-in element inspector keeps hook order intact', async () => {
  seed()
  useViewer.getState().setSelectedSubId(null)
  const level2 = LevelNode.parse({ id: 'level_element_dom_2', level: 1, height: 3 })
  useScene.getState().createNode(level2)
  clearSceneHistory()

  await act(async () => root.render(<ParametricInspector />))
  expect(container.querySelector('button[aria-label="Edit Height"]')).not.toBeNull()

  await act(async () => {
    useScene.getState().updateNode(SET, {
      top: { target: level2.id, feature: 'elevation', offset: 0 },
    })
  })
  expect(container.querySelector('[data-intent-chip="top"]')).not.toBeNull()

  await act(async () => {
    useScene.getState().updateNode(SET, { top: undefined })
  })
  expect(container.querySelector('[data-intent-chip="top"]')).toBeNull()
  expect(container.querySelector('button[aria-label="Edit Height"]')).not.toBeNull()
})
