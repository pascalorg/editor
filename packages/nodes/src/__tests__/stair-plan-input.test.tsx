import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  type FloorplanPalette,
  LevelNode,
  nodeRegistry,
  registerNode,
  StairNode,
  StairSegmentNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  FloorplanRegistryLayer,
  FloorplanRenderProvider,
  sceneLayout,
  useEditor,
  useInteractionScope,
  useKeyboard,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { FloorplanHandleLayer } from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { builtinPlugin } from '../index'

// A stair in the floor plan: its flights are picked and sized there as in 3D.

const building = BuildingNode.parse({ id: 'building_p' })
const level = LevelNode.parse({ id: 'level_p', parentId: building.id, level: 0, height: 3 })
const stair = StairNode.parse({
  id: 'stair_p',
  parentId: level.id,
  fromLevelId: level.id,
  position: [2, 0, 1],
})
const flight = (id: string, extra: Partial<StairSegmentNode> = {}) =>
  StairSegmentNode.parse({
    id,
    parentId: stair.id,
    segmentType: 'stair',
    width: 1,
    length: 3,
    height: 1.5,
    stepCount: 9,
    ...extra,
  })

const dom = new Window({ url: 'http://localhost/' })
let root: Root
let container: HTMLElement
let restore: () => Promise<void>

beforeEach(async () => {
  const registry = nodeRegistry._snapshot()
  const [editor, viewer, scene] = [useEditor.getState(), useViewer.getState(), useScene.getState()]
  const replaced: Record<string, unknown> = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
    requestAnimationFrame: (run: FrameRequestCallback) => {
      run(0)
      return 0
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes) registerNode(definition as never)
  const parts = [flight('sseg_p1'), flight('sseg_p2', { attachmentSide: 'left' })]
  useScene
    .getState()
    .setScene(
      Object.fromEntries(
        [
          { ...building, children: [level.id] },
          { ...level, children: [stair.id] },
          { ...stair, children: parts.map(({ id }) => id) },
          ...parts,
        ].map((node) => [node.id, node as AnyNode]),
      ) as never,
      [building.id],
    )
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useEditor.setState({
    mode: 'select',
    tool: null,
    phase: 'building',
    workspaceMode: 'edit',
    viewLayouts: { edit: sceneLayout('2d') },
  } as never)
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.append(container as never)
  root = createRoot(container)
  await act(async () => root.render(<Plan />))
  const scene2d = container.querySelector('[data-floorplan-scene]')!
  Object.assign(scene2d, { getScreenCTM: () => ({ inverse: () => ({}) }) })
  Object.assign(scene2d.parentElement!, {
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: this.x, y: this.y }
      },
    }),
  })
  restore = async () => {
    await act(async () => root.unmount())
    container.remove()
    registry()
    useInteractionScope.getState().end()
    useLiveNodeOverrides.getState().clearAll()
    useEditor.setState(editor)
    useViewer.setState(viewer)
    useScene.setState(scene)
    Object.assign(globalThis, globals)
  }
})
afterEach(async () => restore())

function Keyboard() {
  useKeyboard()
  return null
}
function Plan() {
  return (
    <>
      <Keyboard />
      <svg>
        <g data-floorplan-scene="">
          <FloorplanRenderProvider
            getSceneRotationDeg={() => 0}
            hatchPatternId="hatch"
            palette={{ selectedStroke: '#00f' } as FloorplanPalette}
            sceneRotationDeg={0}
            unitsPerPixel={0.01}
          >
            <FloorplanRegistryLayer />
            <FloorplanHandleLayer />
          </FloorplanRenderProvider>
        </g>
      </svg>
    </>
  )
}
const send = (type: string, target: EventTarget, init: Record<string, unknown> = {}) =>
  act(async () => {
    const Kind = type.startsWith('pointer') ? dom.PointerEvent : dom.MouseEvent
    target.dispatchEvent(new Kind(type, { bubbles: true, button: 0, ...init }) as never)
  })
const part = (id: string) => container.querySelector(`[data-part-id="${id}"] polygon`)!
const selected = () => useViewer.getState().selection.selectedIds as string[]
const handles = (id: string) =>
  container.querySelector(`[data-floorplan-handle-layer] [data-node-id="${id}"]`)
async function clickOn(target: Element, detail = 1) {
  await send('pointerdown', target, { detail })
  await send('pointerup', target, { detail })
  await send('click', target, { detail })
}

test('a click takes the stair, a double click the flight under it, lit with its own handles', async () => {
  await clickOn(part('sseg_p2'))
  expect(selected()).toEqual([stair.id])
  expect(handles(stair.id)).not.toBeNull()
  await clickOn(part('sseg_p2'), 2)
  await send('dblclick', part('sseg_p2'), { detail: 2 })
  expect(selected()).toEqual(['sseg_p2'])
  expect(handles('sseg_p2')).not.toBeNull()
  expect(handles(stair.id)).toBeNull()
  // Only the one picked is lit.
  expect(part('sseg_p2').getAttribute('fill')).not.toBe(part('sseg_p1').getAttribute('fill'))
})

test('a flight is sized from the plan, previewed and in one undo; R turns its stair', async () => {
  await act(async () => useViewer.getState().setSelection({ selectedIds: ['sseg_p1'] }))
  const before = useScene.getState().nodes['sseg_p1' as AnyNodeId]
  // Two sides and its far end; the end comes last. Its run goes down the plan from (2, 1).
  const arrows = handles('sseg_p1')!.children
  expect(arrows).toHaveLength(3)
  await send('pointerdown', arrows[2]!.lastElementChild!, { clientX: 2, clientY: 4 })
  await send('pointermove', dom as never, { buttons: 1, clientX: 2, clientY: 4.5, altKey: true })
  expect(useLiveNodeOverrides.getState().get('sseg_p1' as AnyNodeId)?.length).toBeCloseTo(3.5, 5)
  expect(useScene.getState().nodes['sseg_p1' as AnyNodeId]).toBe(before!)
  await send('pointerup', dom as never)
  expect(useScene.getState().nodes['sseg_p1' as AnyNodeId]).toMatchObject({ length: 3.5 })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'r', bubbles: true }))
  })
  expect((useScene.getState().nodes[stair.id] as StairNode).rotation).toBeCloseTo(Math.PI / 4, 6)
  expect(selected()).toEqual(['sseg_p1'])
})
