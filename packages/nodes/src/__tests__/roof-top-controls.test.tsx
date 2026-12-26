import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createSceneApi,
  getWallTop,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  type TopBindingSnapResult,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  commitIntentTopDrag,
  editByHand,
  InspectedNodesContext,
  Inspector,
  resolveIntentTopDragStep,
  runUndo,
  useFloorplanMode,
  useInspectorExpanded,
  withIntentTopPreviewPatch,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { runHandleGesture } from '../../../editor/src/components/editor/handles/handle-gesture'
import { topChangedSince } from '../../../editor/src/lib/intent-top-handle'
import { builtinPlugin } from '../index'

const [originalScene, originalViewer] = [useScene.getState(), useViewer.getState()]
const under = (run: number) => 2.7 + run * Math.tan((35 * Math.PI) / 180)
const node = <T,>(id: string) => useScene.getState().nodes[id as AnyNodeId] as T

beforeEach(() => {
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes!) registerNode(definition as never)
  const nodes: AnyNode[] = [
    BuildingNode.parse({ id: 'building_1', children: ['level_0', 'level_1'] }),
    LevelNode.parse({
      id: 'level_0',
      parentId: 'building_1',
      level: 0,
      height: 2.7,
      children: ['wall_1'],
    }),
    LevelNode.parse({
      id: 'level_1',
      parentId: 'building_1',
      level: 1,
      height: 3,
      children: ['roof_1'],
    }),
    RoofNode.parse({ id: 'roof_1', parentId: 'level_1', children: ['rseg_1'] }),
    RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: 'roof_1',
      roofType: 'gable',
      width: 8,
      depth: 6,
      pitch: 35,
      wallHeight: 0,
    }),
    WallNode.parse({ id: 'wall_1', parentId: 'level_0', start: [4, -3], end: [4, 3] }),
  ]
  useScene.getState().unloadScene()
  useScene
    .getState()
    .setScene(Object.fromEntries(nodes.map((n) => [n.id, n])) as never, ['building_1'] as never)
})
afterAll(() => {
  useScene.setState(originalScene, true)
  useViewer.setState(originalViewer, true)
})

test('the Top row attaches a wall to a roof, and detaches it as it stands', async () => {
  const dom = new Window({ url: 'http://localhost/' })
  Object.assign(dom.HTMLElement.prototype, {
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
  })
  const g = globalThis as Record<string, unknown>
  const names =
    'document Element HTMLElement HTMLInputElement HTMLCanvasElement SVGElement Node NodeFilter Event CustomEvent InputEvent MouseEvent PointerEvent KeyboardEvent FocusEvent'
  const page: Record<string, unknown> = {
    ...Object.fromEntries(names.split(' ').map((name) => [name, Reflect.get(dom, name)])),
    window: dom,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  }
  const before = Object.fromEntries(Object.keys(page).map((key) => [key, g[key]]))
  Object.assign(g, page)
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const press = (selector: string) =>
    act(async () => {
      document.querySelector<HTMLButtonElement>(selector)!.click()
    })
  try {
    const id = 'wall_1'
    useViewer.getState().setSelection({
      buildingId: 'building_1',
      levelId: 'level_0',
      selectedIds: [id as AnyNodeId],
    })
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[id as AnyNodeId]}>
          <Inspector />
        </InspectedNodesContext.Provider>,
      )
    })
    await press('[data-intent-attach="top"]')
    await press('[data-intent-datum="roof_1#underside"]')
    expect(node<WallNode>(id).top).toMatchObject({ target: 'roof_1', feature: 'underside' })
    const shape = () =>
      [0, 0.25, 0.5, 1].map((t) =>
        getWallTop(node<WallNode>(id), 'level_0', useScene.getState().nodes, 0, t).toFixed(3),
      )
    const stood = shape()
    // The row says how high the wall reaches, not how high it starts.
    expect(document.body.textContent).toContain(`Highest point${Number(stood[2]).toFixed(2)}`)
    await press('[data-intent-chip="top"]')
    expect(document.querySelector('[data-intent-unbind="top"]')!.textContent).toContain('Detach')
    await press('[data-intent-unbind="top"]')
    expect(node<WallNode>(id).top).toBeUndefined()
    expect(shape()).toEqual(stood)
  } finally {
    await act(async () => root.unmount())
    dom.close()
    Object.assign(g, before)
  }
})

test('the top handle of a wall catches on a roof', () => {
  const { nodes } = useScene.getState()
  const wall = node<WallNode>('wall_1')
  const drag = (initialNode: AnyNode, rawHeight: number) =>
    resolveIntentTopDragStep({ initialNode, nodes, rawHeight, snapActive: true })
  const roof = { target: 'roof_1', feature: 'underside' }
  const { height, snap } = drag(wall, under(3) - 0.05)
  expect(snap?.datum as object).toEqual(roof)
  const patch = withIntentTopPreviewPatch({
    patch: { height },
    snap,
    initialNode: wall,
    nodes,
  }) as Partial<WallNode>
  expect(patch.topProfile).toHaveLength(3)
  const sceneApi = createSceneApi(useScene)
  commitIntentTopDrag({ initialNode: wall, overrideId: wall.id, patch, snap, sceneApi })
  expect(node<WallNode>('wall_1')).toMatchObject({ top: roof, topProfile: patch.topProfile })
})

test('a roof typed down onto a window of an attached wall is refused, and says which', () => {
  const scene = useScene.getState()
  scene.updateNode('wall_1' as AnyNodeId, {
    top: { target: 'roof_1', feature: 'underside', offset: 0 },
  })
  const place = { position: [3, 3.6, 0], width: 1, height: 1 }
  scene.createNode(
    WindowNode.parse({ id: 'window_1', name: 'Loft window', ...place }),
    'wall_1' as AnyNodeId,
  )
  const type = (pitch: number) => editByHand([{ id: 'rseg_1' as AnyNodeId, data: { pitch } }])
  expect(type(5)).toEqual({ ok: false, reason: 'Loft window needs this space.' })
  expect(node<RoofSegmentNode>('rseg_1').pitch).toBe(35)
  expect(type(34).ok).toBe(true)
  expect(node<RoofSegmentNode>('rseg_1').pitch).toBe(34)
})

test('a wall is not attached to a roof that would cut its own window, by the same notice', () => {
  const window = { id: 'window_1', name: 'Loft window', position: [5, 3, 0], width: 1, height: 1 }
  const scene = useScene.getState()
  scene.updateNode('wall_1' as AnyNodeId, { height: 5 })
  scene.createNode(WindowNode.parse(window), 'wall_1' as AnyNodeId)
  const attach = () =>
    editByHand([
      {
        id: 'wall_1' as AnyNodeId,
        data: { top: { target: 'roof_1', feature: 'underside', offset: 0 } },
      },
    ])
  expect(attach()).toEqual({ ok: false, reason: 'Loft window needs this space.' })
  expect(node<WallNode>('wall_1')).toMatchObject({ height: 5 })
  expect(node<WallNode>('wall_1').top).toBeUndefined()
  scene.updateNode('window_1' as AnyNodeId, { position: [3, 3, 0] })
  expect(attach().ok).toBe(true)
  expect(node<WallNode>('wall_1').top?.target).toBe('roof_1')
})

const attached = { top: { target: 'roof_1', feature: 'underside', offset: 0 } }
const change = (id: string, data: object) =>
  useScene.getState().updateNode(id as AnyNodeId, data as Partial<AnyNode>)

/** The drag of the wall's top handle, as its arrow runs it. */
function dragTop() {
  const wall = node<WallNode>('wall_1')
  const sceneApi = createSceneApi(useScene)
  let shown: Partial<AnyNode> = {}
  let last: { patch: Partial<AnyNode>; snap: TopBindingSnapResult | null } = {
    patch: {},
    snap: null,
  }
  const gesture = runHandleGesture<number>(
    {
      overrideId: wall.id,
      move: (rawHeight) => {
        const step = resolveIntentTopDragStep({
          initialNode: wall,
          nodes: sceneApi.nodes(),
          rawHeight,
          snapActive: true,
        })
        last = { patch: { height: step.height }, snap: step.snap }
        shown = withIntentTopPreviewPatch({ ...last, initialNode: wall, nodes: sceneApi.nodes() })
        return shown
      },
      commit: () =>
        commitIntentTopDrag({ ...last, initialNode: wall, overrideId: wall.id, sceneApi }),
      changed: () => topChangedSince(wall, sceneApi.get(wall.id), sceneApi.get),
    },
    { nodeId: wall.id, onEnd() {} },
  )
  return { gesture, shown: () => ({ ...wall, ...shown }) as WallNode }
}

test('a gable caught on its storey is shown as it is stored: level', () => {
  change('wall_1', attached)
  change('wall_1', { top: undefined })
  expect(node<WallNode>('wall_1').topProfile).toHaveLength(3)
  const { gesture, shown } = dragTop()
  gesture.preview(under(3) - 0.05)
  gesture.preview(2.72)
  const tops = (wall: WallNode) =>
    [0, 0.5, 1].map((t) => getWallTop(wall, 'level_0', useScene.getState().nodes, 0, t))
  const preview = tops(shown())
  gesture.commit()
  expect(preview).toEqual([2.7, 2.7, 2.7])
  expect(tops(node('wall_1'))).toEqual(preview)
})

test('a drag of a top another person changes meanwhile ends, says so, and writes nothing', () => {
  for (const [data, id] of [
    [{ top: undefined, height: 6 }, 'wall_1'],
    [{ pitch: 20 }, 'rseg_1'],
  ] as const) {
    change('wall_1', attached)
    useFloorplanMode.getState().dismissNotice()
    const { gesture } = dragTop()
    gesture.preview(3.9)
    change(id, data)
    const { nodes } = useScene.getState()
    gesture.commit()
    expect(gesture.active).toBe(false)
    expect(useScene.getState().nodes).toBe(nodes)
    expect(useFloorplanMode.getState().notice?.message).toMatch(/^Someone else changed this/)
  }
})

test('an undo that would cut a window put in since says which, and changes nothing', () => {
  change('wall_1', attached)
  useScene.temporal.getState().clear()
  change('rseg_1', { pitch: 45 })
  useScene.temporal.getState().pause()
  useScene.getState().createNode(
    WindowNode.parse({
      id: 'window_1',
      name: 'Loft window',
      position: [3, 4.6, 0],
      width: 1,
      height: 1,
    }),
    'wall_1' as AnyNodeId,
  )
  useScene.temporal.getState().resume()
  const { nodes } = useScene.getState()
  runUndo()
  expect(useScene.getState().nodes).toEqual(nodes)
  expect(useFloorplanMode.getState().notice?.message).toMatch(
    /^Loft window needs this space\. This/,
  )
})

test('a wall is not detached from a gable with its window in it, by the same notice', () => {
  change('wall_1', attached)
  const window = { id: 'window_1', name: 'Loft window', position: [3, 3.4, 0], width: 1, height: 1 }
  useScene.getState().createNode(WindowNode.parse(window), 'wall_1' as AnyNodeId)
  const { nodes } = useScene.getState()
  const detach = () => editByHand([{ id: 'wall_1' as AnyNodeId, data: { top: undefined } }])
  expect(detach()).toEqual({ ok: false, reason: 'Loft window needs this space.' })
  expect(useScene.getState().nodes).toBe(nodes)
})
